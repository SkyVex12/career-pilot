mod acp;
mod agent;
mod context;
#[cfg(test)]
mod flow_test;
mod provider_error;
mod relay;
mod stream;
#[cfg(test)]
mod stream_test;
mod usage;

use crate::AppState;
use agent::{AgentSettings, Provider};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{Mutex, oneshot, watch};
use tokio::task::JoinHandle;
use uuid::Uuid;

const GRANT_KEY: &str = "work-project-connector-v1";

#[derive(Clone, Deserialize, Serialize)]
struct Grant {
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
    api_base: String,
    owner_namespace: String,
    device_token: String,
}

pub(crate) struct WorkConnector {
    controller: Mutex<Controller>,
    login_changes: watch::Sender<()>,
}

impl Default for WorkConnector {
    fn default() -> Self {
        Self { controller: Mutex::default(), login_changes: watch::channel(()).0 }
    }
}

#[derive(Default)]
struct Controller {
    loaded: bool,
    login_revision: u64,
    selected: Option<PathBuf>,
    grant: Option<Grant>,
    task: Option<JoinHandle<()>>,
    notice: relay::Notice,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectorStatus {
    enabled: bool,
    connector_id: Option<Uuid>,
    label: Option<String>,
    provider: Option<Provider>,
    agent_profile_id: Option<String>,
    agent_label: Option<String>,
    #[serde(flatten)]
    settings: AgentSettings,
    project_path: Option<PathBuf>,
    last_error: Option<String>,
}

async fn owner_namespace(account: &AppState) -> Result<String, String> {
    let origin = account.settings.lock().unwrap().active_urls().1.to_owned();
    let token = account.api_tokens()?.current().await.map_err(|err| err.to_string())?;
    Ok(copilot_client::data_cache::namespace(&origin, &token.access_token, None))
}

impl Controller {
    async fn load(&mut self, account: &AppState, login: watch::Receiver<()>) -> Result<(), String> {
        let revision = account.startup_credits.active_revision().ok_or("Your sign-in is changing.")?;
        if self.loaded && self.login_revision == revision {
            return Ok(());
        }
        if self.loaded {
            self.stop(account.secrets.as_ref()).await?;
        }
        self.login_revision = revision;
        if let Some(stored) = account
            .secrets
            .get(GRANT_KEY)
            .map_err(|_| "Couldn't read the saved pairing from the system credential store.")?
        {
            let grant: Grant = serde_json::from_str(&stored)
                .map_err(|_| "Couldn't restore this laptop's pairing. Disconnect and pair again.")?;
            relay::api_base(&grant.api_base)?;
            if grant.owner_namespace == owner_namespace(account).await?
                && Some(revision) == account.startup_credits.active_revision()
            {
                self.start(
                    grant,
                    relay::client(&account.client)?,
                    login,
                    profile_reader(account.handle.clone()),
                );
            } else {
                account
                    .secrets
                    .delete(GRANT_KEY)
                    .map_err(|_| "Couldn't clear the previous account's pairing.")?;
            }
        }
        self.loaded = true;
        Ok(())
    }

    fn start(
        &mut self,
        grant: Grant,
        http: reqwest::Client,
        mut login: watch::Receiver<()>,
        read_profile: impl Fn(&str, Provider, Option<&str>) -> Result<LocalProfile, String>
        + Send
        + Sync
        + 'static,
    ) {
        self.notice = Arc::default();
        let work = relay::work(http, grant.clone(), self.notice.clone(), read_profile);
        self.task = Some(tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = login.changed() => {}
                _ = work => {}
            }
        }));
        self.grant = Some(grant);
    }

    fn status(&self) -> ConnectorStatus {
        let g = self.grant.as_ref();
        ConnectorStatus {
            enabled: g.is_some(),
            connector_id: g.map(|g| g.id),
            label: g.map(|g| g.label.clone()),
            provider: g.map(|g| g.provider),
            agent_profile_id: g.and_then(|g| g.agent_profile_id.clone()),
            agent_label: g.and_then(|g| g.agent_label.clone()),
            settings: g.map(|g| g.settings.clone()).unwrap_or_default(),
            project_path: g.map(|g| g.project_path.clone()),
            last_error: self.notice.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    async fn stop(
        &mut self,
        secrets: &dyn copilot_client::auth::SecretStore,
    ) -> Result<Option<Grant>, String> {
        if let Some(worker) = self.task.take() {
            worker.abort();
            let _ = worker.await;
        }
        secrets.delete(GRANT_KEY).map_err(
            |_| "Couldn't erase the saved pairing. Unlock the system credential store and disconnect again.",
        )?;
        self.selected = None;
        self.loaded = true;
        relay::notice(&self.notice, None);
        Ok(self.grant.take())
    }
}

pub(crate) fn restore(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let state = app.state::<WorkConnector>();
            {
                let mut controller = state.controller.lock().await;
                match controller.load(&app.state::<AppState>(), state.login_changes.subscribe()).await {
                    Ok(()) => return,
                    Err(message) => relay::notice(&controller.notice, Some(&message)),
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        }
    });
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
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    Ok(c.status())
}

