mod acp;
mod agent;
mod approvals;
mod claude_mcp;
mod context;
pub(crate) mod direct;
#[cfg(test)]
mod flow_test;
#[cfg(any(test, target_os = "macos"))]
pub(crate) mod mac_store;
mod meeting_context;
mod pairing;
mod project_files;
mod project_history;
pub(crate) use pairing::ProjectStorage;
mod provider_error;
mod relay;
mod repository;
mod resume;
mod stream;
#[cfg(test)]
mod stream_test;
mod usage;
#[cfg(any(windows, test))]
pub(crate) mod windows_store;
pub(crate) mod workspace_tools;

use crate::AppState;
pub(crate) use acp::fingerprint as launch_fingerprint;
use agent::AgentSettings;
pub(crate) use agent::Provider;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{Mutex, oneshot, watch};
use tokio::task::JoinHandle;
use uuid::Uuid;

const GRANT_KEY: &str = "work-project-connector-v1";

#[derive(Clone, Default, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct ProjectAccess {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    github_repository: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    work_context: bool,
    // Older releases omitted false, so an absent preference takes the new connected-project default.
    // Serialize both choices from now on so explicitly choosing to ask survives a restart.
    #[serde(default = "default_auto_approve")]
    auto_approve: bool,
}

fn default_auto_approve() -> bool {
    true
}

type AgentAccess = BTreeMap<String, ProjectAccess>;

fn builtin_profile(id: &str) -> bool {
    matches!(id, "claude" | "codex")
}

fn source_key(id: &str, launch_pin: Option<&str>) -> String {
    // Registered profile IDs cannot contain a colon.
    launch_pin.map_or_else(|| id.to_owned(), |pin| format!("{id}:{pin}"))
}

#[derive(Clone, Default)]
struct AccessChannels(Arc<std::sync::Mutex<AccessState>>);

#[derive(Default)]
struct AccessState {
    profiles: BTreeMap<String, (Option<String>, ProjectAccess)>,
    new_profile: Option<ProjectAccess>,
    channels: BTreeMap<String, watch::Sender<ProjectAccess>>,
}

impl AccessState {
    // The caller resolves this ID and fingerprint through the host's protected agent roster.
    fn access(&self, key: &str) -> ProjectAccess {
        let (id, pin) = key.split_once(':').map_or((key, None), |(id, pin)| (id, Some(pin)));
        if builtin_profile(id) != pin.is_none() {
            return ProjectAccess::default();
        }
        match self.profiles.get(id) {
            Some((saved, access)) if saved.as_deref() == pin => access.clone(),
            Some(_) => ProjectAccess::default(),
            None => self.new_profile.clone().unwrap_or_default(),
        }
    }
}

impl AccessChannels {
    fn from_grant(grant: &Grant) -> Self {
        let channels = Self::default();
        channels.replace(grant);
        channels
    }

    fn replace(&self, grant: &Grant) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.new_profile = grant.computer_owned.then(|| grant.connected_access(grant.project_auto_approve));
        state.profiles = grant
            .sources_by_agent()
            .into_iter()
            .map(|(id, sources)| (id.clone(), (grant.source_pin(&id).map(str::to_owned), sources)))
            .collect();
        for (key, channel) in &state.channels {
            let next = state.access(key);
            channel.send_if_modified(|current| {
                if *current == next {
                    return false;
                }
                *current = next;
                true
            });
        }
    }

    fn channel(&self, id: &str) -> watch::Sender<ProjectAccess> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let access = state.access(id);
        state.channels.entry(id.to_owned()).or_insert_with(|| watch::channel(access).0).clone()
    }

    fn for_profile(&self, profile: &LocalProfile) -> watch::Receiver<ProjectAccess> {
        self.channel(&source_key(&profile.id, profile.launch_pin.as_deref())).subscribe()
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Grant {
    #[serde(default)]
    computer_owned: bool,
    #[serde(default)]
    local_only: bool,
    id: Uuid,
    label: String,
    provider: Provider,
    #[serde(default)]
    agent_profile_id: Option<String>,
    #[serde(default)]
    agent_label: Option<String>,
    #[serde(default)]
    launch_pin: Option<String>,
    #[serde(flatten, default)]
    settings: AgentSettings,
    project_path: PathBuf,
    #[serde(flatten, default)]
    access: ProjectAccess,
    #[serde(default)]
    repository_bound: bool,
    #[serde(default = "default_auto_approve")]
    project_auto_approve: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    agent_access: AgentAccess,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    source_pins: BTreeMap<String, String>,
    api_base: String,
    owner_namespace: String,
    device_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pairing_ticket: Option<String>,
}

impl Grant {
    fn original_profile(&self) -> &str {
        self.agent_profile_id.as_deref().unwrap_or(self.provider.name())
    }

    fn sources_by_agent(&self) -> AgentAccess {
        let original = self.original_profile();
        if !self.computer_owned {
            return BTreeMap::from([(original.to_owned(), self.sources_for(original))]);
        }
        std::iter::once(original)
            .chain(["codex", "claude"])
            .chain(self.agent_access.keys().map(String::as_str))
            .chain(self.source_pins.keys().map(String::as_str))
            .map(|id| (id.to_owned(), self.sources_for(id)))
            .collect()
    }

    fn source_pin(&self, id: &str) -> Option<&str> {
        if builtin_profile(id) {
            return None;
        }
        self.source_pins
            .get(id)
            .map(String::as_str)
            .or_else(|| (id == self.original_profile()).then_some(self.launch_pin.as_deref()).flatten())
    }

    fn sources_for(&self, id: &str) -> ProjectAccess {
        let auto = if id == self.original_profile() {
            self.access.auto_approve
        } else {
            self.agent_access.get(id).map_or(self.project_auto_approve, |a| a.auto_approve)
        };
        self.connected_access(auto)
    }

    fn connected_access(&self, auto_approve: bool) -> ProjectAccess {
        ProjectAccess {
            github_repository: self.access.github_repository.clone(),
            work_context: true,
            auto_approve,
        }
    }

    fn set_auto_approve(&mut self, profile: &str, enabled: bool, pin: Option<String>) -> bool {
        let old = self.sources_for(profile);
        if old.auto_approve == enabled && self.source_pin(profile) == pin.as_deref() {
            return false;
        }
        if let Some(pin) = pin {
            self.source_pins.insert(profile.to_owned(), pin);
        }
        if profile == self.original_profile() {
            self.access.auto_approve = enabled;
        } else {
            self.agent_access.insert(
                profile.to_owned(),
                ProjectAccess { auto_approve: enabled, work_context: true, ..Default::default() },
            );
        }
        true
    }

    async fn bind_existing_repository(&mut self) -> bool {
        if self.repository_bound {
            return false;
        }
        // Retain an existing owner pin even when the local Git remote changed. The hosted
        // tool independently checks the current origin immediately before each request.
        let previous = self
            .access
            .github_repository
            .clone()
            .or_else(|| self.agent_access.values().find_map(|access| access.github_repository.clone()));
        let pinned = match previous {
            Some(repository) => repository,
            None => match repository::github_origin(&self.project_path).await {
                Ok(repository) => repository,
                // An offline/removable checkout may become available on the next restore.
                Err(_) => return false,
            },
        };
        self.access.github_repository = Some(pinned);
        self.repository_bound = true;
        true
    }

    fn fixed_profile(&self, requested: Option<&str>) -> Result<&str, String> {
        let id = self.original_profile();
        if requested.is_some_and(|requested| requested != id) {
            return Err("This project is authorized for its original agent only.".into());
        }
        Ok(id)
    }

    async fn check_folder(&self, diagnostics: &crate::support_reports::Recorder) -> Result<(), String> {
        let path = self.project_path.clone();
        tokio::task::spawn_blocking(move || context::check_granted_folder(&path))
            .await
            .map_err(|_| "The project folder check stopped.")?
            .map_err(|error| error.report(diagnostics))
    }
}

pub(crate) struct WorkConnector {
    controller: Mutex<Controller>,
    login_changes: watch::Sender<()>,
    committed: watch::Sender<()>,
}

impl Default for WorkConnector {
    fn default() -> Self {
        Self {
            controller: Mutex::default(),
            login_changes: watch::channel(()).0,
            committed: watch::channel(()).0,
        }
    }
}

#[derive(Default)]
struct Controller {
    loaded: bool,
    parked: Option<String>,
    unverified_marker: Option<String>,
    needs_resolution: bool,
    login_revision: u64,
    selected: Option<PathBuf>,
    projects: Vec<Project>,
    owner: Option<String>,
    notice: relay::Notice,
}

struct Project {
    grant: Grant,
    policy: ProjectPolicy,
    task: Option<JoinHandle<()>>,
    notice: relay::Notice,
    retry: Arc<tokio::sync::Notify>,
    revoked: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Clone)]
