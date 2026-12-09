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
pub(crate) mod workspace_tools;

use crate::AppState;
use agent::{AgentSettings, Provider};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    auto_approve: bool,
}

#[derive(Clone, Deserialize, Serialize)]
struct Grant {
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
    api_base: String,
    owner_namespace: String,
    device_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pairing_ticket: Option<String>,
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
    grant: Option<Grant>,
    project_access: Option<watch::Sender<ProjectAccess>>,
    owner: Option<String>,
    task: Option<JoinHandle<()>>,
    notice: relay::Notice,
    retry: Arc<tokio::sync::Notify>,
    revoked: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectorStatus {
    enabled: bool,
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
        if self.task.is_some() {
            self.retry.notify_one();
        } else if self.grant.as_ref().is_none_or(|g| !g.local_only && g.device_token.is_empty()) {
            self.loaded = false;
        }
    }

    fn should_load(&self) -> Result<bool, String> {
        if let Some(message) = &self.parked {
            // A verification failure does not interrupt an already authorized offline project.
            return if self.grant.is_some() { Ok(false) } else { Err(message.clone()) };
        }
        Ok(!self.loaded)
    }

    fn verified_owner(&mut self, secrets: &dyn ProjectStorage, key: &str) -> Result<(), String> {
        let Some(marker) = &self.unverified_marker else { return Ok(()) };
        if pairing::cached_owner(secrets, marker)?.as_deref() != Some(key) {
            pairing::verified(secrets, marker, key)?;
        }
        // A different grant already bound to this account keeps the offline project login-scoped.
        let owner = pairing::cached_owner(secrets, marker)?.ok_or("Missing project owner.")?;
        if self.owner.as_ref() != Some(&owner) {
            if let Some(grant) = &mut self.grant {
                if grant.local_only && grant.owner_namespace == *marker {
                    grant.owner_namespace = owner.clone();
                }
            } else {
                self.loaded = false;
            }
            self.owner = Some(owner);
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
        let result = self.load_saved(account, login, current);
        if let Err(error) = &result {
            self.park(error.clone());
        }
        result
    }

    fn load_saved(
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
            if known.as_ref() == Some(&identity)
                && store.retired(&identity).map_err(pairing::storage_error)?
            {
                self.owner = Some(identity);
                self.loaded = true;
                return Ok(());
            }
            let needs_resolution = known.is_none();
            let key = known.unwrap_or_else(|| identity.clone());
            let unverified = key == identity;
            let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
            let mut grant = pairing::load(store, &key, &identity, &origin)?;
            if let Some(grant) = &mut grant
                && !grant.local_only
                && grant.pairing_ticket.is_none()
                && !origin.contains("{host}")
            {
                grant.api_base = relay::api_base(&origin)?;
            }
            account.startup_credits.with_login(|active| -> Result<(), String> {
                if active != Some(current) {
                    return Err("Your sign-in changed while restoring project sharing.".into());
                }
                if let Some(grant) = grant {
                    self.attach(grant, relay::client(&account.client)?, login, account.handle.clone());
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
        let (access, project_access) = watch::channel(grant.access.clone());
        self.project_access = Some(access);
        let owner = grant.owner_namespace.clone();
        let notify_app = app.clone();
        self.start(
            grant,
            login,
            move |mut grant, info, retry| async move {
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
                relay::work(http, grant, info, retry, profile_reader(app), project_access).await;
            },
            move || {
                let account = notify_app.state::<AppState>();
                let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
                let _ = pairing::forget_legacy(account.project_store.as_ref(), &owner, &origin);
                let _ = pairing::forget(account.project_store.as_ref(), &owner);
                direct::cancel(&notify_app);
            },
        );
    }

    fn start<F: Future<Output = ()> + Send + 'static>(
        &mut self,
        grant: Grant,
        mut login: watch::Receiver<()>,
        work: impl FnOnce(Grant, relay::Notice, Arc<tokio::sync::Notify>) -> F,
        on_revoked: impl FnOnce() + Send + 'static,
    ) {
        self.notice = Arc::default();
        self.revoked = Arc::default();
        self.grant = Some(grant.clone());
        if grant.local_only {
            return;
        }
        if grant.device_token.is_empty() && grant.pairing_ticket.is_none() {
            relay::notice(
                &self.notice,
                Some(
                    "Project access on this computer is ready. Remote sharing is paused because its saved credential is unavailable. Retry or reconnect to resume remote sharing.",
                ),
            );
            return;
        }
        let revoked = self.revoked.clone();
        let worker = work(grant, self.notice.clone(), self.retry.clone());
        self.task = Some(tokio::spawn(async move {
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

    fn status(&self) -> ConnectorStatus {
        let g = self.grant.as_ref();
        ConnectorStatus {
            enabled: g.is_some(),
            local_only: g.is_some_and(|g| g.local_only),
            connector_id: g.map(|g| g.id),
            label: g.map(|g| g.label.clone()),
            provider: g.map(|g| g.provider),
            agent_profile_id: g.and_then(|g| g.agent_profile_id.clone()),
            agent_label: g.and_then(|g| g.agent_label.clone()),
            settings: g.map(|g| g.settings.clone()).unwrap_or_default(),
            project_path: g.map(|g| g.project_path.clone()),
            github_repository: g.and_then(|g| g.access.github_repository.clone()),
            work_context: g.is_some_and(|g| g.access.work_context),
            auto_approve: g.is_some_and(|g| g.access.work_context && g.access.auto_approve),
            last_error: self.notice.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    async fn suspend(&mut self) {
        if let Some(worker) = self.task.take() {
            worker.abort();
            let _ = worker.await;
        }
        self.grant = None;
        self.project_access = None;
        self.owner = None;
        self.selected = None;
        self.loaded = false;
        self.parked = None;
        self.unverified_marker = None;
        self.needs_resolution = false;
        relay::notice(&self.notice, None);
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
        c.retry.notify_one();
        if !c.loaded && c.parked.is_none() {
            state.committed.send_replace(());
        }
    }
}

async fn validated_local(
    app: &AppHandle,
    account: &AppState,
    expected: u64,
) -> Result<(Grant, watch::Receiver<ProjectAccess>), String> {
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let state = app.state::<WorkConnector>();
    let mut c = state.controller.lock().await;
    c.load(account, state.login_changes.subscribe()).await?;
    if revision(account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed. Choose the project again.".into());
    }
    if c.revoked.load(std::sync::atomic::Ordering::Acquire) {
        return Err(
            "This project connection was revoked. Authorize the project again on this computer.".into()
        );
    }
    let grant = c.grant.clone().ok_or("Choose a local project in Agents first.")?;
    let access = c.project_access.as_ref().ok_or("The project connection changed.")?.subscribe();
    drop(c);
    let path = grant.project_path.clone();
    tokio::task::spawn_blocking(move || context::check_granted_folder(&path))
        .await
        .map_err(|_| "The project folder check stopped.")?
        .map_err(|error| error.report(&diagnostics))?;
    Ok((grant, access))
}

#[tauri::command]
pub(crate) async fn work_connector_local(
    window: WebviewWindow,
    app: AppHandle,
    account: State<'_, AppState>,
    account_scope: Option<String>,
) -> Result<Option<serde_json::Value>, String> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Unavailable in this window.".into());
    }
    let expected = revision(&account, account_scope.as_deref())?;
    let state = app.state::<WorkConnector>();
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    if revision(&account, None)? != expected {
        return Err("Your sign-in changed.".into());
    }
    if c.revoked.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(None);
    }
    Ok(c.grant.as_ref().map(|g| {
        json!({
            "id":g.id, "label":g.label, "agent":g.provider, "agent_label":g.agent_label,
            "project_label":g.project_path.file_name().and_then(|name| name.to_str()).unwrap_or("Project"),
            "model":g.settings.model, "effort":g.settings.effort, "supports_streaming":true,
            "supports_model_settings":!matches!(g.provider, Provider::Acp), "local":true, "online":true,
            "localOnly":g.local_only,
        })
    }))
}

type LocalProfile = (Option<crate::agent_hub::AgentLaunch>, String);

fn profile_reader(app: AppHandle) -> impl Fn(&str, Provider, Option<&str>) -> Result<LocalProfile, String> {
    move |id, provider, pin| {
        if !matches!(provider, Provider::Acp) {
            return Ok((None, crate::agent_hub::behavior(&app, id)?));
        }
        let (launch, _, behavior) = crate::agent_hub::binding(&app, Some(id), "acp")?;
        let mut launch = launch.ok_or("Choose a registered agent on the work laptop.")?;
        if pin != Some(acp::fingerprint(&mut launch)?.as_str()) {
            return Err("The registered agent's launch settings changed. Reconnect the project on the work laptop to use them.".into());
        }
        Ok((Some(launch), behavior))
    }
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
    let expected = revision(&account, account_scope.as_deref())?;
    let mut c = state.controller.lock().await;
    if retry == Some(true) && revision(&account, None)? == expected {
        account.retry_saved_login();
        account.project_store.retry_legacy();
        c.retry_restore();
        state.committed.send_replace(());
    }
    c.load(&account, state.login_changes.subscribe()).await?;
    if revision(&account, None)? != expected {
        return Err("Your sign-in changed.".into());
    }
    Ok(c.status())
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
    provider: String,
    agent_profile_id: Option<String>,
    label: String,
    model: Option<String>,
    effort: Option<String>,
    local_only: Option<bool>,
    work_context: Option<bool>,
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
    let provider = match provider.as_str() {
        "codex" => Provider::Codex,
        "claude" => Provider::Claude,
        "acp" => Provider::Acp,
        _ => return Err("Choose an available project agent.".into()),
    };
    let settings = AgentSettings { model, effort };
    settings.validate(provider)?;
    let (mut launch, agent_label, _) =
        crate::agent_hub::binding(&app, agent_profile_id.as_deref(), provider.name())?;
    let launch_pin = match provider {
        Provider::Acp => {
            Some(acp::fingerprint(launch.as_mut().ok_or("Select a registered agent on the work laptop.")?)?)
        }
        _ => {
            agent::executable(provider)?;
            None
        }
    };
    let custom = matches!(provider, Provider::Acp);
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    if c.grant.is_some() {
        return Err("Disconnect the current project before pairing another one.".into());
    }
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
        let mut result = api.call("POST", "/work-connectors", Some(&enrollment)).await;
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
        local_only,
        id: enrolled.id,
        label: label.into(),
        provider,
        launch_pin,
        agent_profile_id: Some(agent_profile_id.unwrap_or_else(|| provider.name().to_string())),
        agent_label: Some(agent_label),
        settings,
        project_path: root,
        access: ProjectAccess { work_context: work_context.unwrap_or(false), ..Default::default() },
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
    Ok(c.status())
}

#[tauri::command]
pub(crate) async fn work_connector_update_settings(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    model: Option<String>,
    effort: Option<String>,
    account_scope: Option<String>,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, account_scope.as_deref())?;
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    if revision(&account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed while opening the project settings.".into());
    }
    let g = c.grant.as_mut().ok_or("Connect a project first.")?;
    let settings = AgentSettings { model, effort };
    settings.validate(g.provider)?;
    if !g.local_only {
        let api = account.api(&app, true).await?.with_profile(None);
        if relay::api_base(api.base_url())? != g.api_base {
            return Err("The signed-in account changed. Reopen the project settings.".into());
        }
        api.call("PATCH", &format!("/work-connectors/{}", g.id), Some(&json!(settings)))
            .await
            .map_err(|e| crate::api_error(&app, e))?;
    }
    account.startup_credits.with_login(|active| -> Result<(), String> {
        if active != Some(expected) {
            return Err("Your sign-in changed while saving the project settings.".into());
        }
        let mut updated = g.clone();
        updated.settings = settings;
        pairing::save(account.project_store.as_ref(), &updated)
            .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?;
        *g = updated;
        Ok(())
    })?;
    Ok(c.status())
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AccessSource {
    Github,
    WorkContext,
    AutoApprove,
}

#[tauri::command]
pub(crate) async fn work_connector_set_access(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
    account: State<'_, AppState>,
    account_scope: String,
    connector_id: Uuid,
    source: AccessSource,
    enabled: bool,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, Some(&account_scope))?;
    let changed = "Project access changed. Reopen the settings for this project.";
    let root = {
        let mut controller = state.controller.lock().await;
        controller.load(&account, state.login_changes.subscribe()).await?;
        controller.grant.as_ref().filter(|g| g.id == connector_id).ok_or(changed)?.project_path.clone()
    };
    let repo = if source == AccessSource::Github && enabled {
        Some(repository::github_origin(&root).await?)
    } else {
        None
    };
    let mut c = state.controller.lock().await;
    account.startup_credits.with_login(|active| -> Result<(), String> {
        if active != Some(expected)
            || c.login_revision != expected
            || c.revoked.load(std::sync::atomic::Ordering::Acquire)
        {
            return Err(changed.into());
        }
        let current =
            c.grant.as_ref().filter(|g| g.id == connector_id && g.project_path == root).ok_or(changed)?;
        let mut updated = current.clone();
        match source {
            AccessSource::Github => updated.access.github_repository = repo,
            AccessSource::WorkContext => {
                updated.access.work_context = enabled;
                if !enabled {
                    updated.access.auto_approve = false;
                }
            }
            AccessSource::AutoApprove => {
                if enabled && !updated.access.work_context {
                    return Err("Enable work agent context for this project first.".into());
                }
                updated.access.auto_approve = enabled;
            }
        }
        if current.access == updated.access {
            return Ok(());
        }
        let access = c.project_access.as_ref().ok_or(changed)?;
        pairing::save(account.project_store.as_ref(), &updated)?;
        access.send_replace(updated.access.clone());
        c.grant = Some(updated);
        Ok(())
    })?;
    Ok(c.status())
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
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let expected = revision(&account, account_scope.as_deref())?;
    let diagnostics = crate::support_reports::recorder_for_revision(expected);
    let mut c = state.controller.lock().await;
    let restored = c.load(&account, state.login_changes.subscribe()).await;
    if revision(&account, None)? != expected || c.login_revision != expected {
        return Err("Your sign-in changed. Reopen project settings.".into());
    }
    let grant = c.grant.clone();
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    let store = account.project_store.as_ref();
    #[cfg(target_os = "macos")]
    let (key, marker) = {
        let marker = sign_in_marker(&account, &origin).ok();
        let key = match (&c.owner, &marker) {
            (None, Some(login)) => {
                // A damaged grant can only be cleared through this login's own alias or marker.
                Some(
                    pairing::cached_owner(store, login)
                        .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?
                        .unwrap_or_else(|| login.clone()),
                )
            }
            (current, _) => current.clone(),
        };
        (key, marker)
    };
    #[cfg(not(target_os = "macos"))]
    let key = c.owner.clone();
    let Some(key) = key else {
        restored?;
        return Ok(c.status());
    };
    let cleaned = account
        .startup_credits
        .with_login(|active| {
            if active != Some(expected) {
                return Err("Your sign-in changed. Reopen project settings.".into());
            }
            #[cfg(target_os = "macos")]
            {
                pairing::disconnect(store, &key, &origin, marker.as_deref())
            }
            #[cfg(not(target_os = "macos"))]
            {
                // Stores without persistent tombstones must clear the legacy fallback first.
                pairing::forget_legacy(store, &key, &origin)?;
                pairing::forget(store, &key)?;
                Ok::<bool, String>(true)
            }
        })
        .inspect_err(|error| pairing::note_storage_failure(&diagnostics, error))?;
    direct::cancel(&app);
    c.suspend().await;
    c.loaded = true;
    if !cleaned {
        relay::notice(
            &c.notice,
            Some("Disconnected locally. Some older project settings could not be removed."),
        );
    }
    if let Some(g) = grant
        && !g.local_only
    {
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
    Ok(c.status())
}