#[tauri::command]
pub(crate) async fn work_connector_choose_project(
    window: WebviewWindow,
    state: State<'_, WorkConnector>,
) -> Result<Option<String>, String> {
    local_window(&window)?;
    let (send, receive) = oneshot::channel();
    window.dialog().file().set_title("Choose the project CoRuby may read").pick_folder(move |chosen| {
        let _ = send.send(chosen);
    });
    let Some(chosen) = receive.await.map_err(|_| "Folder selection stopped.")? else { return Ok(None) };
    let path = chosen.into_path().map_err(|_| "Choose a local project folder.")?;
    let root = std::fs::canonicalize(&path).map_err(|_| "Couldn't open this project.")?;
    if !root.is_dir() || root.file_name().is_none() {
        return Err("Choose a project folder.".into());
    }
    let display = path.to_str().ok_or("The selected folder path must be UTF-8.")?.to_string();
    state.controller.lock().await.selected = Some(root);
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
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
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
    let root = std::fs::canonicalize(project_path).map_err(|_| "Choose an available project folder.")?;
    if c.selected.as_ref() != Some(&root) || !root.is_dir() {
        return Err("Choose this project in the folder picker before connecting.".into());
    }
    let project_label: String = root
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Choose a project folder.")?
        .chars()
        .take(120)
        .collect();
    let login = state.login_changes.subscribe();
    let revision = account.startup_credits.active_revision().ok_or("Your sign-in is changing.")?;
    let owner_namespace = owner_namespace(&account).await?;
    let api = account.api(&app, true).await?.with_profile(None);
    let api_base = relay::api_base(api.base_url())?;
    let http = relay::client(&account.client)?;
    let mut enrollment = json!({
        "label":label,"project_label":project_label,"agent":provider,
        "supports_model_settings":!custom,"supports_streaming":true,
        "model":settings.model,"effort":settings.effort
    });
    if custom {
        enrollment["agent_label"] = json!(agent_label);
    }
    let response = match api.call("POST", "/work-connectors", Some(&enrollment)).await {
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
    let grant = Grant {
        id: enrolled.id,
        label: label.into(),
        provider,
        launch_pin,
        agent_profile_id: Some(agent_profile_id.unwrap_or_else(|| provider.name().to_string())),
        agent_label: Some(agent_label),
        settings,
        project_path: root,
        api_base,
        owner_namespace,
        device_token: enrolled.device_token,
    };
    let stored = serde_json::to_string(&grant).map_err(|_| "Couldn't save the pairing.")?;
    if account.secrets.set(GRANT_KEY, &stored).is_err()
        || Some(revision) != account.startup_credits.active_revision()
    {
        let _ = account.secrets.delete(GRANT_KEY);
        let _ = api.delete(&format!("/work-connectors/{}", grant.id)).await;
        return Err(
            "Couldn't save this pairing. Check the signed-in account and system credential store.".into()
        );
    }
    c.selected = None;
    c.start(grant, http, login, profile_reader(app.clone()));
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
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    let mut c = state.controller.lock().await;
    c.load(&account, state.login_changes.subscribe()).await?;
    let revision = account.startup_credits.active_revision().ok_or("Your sign-in is changing.")?;
    let g = c.grant.as_mut().ok_or("Connect a project first.")?;
    let settings = AgentSettings { model, effort };
    settings.validate(g.provider)?;
    let api = account.api(&app, true).await?.with_profile(None);
    if relay::api_base(api.base_url())? != g.api_base || owner_namespace(&account).await? != g.owner_namespace
    {
        return Err("The signed-in account changed. Reopen the project settings.".into());
    }
    api.call("PATCH", &format!("/work-connectors/{}", g.id), Some(&json!(settings)))
        .await
        .map_err(|e| crate::api_error(&app, e))?;
    if Some(revision) != account.startup_credits.active_revision() {
        return Err("Your sign-in changed while the settings were being saved.".into());
    }
    let mut updated = g.clone();
    updated.settings = settings;
    let saved = serde_json::to_string(&updated).map_err(|_| "Couldn't save the pairing.")?;
    account.secrets.set(GRANT_KEY, &saved).map_err(
        |_| "Server preferences were saved. Unlock your credential store and retry to save them locally.",
    )?;
    if Some(revision) != account.startup_credits.active_revision() {
        let _ = account.secrets.delete(GRANT_KEY);
        return Err("Your sign-in changed while the settings were being saved.".into());
    }
    *g = updated;
    Ok(c.status())
}

/// Stop every poll and in-flight answer as soon as the app retires a login.
pub(crate) fn login_changing(account: &AppState) {
    account.handle.state::<WorkConnector>().login_changes.send_replace(());
    if let Err(error) = account.secrets.delete(GRANT_KEY) {
        tracing::warn!("Could not clear the previous login's work-laptop pairing: {error}");
    }
}

pub(crate) async fn disconnect(app: &AppHandle, account: &AppState) -> Result<ConnectorStatus, String> {
    let state = app.state::<WorkConnector>();
    let mut c = state.controller.lock().await;
    // A damaged saved record must still be removable.
    let _ = c.load(account, state.login_changes.subscribe()).await;
    if let Some(grant) = c.stop(account.secrets.as_ref()).await? {
        let removed = match account.api(app, false).await {
            Ok(api) if relay::api_base(api.base_url()).ok().as_ref() == Some(&grant.api_base) => {
                match api.with_profile(None).delete(&format!("/work-connectors/{}", grant.id)).await {
                    Ok(_) => true,
                    Err(error) => error.status() == Some(404),
                }
            }
            _ => false,
        };
        if !removed {
            relay::notice(
                &c.notice,
                Some("Disconnected locally. Remove the offline laptop from the original CoRuby account."),
            );
        }
    }
    Ok(c.status())
}

#[tauri::command]
pub(crate) async fn work_connector_disable(
    window: WebviewWindow,
    app: AppHandle,
    account: State<'_, AppState>,
) -> Result<ConnectorStatus, String> {
    local_window(&window)?;
    disconnect(&app, &account).await
}