struct ProjectPolicy {
    computer_owned: Arc<std::sync::atomic::AtomicBool>,
    sources: AccessChannels,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectorStatus {
    enabled: bool,
    computer_owned: bool,
    local_only: bool,
    connector_id: Option<Uuid>,
    label: Option<String>,
    provider: Option<Provider>,
    agent_profile_id: Option<String>,
    agent_label: Option<String>,
    #[serde(flatten)]
    settings: AgentSettings,
    project_path: Option<PathBuf>,
    github_repository: Option<String>,
    work_context: bool,
    auto_approve: bool,
    default_auto_approve: bool,
    agent_access: BTreeMap<String, serde_json::Value>,
    #[serde(skip)]
    source_pins: BTreeMap<String, Option<String>>,
    last_error: Option<String>,
}

fn revision(account: &AppState, scope: Option<&str>) -> Result<u64, String> {
    let current = account.startup_credits.active_revision().ok_or("Your sign-in is changing.")?;
    if scope.is_some_and(|s| s.parse::<u64>().ok() != Some(current)) {
        return Err("Your sign-in changed. Open project sharing again.".into());
    }
    Ok(current)
}

fn sign_in_marker(account: &AppState, origin: &str) -> Result<String, String> {
    let login =
        account.tokens()?.stored_login_id().ok_or("Sign in to authorize a project on this computer.")?;
    Ok(copilot_client::api::sha256_hex(format!("desktop-login\n{origin}\n{login}").as_bytes()))
}

enum OwnerError {
    Access(String),
    Network(String),
}

impl From<String> for OwnerError {
    fn from(message: String) -> Self {
        Self::Access(message)
    }
}

impl From<OwnerError> for String {
    fn from(error: OwnerError) -> Self {
        match error {
            OwnerError::Access(message) | OwnerError::Network(message) => message,
        }
    }
}

async fn owner(account: &AppState, wake: bool, local_setup: bool) -> Result<(String, String), OwnerError> {
    let expected = revision(account, None)?;
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    let marker = sign_in_marker(account, &origin)?;
    let secrets = account.project_store.as_ref();
    let cached = pairing::cached_owner(secrets, &marker)?;
    if local_setup {
        // Explicit offline authorization is scoped to this persisted sign-in credential.
        // An inaccessible older account grant must keep its own slot.
        return Ok((pairing::local_owner(secrets, &marker, cached)?, marker));
    }
    if let Some(key) = cached
        && key != marker
    {
        return Ok((key, marker));
    }
    use copilot_client::auth::AuthError;
    let token = account.api_tokens()?.current().await.map_err(|err| match err {
        AuthError::Store(_) | AuthError::InteractionRequired => OwnerError::Access(err.to_string()),
        AuthError::NotSignedIn(_) => OwnerError::Network(err.to_string()),
    })?;
    let login = copilot_client::data_cache::namespace(&origin, &token.access_token, None);
    let key = match pairing::cached_owner(secrets, &login)? {
        Some(key) => key,
        None => {
            let api =
                account.api(&account.handle, wake).await.map_err(OwnerError::Network)?.with_profile(None);
            let me = api.get("/me").await.map_err(|error| {
                use copilot_client::api::ApiError;
                let transient =
                    matches!(error, ApiError::Network(_) | ApiError::Status { status: 429 | 500..=599, .. });
                let message = crate::api_error(&account.handle, error);
                if transient { OwnerError::Network(message) } else { OwnerError::Access(message) }
            })?;
            crate::local_recording::account_key(&origin, &me)?
        }
    };
    account.startup_credits.with_login(|active| {
        if active != Some(expected) {
            return Err("Your sign-in changed.".into());
        }
        pairing::remember_owner(secrets, &login, &key)?;
        pairing::verified(secrets, &marker, &key)
    })?;
    Ok((key, login))
}

/// Record only an authenticated account-wide Me response for the still-active sign-in.
pub(crate) async fn observed_account(account: &AppState, expected: u64, me: &serde_json::Value) {
    let state = account.handle.state::<WorkConnector>();
    let mut c = state.controller.lock().await;
    if revision(account, None) != Ok(expected)
        || c.load(account, state.login_changes.subscribe()).await.is_err()
        || c.parked.is_some()
        || c.unverified_marker.is_none()
    {
        return;
    }
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    if let Ok(key) = crate::local_recording::account_key(&origin, me) {
        let result = account.startup_credits.with_login(|active| {
            if active == Some(expected) {
                c.verified_owner(account.project_store.as_ref(), &key)
            } else {
                Ok(())
            }
        });
        if let Err(error) = result {
            c.park(error);
        } else if !c.loaded {
            state.committed.send_replace(());
        }
    }
}

impl Controller {
    fn project_index(&self, connector_id: Option<Uuid>) -> Result<Option<usize>, String> {
        match connector_id {
            Some(id) => self.projects.iter().position(|p| p.grant.id == id).map(Some).ok_or_else(|| {
                "The project connection changed. Open the current project and try again.".into()
            }),
            None => match self.projects.len() {
                0 => Ok(None),
                1 => Ok(Some(0)),
                _ => Err("Choose the specific project to manage.".into()),
            },
        }
    }

    fn active_grant(&self, expected: u64, connector_id: Uuid) -> Result<&Grant, String> {
        if self.login_revision != expected {
            return Err("Your sign-in changed. Choose the project again.".into());
        }
        let project = self
            .projects
            .iter()
            .find(|p| p.grant.id == connector_id)
            .ok_or("The project connection changed. Open the current project and try again.")?;
        if project.revoked.load(std::sync::atomic::Ordering::Acquire) {
            return Err(
                "This project connection was revoked. Authorize the project again on this computer.".into()
            );
        }
        if self.owner.as_ref() != Some(&project.grant.owner_namespace) {
            return Err("This saved connection belongs to another account.".into());
        }
        Ok(&project.grant)
    }

    fn has_folder(&self, path: &std::path::Path) -> bool {
        self.projects.iter().any(|p| p.grant.project_path == path)
    }

    fn park(&mut self, error: String) {
        if self.parked.as_ref() != Some(&error) {
            pairing::note_storage_failure(
                &crate::support_reports::recorder_for_revision(self.login_revision),
                &error,
            );
        }
        relay::notice(&self.notice, Some(&error));
        self.parked = Some(error);
    }

    fn retry_restore(&mut self) {
        if self.parked.take().is_some() {
            self.needs_resolution |= self.unverified_marker.is_some();
            relay::notice(&self.notice, None);
        }
        for project in &self.projects {
            project.retry.notify_one();
        }
        if self.projects.is_empty() || self.projects.iter().any(|p| !p.grant.local_only && p.task.is_none()) {
            self.loaded = false;
        }
    }

    fn should_load(&self) -> Result<bool, String> {
        if let Some(message) = &self.parked {
            // A verification failure does not interrupt an already authorized offline project.
            return if !self.projects.is_empty() { Ok(false) } else { Err(message.clone()) };
        }
        Ok(!self.loaded)
    }

    fn verified_owner(&mut self, secrets: &dyn ProjectStorage, key: &str) -> Result<(), String> {
        let Some(marker) = &self.unverified_marker else { return Ok(()) };
        if pairing::cached_owner(secrets, marker)?.as_deref() != Some(key) {
            pairing::verified(secrets, marker, key)?;
        }
        let owner = pairing::cached_owner(secrets, marker)?.ok_or("Missing project owner.")?;
        if self.owner.as_ref() != Some(&owner) {
            // Reload the merged inventory, including projects from earlier verified sign-ins.
            for project in &mut self.projects {
                if project.grant.local_only && project.grant.owner_namespace == *marker {
                    project.grant.owner_namespace = owner.clone();
                }
            }
            self.owner = Some(owner);
            self.loaded = false;
        }
        self.unverified_marker = None;
        self.needs_resolution = false;
        Ok(())
    }

    async fn load(&mut self, account: &AppState, login: watch::Receiver<()>) -> Result<(), String> {
        let current = revision(account, None)?;
        if self.login_revision != current {
            self.suspend().await;
            self.login_revision = current;
        }
        if !self.should_load()? {
            return Ok(());
        }
        let result = self.load_saved(account, login, current).await;
        if let Err(error) = &result {
            self.park(error.clone());
        }
        result
    }

    async fn load_saved(
        &mut self,
        account: &AppState,
        login: watch::Receiver<()>,
        current: u64,
    ) -> Result<(), String> {
        let store = account.project_store.as_ref();
        let identity = pairing::saved_login(store, || {
            let environment = account.settings.lock().unwrap().environment;
            let signed_in = match environment {
                crate::Environment::Cloud => account.signed_in().is_some(),
                crate::Environment::Local => account.dev_tokens.is_set(),
            };
            if !signed_in {
                return Ok(None);
            }
            let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
            sign_in_marker(account, &origin).map(Some)
        })?;
        if let Some(identity) = identity {
            let known = pairing::cached_owner(store, &identity)?;
            let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
            if known.as_ref() == Some(&identity)
                && store.retired(&identity).map_err(pairing::storage_error)?
                && pairing::load(store, &identity, &identity, &origin)?.is_empty()
            {
                self.owner = Some(identity);
                self.loaded = true;
                return Ok(());
            }
            let needs_resolution = known.is_none();
            let key = known.unwrap_or_else(|| identity.clone());
            let unverified = key == identity;
            let http = relay::client(&account.client)?;
            let mut grants = account.startup_credits.with_login(|active| {
                if active != Some(current) {
                    return Err("Your sign-in changed while restoring project sharing.".into());
                }
                pairing::load(store, &key, &identity, &origin)
            })?;
            let checked_legacy = grants.iter().any(|g| !g.repository_bound);
            let mut migrated = BTreeMap::new();
            for grant in &mut grants {
                if grant.bind_existing_repository().await {
                    migrated.insert(
                        grant.id,
                        (grant.project_path.clone(), grant.access.github_repository.clone()),
                    );
                }
            }
            account.startup_credits.with_login(|active| -> Result<(), String> {
                if active != Some(current) {
                    return Err("Your sign-in changed while restoring project sharing.".into());
                }
                // A background relay can retire a grant during Git discovery. Re-read the
                // owner's inventory under the login guard before saving any migrated pin.
                if checked_legacy {
                    grants = pairing::load(store, &key, &identity, &origin)?;
                }
                for grant in &mut grants {
                    if !grant.repository_bound
                        && let Some((path, pinned)) = migrated.remove(&grant.id)
                        && path == grant.project_path
                    {
                        let mut updated = grant.clone();
                        updated.access.github_repository = pinned;
                        updated.repository_bound = true;
                        match pairing::save(store, &updated) {
                            Ok(()) => *grant = updated,
                            Err(error) => pairing::note_storage_failure(
                                &crate::support_reports::recorder_for_revision(current),
                                &error,
                            ),
                        }
                    }
                    if !grant.local_only && grant.pairing_ticket.is_none() && !origin.contains("{host}") {
                        grant.api_base = relay::api_base(&origin)?;
                    }
                }
                self.projects.retain(|project| {
                    let present = grants.iter().any(|g| g.id == project.grant.id);
                    if !present {
                        direct::cancel_project(&account.handle, project.grant.id);
                    }
                    present
                });
                for grant in grants {
                    if let Some(index) = self.projects.iter().position(|p| p.grant.id == grant.id) {
                        let project = &mut self.projects[index];
                        if project.task.is_none()
                            && !grant.local_only
                            && (!grant.device_token.is_empty() || grant.pairing_ticket.is_some())
                        {
                            self.projects.remove(index);
                            self.attach(grant, http.clone(), login.clone(), account.handle.clone());
                            continue;
                        }
                        project.policy.sources.replace(&grant);
                        project
                            .policy
                            .computer_owned
                            .store(grant.computer_owned, std::sync::atomic::Ordering::Release);
                        project.grant = grant;
                    } else {
                        self.attach(grant, http.clone(), login.clone(), account.handle.clone());
                    }
                }
                self.owner = Some(key);
                self.unverified_marker = unverified.then_some(identity);
                self.needs_resolution = needs_resolution;
                Ok(())
            })?;
        }
        self.loaded = true;
        Ok(())
    }

    fn attach(&mut self, grant: Grant, http: reqwest::Client, login: watch::Receiver<()>, app: AppHandle) {
        let owner = grant.owner_namespace.clone();
        let id = grant.id;
        let expected = self.login_revision;
        let notify_app = app.clone();
        self.start(
            grant,
            login,
            move |mut grant, info, retry, policy| async move {
                let account = app.state::<AppState>();
                let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
                if grant.device_token.is_empty() && grant.pairing_ticket.is_some() {
                    // Restoring needs the same signed-in account and the saved encrypted ticket.
                    // The outer worker cancels this loop when the login changes. Direct use
                    // remains available while the account or the relay is temporarily offline.
                    let mut delay = 2;
                    loop {
                        // The ordinary foreground API helper waits for the wake service.
                        // A fixed relay can already be online when this Mac starts in the background.
                        let api = account.api_tokens().and_then(|tokens| {
                            copilot_client::api::ApiClient::new(&origin, tokens)
                                .map(|api| api.with_client(account.client.clone()))
                                .map_err(|err| err.to_string())
                        });
                        let result = match api {
                            Ok(api) => resume::recover(&api, &grant, &origin).await,
                            Err(_) => Err(resume::RecoveryError::Unavailable),
                        };
                        let message = match result {
                            Ok(token) => {
                                grant.device_token = token;
                                break;
                            }
                            Err(resume::RecoveryError::Revoked) => {
                                relay::notice(&info, Some("This shared connection is no longer available. Disconnect this project and connect it again to resume sharing."));
                                return;
                            }
                            Err(resume::RecoveryError::Access) => "Project access is ready on this computer. Check your CoRuby sign-in to resume sharing.",
                            Err(resume::RecoveryError::Unavailable) => "Project access is ready on this computer. Waiting to reconnect to the CoRuby server.",
                        };
                        relay::notice(&info, Some(message));
                        tokio::select! {
                            _ = tokio::time::sleep(std::time::Duration::from_secs(delay)) => {},
                            _ = retry.notified() => {},
                        }
                        delay = (delay * 2).min(30);
                    }
                }
                if grant.pairing_ticket.is_none() && origin.contains("{host}") {
                    loop {
                        if let Ok(url) = account.fill_url(&app, &origin, true).await
                            && let Ok(url) = relay::api_base(&url)
                        {
                            grant.api_base = url;
                            break;
                        }
                        relay::notice(&info, Some("Waiting to reconnect to the CoRuby server."));
                        tokio::select! {
                            _ = tokio::time::sleep(std::time::Duration::from_secs(3)) => {},
                            _ = retry.notified() => {},
                        }
                    }
                }
                relay::work(http, grant, info, retry, policy, app).await;
            },
            move || {
                let account = notify_app.state::<AppState>();
                account.startup_credits.with_login(|_| {
                    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
                    let store = account.project_store.as_ref();
                    if let Err(error) = pairing::retire_project(store, &owner, id, &origin) {
                        tracing::warn!("Could not retire revoked project credential: {error}");
                    }
                });
                direct::cancel_project(&notify_app, id);
                paired_event(&notify_app, expected, None);
            },
        );
    }

    fn start<F: Future<Output = ()> + Send + 'static>(
        &mut self,
        grant: Grant,
        mut login: watch::Receiver<()>,
        work: impl FnOnce(Grant, relay::Notice, Arc<tokio::sync::Notify>, ProjectPolicy) -> F,
        on_revoked: impl FnOnce() + Send + 'static,
    ) {
        let policy = ProjectPolicy {
            computer_owned: Arc::new(std::sync::atomic::AtomicBool::new(grant.computer_owned)),
            sources: AccessChannels::from_grant(&grant),
        };
        let mut project = Project {
            policy: policy.clone(),
            grant,
            task: None,
            notice: Arc::default(),
            retry: Arc::default(),
            revoked: Arc::default(),
        };
        if !project.grant.local_only
            && project.grant.device_token.is_empty()
            && project.grant.pairing_ticket.is_none()
        {
            relay::notice(
                &project.notice,
                Some(
                    "Project access on this computer is ready. Remote sharing is paused because its saved credential is unavailable. Retry or reconnect to resume remote sharing.",
                ),
            );
        } else if !project.grant.local_only {
            let revoked = project.revoked.clone();
            let worker = work(project.grant.clone(), project.notice.clone(), project.retry.clone(), policy);
            project.task = Some(tokio::spawn(async move {
                tokio::select! {
                    biased;
                    _ = login.changed() => {},
                    _ = worker => {
                        revoked.store(true, std::sync::atomic::Ordering::Release);
                        on_revoked();
                    },
                }
            }));
        }
        self.projects.push(project);
    }

    fn status(&self) -> ConnectorStatus {
        self.projects
            .first()
            .map(Project::status)
            .unwrap_or_else(|| ConnectorStatus::from_grant(None, &self.notice))
    }

    async fn suspend(&mut self) {
        for mut project in std::mem::take(&mut self.projects) {
            project.stop().await;
        }
        self.owner = None;
        self.selected = None;
        self.loaded = false;
        self.parked = None;
        self.unverified_marker = None;
        self.needs_resolution = false;
        relay::notice(&self.notice, None);
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        if let Some(worker) = self.task.take() {
            worker.abort();
        }
    }
}

impl Project {
    fn allow_agent_switching(&mut self, store: &dyn ProjectStorage) -> Result<(), String> {
        let mut updated = self.grant.clone();
        updated.computer_owned = true;
        pairing::save(store, &updated)?;
        self.policy.sources.replace(&updated);
        self.grant = updated;
        self.policy.computer_owned.store(true, std::sync::atomic::Ordering::Release);
        self.retry.notify_one();
        Ok(())
    }

    async fn stop(&mut self) {
        if let Some(worker) = self.task.take() {
            worker.abort();
            let _ = worker.await;
        }
    }

    fn status(&self) -> ConnectorStatus {
        ConnectorStatus::from_grant(Some(&self.grant), &self.notice)
    }
}

impl ConnectorStatus {
    fn from_grant(g: Option<&Grant>, notice: &relay::Notice) -> Self {
        Self {
            enabled: g.is_some(),
            computer_owned: g.is_some_and(|grant| grant.computer_owned),
            local_only: g.is_some_and(|g| g.local_only),
            connector_id: g.map(|g| g.id),
            label: g.map(|g| g.label.clone()),
            provider: g.map(|g| g.provider),
            agent_profile_id: g.and_then(|g| g.agent_profile_id.clone()),
            agent_label: g.and_then(|g| g.agent_label.clone()),
            settings: g.map(|g| g.settings.clone()).unwrap_or_default(),
            project_path: g.map(|g| g.project_path.clone()),
            github_repository: g.and_then(|g| g.access.github_repository.clone()),
            work_context: g.is_some(),
            auto_approve: g.is_some_and(|g| g.access.auto_approve),
            default_auto_approve: g.is_none_or(|g| g.project_auto_approve),
            agent_access: g
                .into_iter()
                .flat_map(Grant::sources_by_agent)
                .map(|(id, access)| {
                    (
                        id,
                        json!({"githubRepository":access.github_repository, "workContext":access.work_context,
                    "autoApprove":access.work_context && access.auto_approve}),
                    )
                })
                .collect(),
            source_pins: g
                .into_iter()
                .flat_map(|grant| {
                    grant.sources_by_agent().into_iter().filter_map(move |(id, access)| {
                        if builtin_profile(&id) || access == ProjectAccess::default() {
                            return None;
                        }
                        let pin = grant.source_pin(&id).map(str::to_owned);
                        Some((id, pin))
                    })
                })
                .collect(),
            last_error: notice.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }
    fn check_custom_sources(mut self, mut fingerprint: impl FnMut(&str) -> Option<String>) -> Self {
        for (id, saved) in &self.source_pins {
            if saved.is_some() && fingerprint(id) == *saved {
                continue;
            }
            self.agent_access
                .insert(id.clone(), json!({"githubRepository":null,"workContext":false,"autoApprove":false}));
            if self.agent_profile_id.as_deref().or_else(|| self.provider.map(|p| p.name()))
                == Some(id.as_str())
            {
                self.github_repository = None;
                self.work_context = false;
                self.auto_approve = false;
            }
        }
        self
    }

    fn on_host(self, app: &AppHandle) -> Self {
        // Display current registration state from the local profile file. Execution also
        // requires the separately protected launch approval on the project computer.
        self.check_custom_sources(|id| {
            let (mut launch, _, _) = crate::agent_hub::binding(app, Some(id), "acp").ok()?;
            acp::fingerprint(launch.as_mut()?).ok()
        })
    }
}

pub(crate) fn restore(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<WorkConnector>();
        let mut committed = state.committed.subscribe();
        let mut retiring = state.login_changes.subscribe();
        loop {
            let account = app.state::<AppState>();
            let pending = {
                let mut c = state.controller.lock().await;
                let ready = c.load(&account, state.login_changes.subscribe()).await.is_ok();
                (ready && c.parked.is_none() && c.needs_resolution).then_some(c.login_revision)
            };
            if let Some(expected) = pending {
                // Resolve returning owners outside the lock so offline questions can still run.
                let resolved = tokio::select! {
                    biased;
                    result = retiring.changed() => { if result.is_err() { return; } continue; },
                    result = committed.changed() => { if result.is_err() { return; } continue; },
                    result = owner(&account, false, false) => result,
                };
                let mut c = state.controller.lock().await;
                if c.login_revision != expected
                    || revision(&account, None) != Ok(expected)
                    || !c.needs_resolution
                {
                    continue;
                }
                match resolved {
                    Ok((key, login)) => {
                        let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
                        let store = account.project_store.as_ref();
                        let result = account.startup_credits.with_login(|active| {
                            if active == Some(expected) {
                                // Legacy LAN grants may identify a returning owner by the original login namespace.
                                pairing::load(store, &key, &login, &origin)?;
                                c.verified_owner(store, &key)?;
                            }
                            Ok::<_, String>(())
                        });
                        if let Err(error) = result {
                            c.park(error);
                        } else {
                            continue;
                        }
                    }
                    Err(OwnerError::Access(error)) => c.park(error),
                    Err(OwnerError::Network(_)) => {
                        drop(c);
                        tokio::select! {
                            _ = tokio::time::sleep(std::time::Duration::from_secs(3)) => {},
                            change = committed.changed() => if change.is_err() { return; },
                        }
                        continue;
                    }
                }
            }
            if committed.changed().await.is_err() {
                return;
            }
        }
    });
}

pub(crate) fn login_committed(account: &AppState) {
    account.handle.state::<WorkConnector>().committed.send_replace(());
}

pub(crate) fn resumed(app: &AppHandle) {
    if let Some(state) = app.try_state::<WorkConnector>()
        && let Ok(c) = state.controller.try_lock()
    {
        for project in &c.projects {
            project.retry.notify_one();
        }
        if !c.loaded && c.parked.is_none() {
            state.committed.send_replace(());
        }
    }
}

async fn validated_local(
    app: &AppHandle,
    account: &AppState,
    expected: u64,
    connector_id: Uuid,
) -> Result<(Grant, AccessChannels), String> {
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let state = app.state::<WorkConnector>();
    let mut c = state.controller.lock().await;
    c.load(account, state.login_changes.subscribe()).await?;
    if revision(account, None)? != expected {
        return Err("Your sign-in changed. Choose the project again.".into());
    }
    let grant = c.active_grant(expected, connector_id)?.clone();
    let index = c.project_index(Some(connector_id))?.ok_or("Choose a connected project.")?;
    let sources = c.projects[index].policy.sources.clone();
    drop(c);
    grant.check_folder(&diagnostics).await?;
    Ok((grant, sources))
}

#[tauri::command]
pub(crate) async fn work_connector_local(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: Option<String>,
) -> Result<Option<serde_json::Value>, String> {
    Ok(read_descriptors(&window, &state, &account, account_scope.as_deref()).await?.into_iter().next())
}

#[tauri::command]
pub(crate) async fn work_connector_locals(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: String,
) -> Result<Vec<serde_json::Value>, String> {
    read_descriptors(&window, &state, &account, Some(&account_scope)).await
}

async fn read_descriptors(
    window: &WebviewWindow,
    state: &WorkConnector,
    account: &AppState,
    scope: Option<&str>,
) -> Result<Vec<serde_json::Value>, String> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Unavailable in this window.".into());
    }
    let expected = revision(account, scope)?;
    let mut descriptors = {
        let c = read_status(state, account, scope, None).await?;
        local_descriptors(&c)
    };
    if descriptors.iter().any(|d| d.get("agents").is_some()) {
        let host = window.app_handle().clone();
        let roster = tokio::task::spawn_blocking(move || crate::agent_hub::project_agents(&host, false))
            .await
            .map_err(|_| "Couldn't read this computer’s agents.")?
            .unwrap_or_default();
        for descriptor in &mut descriptors {
            if descriptor.get("agents").is_some() {
                roster.advertise(descriptor, false);
            }
        }
    }
    if revision(account, None)? != expected {
        return Err("Your sign-in changed.".into());
    }
    Ok(descriptors)
}

fn local_descriptors(c: &Controller) -> Vec<serde_json::Value> {
    c.projects.iter().filter(|p| !p.revoked.load(std::sync::atomic::Ordering::Acquire))
        .filter(|p| c.owner.as_ref() == Some(&p.grant.owner_namespace))
        .map(|p| {
            let g = &p.grant;
            let mut descriptor = json!({
                "id":g.id, "label":g.label, "agent":g.provider, "agent_label":g.agent_label,
                "project_label":g.project_path.file_name().and_then(|name| name.to_str()).unwrap_or("Project"),
                "model":g.settings.model, "effort":g.settings.effort, "supports_streaming":true,
                "supports_model_settings":!matches!(g.provider, Provider::Acp), "local":true, "online":true,
                "localOnly":g.local_only,
            });
            if g.computer_owned {
                descriptor["agents"] = json!([]);
                descriptor["default_agent_id"] = serde_json::Value::Null;
            }
            descriptor
        }).collect()
}

struct LocalProfile {
    id: String,
    launch_pin: Option<String>,
    provider: Provider,
    launch: Option<crate::agent_hub::AgentLaunch>,
    behavior: String,
}

fn resolve_project_agent(
    app: &AppHandle,
    grant: &Grant,
    requested: Option<&str>,
) -> Result<LocalProfile, String> {
    if grant.computer_owned {
        let roster = crate::agent_hub::project_agents(app, false)?;
        let selected = roster
            .selected(requested.or(grant.agent_profile_id.as_deref()))
            .ok_or("The selected agent is unavailable on the project computer. Choose an available agent.")?;
        return Ok(LocalProfile {
            id: selected.id.clone(),
            launch_pin: selected.launch.clone().as_mut().map(acp::fingerprint).transpose()?,
            provider: selected.provider,
            launch: selected.launch.clone(),
            behavior: roster.behavior,
        });
    }
    let id = grant.fixed_profile(requested)?;
    if !matches!(grant.provider, Provider::Acp) {
        return Ok(LocalProfile {
            id: id.into(),
            launch_pin: None,
            provider: grant.provider,
            launch: None,
            behavior: crate::agent_hub::behavior(app, id)?,
        });
    }
    let (launch, _, behavior) = crate::agent_hub::binding(app, Some(id), "acp")?;
    let mut launch = launch.ok_or("Choose a registered agent on the work laptop.")?;
    let pin = acp::fingerprint(&mut launch)?;
    if grant.launch_pin.as_deref() != Some(pin.as_str()) {
        return Err("The registered agent's launch settings changed. Reconnect the project on the work laptop to use them.".into());
    }
    Ok(LocalProfile {
        id: id.into(),
        launch_pin: Some(pin),
        provider: grant.provider,
        launch: Some(launch),
        behavior,
    })
}

pub(crate) fn installed_program(provider: &str) -> Option<PathBuf> {
    let provider = match provider {
        "codex" => Provider::Codex,
        "claude" => Provider::Claude,
        _ => return None,
    };
    agent::executable(provider).ok()
}

fn local_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Manage this laptop from the main CoRuby window.".into())
    }
}

#[tauri::command]
pub(crate) async fn work_connector_status(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: Option<String>,
    retry: Option<bool>,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let c = read_status(&state, &account, account_scope.as_deref(), retry).await?;
    Ok(c.status().on_host(window.app_handle()))
}

#[tauri::command]
pub(crate) async fn work_connector_statuses(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: Option<String>,
    retry: Option<bool>,
) -> Result<Vec<ConnectorStatus>, String> {
    local_window(&window)?;
    let c = read_status(&state, &account, account_scope.as_deref(), retry).await?;
    Ok(c.projects.iter().map(|p| p.status().on_host(window.app_handle())).collect())
}

async fn read_status<'a>(
    state: &'a WorkConnector,
    account: &AppState,
    scope: Option<&str>,
    retry: Option<bool>,
) -> Result<tokio::sync::MutexGuard<'a, Controller>, String> {
    let expected = revision(account, scope)?;
    let mut c = state.controller.lock().await;
    if retry == Some(true) && revision(account, None)? == expected {
        account.retry_saved_login();
        account.project_store.retry_legacy();
        c.retry_restore();
        state.committed.send_replace(());
    }
    c.load(account, state.login_changes.subscribe()).await?;
    if revision(account, None)? != expected {
        return Err("Your sign-in changed.".into());
    }
    Ok(c)
}

#[tauri::command]
pub(crate) async fn work_connector_open_project_folder(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: String,
    connector_id: Uuid,
) -> Result<(), String> {
    local_window(&window)?;
    let expected = revision(&account, Some(&account_scope))?;
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    let grant = c.active_grant(expected, connector_id)?;
    grant.check_folder(&crate::support_reports::recorder_for_revision(expected)).await?;
    account.startup_credits.with_login(|active| {
        if active != Some(expected) {
            return Err("Your sign-in changed. Open your agent again.".into());
        }
        // A relay can revoke the grant while the filesystem check is running.
        let grant = c.active_grant(expected, connector_id)?;
        let path = dunce::simplified(&grant.project_path)
            .to_str()
            .ok_or("The project folder path must be UTF-8.")?;
        window.opener().open_path(path, None::<&str>).map_err(|error| error.to_string())
    })
}

#[tauri::command]
pub(crate) async fn work_connector_choose_project(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: Option<String>,
) -> Result<Option<String>, String> {
    local_window(&window)?;
    let expected = revision(&account, account_scope.as_deref())?;
    {
        let mut c = state.controller.lock().await;
        if c.login_revision != expected {
            c.suspend().await;
            c.login_revision = expected;
        }
    }
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let (send, receive) = oneshot::channel();
    window.dialog().file().set_title("Choose the project CoRuby may read").pick_folder(move |chosen| {
        let _ = send.send(chosen);
    });
    let Some(chosen) = receive.await.map_err(|_| "Folder selection stopped.")? else { return Ok(None) };
    let path = chosen.into_path().map_err(|_| "Choose a local project folder.")?;
    let root = std::fs::canonicalize(&path).map_err(|e| context::ReadError::from(e).report(&diagnostics))?;
    if root.file_name().is_none() {
        return Err("Choose a project folder.".into());
    }
    context::check_directory(&root).map_err(|error| error.report(&diagnostics))?;
    let display = path.to_str().ok_or("The selected folder path must be UTF-8.")?.to_string();
    let mut c = state.controller.lock().await;
    if revision(&account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed. Choose the project under the current account.".into());
    }
    c.selected = Some(root);
    Ok(Some(display))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn work_connector_enable(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    project_path: String,
    provider: Option<String>,
    agent_profile_id: Option<String>,
    label: String,
    model: Option<String>,
    effort: Option<String>,
    local_only: Option<bool>,
    auto_approve: Option<bool>,
    account_scope: Option<String>,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let local_only = local_only.unwrap_or(false);
    let expected = revision(&account, account_scope.as_deref())?;
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let label = label.trim();
    if label.is_empty() || label.chars().count() > 120 {
        return Err("Enter a laptop name of up to 120 characters.".into());
    }
    let computer_owned = provider.is_none();
    if computer_owned && agent_profile_id.is_some() {
        return Err("Choose a provider for a fixed-agent connection.".into());
    }
    let settings = AgentSettings { model, effort };
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    let root =
        std::fs::canonicalize(project_path).map_err(|e| context::ReadError::from(e).report(&diagnostics))?;
    if c.selected.as_ref() != Some(&root) {
        return Err("Choose this project in the folder picker before connecting.".into());
    }
    context::check_directory(&root).map_err(|error| error.report(&diagnostics))?;
    let project_label: String = root
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Choose a project folder.")?
        .chars()
        .take(120)
        .collect();
    let login = state.login_changes.subscribe();
    if revision(&account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed. Choose the project again.".into());
    }
    let (owner_namespace, login_alias) = owner(&account, !local_only, local_only)
        .await
        .map_err(String::from)
        .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?;
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    if c.owner.as_ref() != Some(&owner_namespace) {
        // Online verification may have promoted offline grants and discovered an older account inventory.
        c.load_saved(&account, state.login_changes.subscribe(), expected).await?;
    }
    if c.has_folder(&root) {
        return Err("This project folder is already connected on this computer.".into());
    }
    let roster = if computer_owned { Some(crate::agent_hub::project_agents(&app, true)?) } else { None };
    let (provider, profile_id, agent_label, launch_pin) = if let Some(roster) = &roster {
        match roster.selected(None) {
            Some(agent) => (
                agent.provider,
                Some(agent.id.clone()),
                Some(agent.name.clone()),
                agent.launch.clone().as_mut().map(acp::fingerprint).transpose()?,
            ),
            None => (Provider::Codex, None, None, None),
        }
    } else {
        let provider = match provider.as_deref() {
            Some("codex") => Provider::Codex,
            Some("claude") => Provider::Claude,
            Some("acp") => Provider::Acp,
            _ => return Err("Choose an available project agent.".into()),
        };
        let (mut launch, name, _) =
            crate::agent_hub::binding(&app, agent_profile_id.as_deref(), provider.name())?;
        let pin = if matches!(provider, Provider::Acp) {
            Some(acp::fingerprint(launch.as_mut().ok_or("Select a registered agent on the work laptop.")?)?)
        } else {
            agent::executable(provider)?;
            None
        };
        (provider, Some(agent_profile_id.unwrap_or_else(|| provider.name().into())), Some(name), pin)
    };
    settings.validate(provider)?;
    let github_repository = repository::github_origin(&root).await.ok();
    let project_auto_approve = auto_approve.unwrap_or(true);
    let mut source_pins = BTreeMap::new();
    if let Some(roster) = &roster {
        for agent in &roster.agents {
            if let Some(mut launch) = agent.launch.clone() {
                source_pins.insert(agent.id.clone(), acp::fingerprint(&mut launch)?);
            }
        }
    }
    let custom = matches!(provider, Provider::Acp);
    let http = relay::client(&account.client)?;
    let (enrolled, api_base, api) = if local_only {
        (
            relay::Enrollment { id: Uuid::new_v4(), device_token: String::new(), pairing_ticket: None },
            String::new(),
            None,
        )
    } else {
        let api = account.api(&app, true).await?.with_profile(None);
        let api_base = relay::api_base(api.base_url())?;
        let mut enrollment = json!({
            "label":label,"project_label":project_label,"agent":provider,
            "supports_model_settings":!custom,"supports_streaming":true,
            "model":settings.model,"effort":settings.effort
        });
        if custom {
            enrollment["agent_label"] = json!(agent_label);
        }
        // A ticket is bound to the authenticated server that issued it. Legacy LAN
        // deployments with a changing host keep their existing protected device bearer.
        let request_ticket = cfg!(target_os = "macos") && !origin.contains("{host}");
        if request_ticket {
            enrollment["supports_pairing_ticket"] = json!(true);
        }
        let without_roster = enrollment.clone();
        if let Some(roster) = &roster {
            roster.advertise(&mut enrollment, true);
        }
        let mut result = api.call("POST", "/work-connectors", Some(&enrollment)).await;
        if roster.is_some() && result.as_ref().err().and_then(|err| err.status()) == Some(422) {
            enrollment = without_roster;
            result = api.call("POST", "/work-connectors", Some(&enrollment)).await;
        }
        if request_ticket && result.as_ref().err().and_then(|err| err.status()) == Some(422) {
            // Earlier servers validate unknown fields before registering a connector.
            enrollment.as_object_mut().unwrap().remove("supports_pairing_ticket");
            result = api.call("POST", "/work-connectors", Some(&enrollment)).await;
        }
        let response = match result {
            Ok(value) => value,
            Err(error) if error.status() == Some(422) && !custom && settings == AgentSettings::default() => {
                // A 0.4.2 relay rejects unknown fields before inserting. Preserve pairing with CLI defaults.
                api.call(
                    "POST",
                    "/work-connectors",
                    Some(&json!({"label":label,"project_label":project_label,"agent":provider})),
                )
                .await
                .map_err(|e| crate::api_error(&app, e))?
            }
            Err(error) if error.status() == Some(422) && custom => {
                return Err("Update the CoRuby server to connect a registered agent.".into());
            }
            Err(error) if error.status() == Some(422) => {
                return Err("Update the CoRuby server to save model and effort choices.".into());
            }
            Err(error) => return Err(crate::api_error(&app, error)),
        };
        let enrolled: relay::Enrollment =
            serde_json::from_value(response).map_err(|_| "Invalid pairing response.")?;
        (enrolled, api_base, Some(api))
    };
    let grant = Grant {
        computer_owned,
        local_only,
        id: enrolled.id,
        label: label.into(),
        provider,
        launch_pin,
        agent_profile_id: profile_id,
        agent_label,
        settings,
        project_path: root,
        access: ProjectAccess { work_context: true, github_repository, auto_approve: project_auto_approve },
        repository_bound: true,
        project_auto_approve,
        agent_access: Default::default(),
        source_pins,
        api_base,
        owner_namespace,
        device_token: enrolled.device_token,
        pairing_ticket: enrolled.pairing_ticket,
    };
    let enrolled_id = grant.id;
    let saved = account.startup_credits.with_login(|active| -> Result<(), String> {
        if active != Some(expected) {
            return Err("Your sign-in changed while pairing.".into());
        }
        if grant.pairing_ticket.as_deref().is_some_and(|ticket| {
            !resume::valid_ticket(ticket)
                || !resume::valid_device_token(&grant.device_token, &origin, &grant.owner_namespace)
        }) {
            return Err(
                "The CoRuby server returned an invalid project connection. Try connecting again.".into()
            );
        }
        pairing::remember_owner(account.project_store.as_ref(), &login_alias, &grant.owner_namespace)?;
        pairing::save(account.project_store.as_ref(), &grant)?;
        c.unverified_marker =
            (local_only && grant.owner_namespace == login_alias).then_some(login_alias.clone());
        c.needs_resolution = false;
        c.owner = Some(grant.owner_namespace.clone());
        c.selected = None;
        c.attach(grant, http, login, app.clone());
        Ok(())
    });
    if let Err(error) = saved {
        pairing::note_storage_failure(&diagnostics, &error);
        if let Some(api) = api {
            let _ = api.delete(&format!("/work-connectors/{enrolled_id}")).await;
        }
        return Err(error);
    }
    paired_event(&app, expected, Some(enrolled_id));
    Ok(c.projects.last().expect("newly attached project").status().on_host(window.app_handle()))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn work_connector_update_settings(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    model: Option<String>,
    effort: Option<String>,
    account_scope: Option<String>,
    connector_id: Option<Uuid>,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, account_scope.as_deref())?;
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    if revision(&account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed while opening the project settings.".into());
    }
    let index = c.project_index(connector_id)?.ok_or("Connect a project first.")?;
    let id = c.projects[index].grant.id;
    c.active_grant(expected, id)?;
    let project = &mut c.projects[index];
    let g = &mut project.grant;
    let settings = AgentSettings { model, effort };
    settings.validate(g.provider)?;
    if !g.local_only {
        let api = account.api(&app, true).await?.with_profile(None);
        if relay::api_base(api.base_url())? != g.api_base {
            return Err("The signed-in account changed. Open your agent in My agents again.".into());
        }
        api.call("PATCH", &format!("/work-connectors/{}", g.id), Some(&json!(settings)))
            .await
            .map_err(|e| crate::api_error(&app, e))?;
    }
    account.startup_credits.with_login(|active| -> Result<(), String> {
        if active != Some(expected) {
            return Err("Your sign-in changed while saving the project settings.".into());
        }
        if project.revoked.load(std::sync::atomic::Ordering::Acquire) {
            return Err("This project connection was revoked.".into());
        }
        let mut updated = g.clone();
        updated.settings = settings;
        pairing::save(account.project_store.as_ref(), &updated)
            .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?;
        *g = updated;
        Ok(())
    })?;
    Ok(project.status().on_host(window.app_handle()))
}

#[tauri::command]
pub(crate) async fn work_connector_allow_agent_switching(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: String,
    connector_id: Uuid,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, Some(&account_scope))?;
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    let grant = c.active_grant(expected, connector_id)?;
    grant.check_folder(&crate::support_reports::recorder_for_revision(expected)).await?;
    let index = c.project_index(Some(connector_id))?.ok_or("Choose a connected project.")?;
    account.startup_credits.with_login(|active| {
        if active != Some(expected) {
            return Err("Your sign-in changed. Open the project again.".into());
        }
        c.active_grant(expected, connector_id)?;
        let project = &mut c.projects[index];
        if !project.grant.computer_owned {
            crate::agent_hub::project_agents(window.app_handle(), true)?;
            project.allow_agent_switching(account.project_store.as_ref())?;
            paired_event(window.app_handle(), expected, None);
        }
        Ok(project.status().on_host(window.app_handle()))
    })
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AccessSource {
    AutoApprove,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn work_connector_set_access(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: String,
    connector_id: Uuid,
    agent_id: Option<String>,
    source: AccessSource,
    enabled: bool,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, Some(&account_scope))?;
    let changed = "Project access changed. Reopen the settings for this project.";
    let grant = {
        let mut controller = state.controller.lock().await;
        controller.load(&account, state.login_changes.subscribe()).await?;
        controller.active_grant(expected, connector_id)?.clone()
    };
    let profile = agent_id.unwrap_or_else(|| grant.original_profile().to_owned());
    let selected_pin = {
        let app = window.app_handle().clone();
        let (host_grant, requested) = (grant.clone(), profile.clone());
        // Resolve against the approved roster on the owner computer, including custom launch pins.
        tokio::task::spawn_blocking(move || resolve_project_agent(&app, &host_grant, Some(&requested)))
            .await
            .map_err(|_| "Couldn't check this computer's agents.")??
            .launch_pin
    };
    let mut c = state.controller.lock().await;
    account.startup_credits.with_login(|active| {
        if active != Some(expected) {
            return Err(changed.into());
        }
        let current = c.active_grant(expected, connector_id)?;
        if current.project_path != grant.project_path {
            return Err(changed.into());
        }
        let index = c.project_index(Some(connector_id))?.ok_or(changed)?;
        let project = &mut c.projects[index];
        let mut updated = project.grant.clone();
        let AccessSource::AutoApprove = source;
        if updated.set_auto_approve(&profile, enabled, selected_pin) {
            pairing::save(account.project_store.as_ref(), &updated)?;
            project.policy.sources.replace(&updated);
            project.grant = updated;
        }
        Ok(project.status().on_host(window.app_handle()))
    })
}

/// Stop every poll and in-flight answer as soon as the app retires a login.
pub(crate) fn login_changing(account: &AppState) {
    account.handle.state::<WorkConnector>().login_changes.send_replace(());
    direct::cancel(&account.handle);
}

fn paired_event(app: &AppHandle, revision: u64, id: Option<Uuid>) {
    let _ =
        app.emit("work-connector-paired", json!({"accountScope": revision.to_string(), "connectorId": id}));
}

pub(crate) fn account_deleted(account: &AppState, owner: &str, expected: u64) {
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    let marker = sign_in_marker(account, &origin).ok();
    let store = account.project_store.as_ref();
    account.startup_credits.with_login(|active| {
        if let Err(error) = pairing::forget(store, owner) {
            tracing::warn!("Could not remove the deleted account's project grant: {error}");
        }
        if active == Some(expected)
            && let Some(marker) = marker
        {
            // A project explicitly authorized offline may still use its login-scoped key.
            let _ = pairing::forget(store, &marker);
            let _ = pairing::forget_legacy(store, owner, &origin);
        }
    });
}

#[tauri::command]
pub(crate) async fn work_connector_disable(
    window: WebviewWindow,
    app: AppHandle,
    account: State<'_, AppState>,
    state: State<'_, WorkConnector>,
    account_scope: Option<String>,
    connector_id: Option<Uuid>,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, account_scope.as_deref())?;
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let mut c = state.controller.lock().await;
    let restored = c.load(&account, state.login_changes.subscribe()).await;
    if revision(&account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed. Open your agent in My agents again.".into());
    }
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    let store = account.project_store.as_ref();
    #[cfg(target_os = "macos")]
    if restored.is_err() && connector_id.is_none() && c.projects.is_empty() {
        let marker = sign_in_marker(&account, &origin)?;
        let key = pairing::cached_owner(store, &marker)?.unwrap_or_else(|| marker.clone());
        let cleaned = account
            .startup_credits
            .with_login(|active| {
                if active != Some(expected) {
                    return Err("Your sign-in changed. Reopen project settings.".into());
                }
                pairing::disconnect(store, &key, &origin, Some(&marker))
            })
            .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?;
        c.suspend().await;
        if !cleaned {
            relay::notice(
                &c.notice,
                Some("Disconnected locally. Some older project settings could not be removed."),
            );
        }
        paired_event(&app, expected, None);
        return Ok(c.status().on_host(window.app_handle()));
    }
    restored?;
    let Some(index) = c.project_index(connector_id)? else {
        return Ok(c.status().on_host(window.app_handle()));
    };
    let grant = c.projects[index].grant.clone();
    account.startup_credits.with_login(|active| -> Result<(), String> {
        if active != Some(expected) || c.owner.as_ref() != Some(&grant.owner_namespace) {
            return Err("Your sign-in changed. Open your agent in My agents again.".into());
        }
        pairing::retire_project(store, &grant.owner_namespace, grant.id, &origin)
            .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?;
        direct::cancel_project(&app, grant.id);
        Ok(())
    })?;
    c.projects.remove(index).stop().await;
    relay::notice(&c.notice, None);
    if !grant.local_only {
        let g = grant;
        let result = match account.api(&app, false).await {
            Ok(api)
                if revision(&account, None) == Ok(expected)
                    && relay::api_base(api.base_url()).is_ok_and(|url| url == g.api_base) =>
            {
                api.with_profile(None)
                    .delete(&format!("/work-connectors/{}", g.id))
                    .await
                    .map_or_else(|error| error.status() == Some(404), |_| true)
            }
            _ => false,
        };
        if !result {
            relay::notice(
                &c.notice,
                Some("Disconnected locally. Remove the offline laptop from the original CoRuby account."),
            );
        }
    }
    paired_event(&app, expected, None);
    Ok(ConnectorStatus::from_grant(None, &c.notice))
}
