//! The Tauri shell: windows, commands, the global hotkey, and settings. All audio, network and
//! storage work happens in copilot_client (apps/desktop/core); the web UI renders what it
//! emits and what the API returns.
//!
//! Every UI event goes to all windows as `copilot://event`, and is kept, compacted, for the
//! current session so a window opened or reloaded mid-call (the overlay) rebuilds the whole
//! conversation with `snapshot` (see `history`).

mod audio_preferences;
mod background;
mod calendar_meeting;
mod calendar_reminders;
mod call_window;
mod click_through;
mod compact_window;
mod event_delivery;
mod history;
mod hotkeys;
mod layout;
mod live_audio;
mod local_recording;
#[cfg(target_os = "macos")]
mod macos_window_menu;
#[cfg(windows)]
mod native_helpers;
mod native_screen;
mod program_name;
mod project_chat_history;
mod recording_audio;
mod recording_playback;
mod recording_webm;
mod release;
mod remote;
#[cfg(any(target_os = "macos", test))]
mod remote_macos;
mod screen_return_window;
mod session_feedback;
mod session_notifications;
#[cfg(windows)]
use session_notifications::notifications_blocked as session_notifications_blocked;
mod agent_hub;
mod agent_mcp;
mod settings;
mod shots;
mod shutdown;
mod startup_credits;
mod stealth;
mod support_reports;
mod voice;
mod window_drag;
mod window_visibility;
mod work_connector;
mod workspace_window;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use copilot_client::api::{ApiClient, ApiError};
use copilot_client::audio::capture::{self, DeviceInfo, DeviceSource};
use copilot_client::audio::check;
use copilot_client::audio::pipeline::Levels;
use copilot_client::audio::source::{AudioSource, Packet, SilentSource};
use copilot_client::audio::vad::{ChannelVad, Silero, VadParams};
use copilot_client::auth::{AuthError, BoxFuture};
use copilot_client::auth::{DevTokenProvider, OsSecretStore, SecretStore, TokenProvider};
use copilot_client::careerossignin::{CareerOsFailure, CareerOsOutcome, CareerOsTokenProvider};
use copilot_client::data_cache::{DataCache, namespace};
use copilot_client::emailauth::{ApiBase, CodeSent, EmailFailure, EmailTokenProvider};
use copilot_client::engine::{AudioParts, Engine, UiEvent};
use copilot_client::net::client::{self, Adopt, ClientConfig, ClientStats, ConnectionState, StartParams};
use copilot_client::net::close::StopReason;
use copilot_client::net::seat::{self, SeatHandle, SeatParams};
use copilot_client::oauth::{self, OAuthTokenProvider};
use copilot_client::protocol::{
    AnswerMode, AnswerStyle, Mode, ResponseLength, ScreenImage, ScreenImageMediaType,
};
use copilot_client::wake::{self, Progress};
use event_delivery::OrderedDelivery;
use history::History;
use hotkeys::Action;
use layout::MonitorLayout;
use release::UpdateState;
use release::journal::Journal;
use release::schedule::{Activity, AfterStart, Gate, Starting};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use settings::{Environment, Settings, insecure_url_warning};
use tauri::ipc::{InvokeBody, Request};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

const EVENT: &str = "copilot://event";
/// Settings changed outside the current view (startup, another window, or a global hotkey).
const SETTINGS_EVENT: &str = "copilot://settings";
/// The overlay's live comfort prefs (opacity, view, click-through), pushed to the overlay
/// window when a hotkey or a move between monitors changes them.
const OVERLAY_EVENT: &str = "copilot://overlay";
/// Coding mode: the tray's shots changed (a list of `shots::ShotView`), and what went wrong
/// with a hotkey's shot (a message), since a hotkey has no caller to return an error to.
const SHOTS_EVENT: &str = "copilot://coding-shots";
const SHOTS_ERROR_EVENT: &str = "copilot://coding-error";
/// A problem's shots were sent: `SentShots`, for the card of its question.
const SHOTS_SENT_EVENT: &str = "copilot://coding-sent";
/// The overlay asked to open the main window's Settings screen ("All settings…").
const OPEN_SETTINGS_EVENT: &str = "copilot://open-settings";
/// A call ended, or the idle overlay asked to return to the main Call screen.
const OPEN_CALL_EVENT: &str = "copilot://open-call";
/// The on-demand server (wake.rs): {"state": "starting" | "ready" | "failed", "detail"}.
const SERVER_EVENT: &str = "copilot://server";
/// A background call while the VM is stopped: it does not start the VM by itself.
const SERVER_ASLEEP: &str = "The server is asleep; it starts when you use the app.";
/// The Credential Manager entry older versions kept the recordings' key in.
const OLD_RECORDING_KEY: &str = "me-audio-key";

fn uses_wake(url: &str) -> bool {
    let stage_urls = release::config()
        .filter(|r| r.wake_url.as_ref().is_some_and(|wake| !wake.trim().is_empty()))
        .map(|r| (r.api_url.as_str(), r.gateway_url.as_str()));
    wake::uses_wake(url, stage_urls)
}

struct AppState {
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    secrets: Arc<dyn SecretStore>,
    project_store: Arc<dyn work_connector::ProjectStorage>,
    data_cache: DataCache,
    startup_credits: Arc<startup_credits::StartupCredits>,
    pending_revocations: PendingRevocations,
    /// The local stack's dev token. Never used in the cloud environment.
    dev_tokens: Arc<DevTokenProvider>,
    /// The deployed stage's browser sign-in (Google or Cognito), made from `settings.oauth`.
    oauth: Mutex<Option<Arc<OAuthTokenProvider>>>,
    /// The deployed stage's email sign-in (emailauth.rs), for the stage in `cloud_api_url`.
    email: Mutex<Option<Arc<EmailTokenProvider>>>,
    /// The deployed stage's Career-OS sign-in (careerossignin.rs), for the same stage.
    career_os: Mutex<Option<Arc<CareerOsTokenProvider>>>,
    /// For the email sign-in's calls to the API, which may have to wake the server first.
    handle: AppHandle,
    engine: Mutex<Option<Arc<Engine>>>,
    /// Serialize live audio edits with each other and installation of a new session's capture.
    audio_preferences: Mutex<()>,
    live_audio: Mutex<Option<Arc<live_audio::LiveAudio>>>,
    /// A guest seat on someone else's call (net/seat.rs); never at the same time as `engine`.
    seat: Mutex<Option<SeatHandle>>,
    history: Arc<Mutex<History>>,
    event_delivery: Arc<OrderedDelivery<Value>>,
    /// `desktop-<version>`: the gateway's client_version and the API's x-copilot-client.
    client: String,
    /// The app's clock for the update schedule (release::schedule), and what the user did.
    started: Instant,
    activity: Mutex<Activity>,
    /// A session starting, or an update installing: never both (release::schedule::Gate).
    gate: Gate,
    /// The overlay's live state: whether clicks pass through it, the shortcuts registered now
    /// (so the global-shortcut handler can tell which action fired), and a counter that lets a
    /// burst of move or resize events settle before the new frame is saved.
    overlay: OverlayState,
    /// The stage VM's address while it is known to run, including stages using fixed domains.
    server_host: Mutex<Option<String>>,
    /// One start at a time; other calls wait for it.
    server_start: tokio::sync::Mutex<()>,
    /// Coding mode's tray: the shots of one problem, waiting for Solve (shots.rs).
    shots: Mutex<Vec<shots::Shot>>,
    /// The shots of the last problems sent, by their question, for the overlay's cards.
    sent_shots: Mutex<std::collections::VecDeque<SentShots>>,
}

/// The shots one screenshot question was asked with (the overlay shows them on its card).
#[derive(Clone, Serialize)]
struct SentShots {
    question_id: Uuid,
    shots: Vec<shots::ShotView>,
}

/// Problems whose shots the overlay can still show (6 shots of up to 375 KB each).
const SENT_SHOTS_KEPT: usize = 10;

#[derive(Default)]
struct OverlayState {
    click_through: AtomicBool,
    geom_gen: AtomicU64,
    shortcuts: Mutex<Vec<(Shortcut, Action)>>,
}

/// The overlay's comfort prefs for the webview: how see-through it is, whether it is compact,
/// whether clicks pass through it, whether it stays on top, and the hotkeys to show on the
/// overlay's own settings menu.
#[derive(Clone, Serialize)]
struct OverlayPrefs {
    opacity: f64,
    compact: bool,
    click_through: bool,
    on_top: bool,
    hotkeys: OverlayHotkeys,
}

/// The overlay's hotkeys as chips on its settings menu (and the key its click-through indicator
/// names). Mirrors the bindings in settings (hotkeys.rs).
#[derive(Clone, Serialize)]
struct OverlayHotkeys {
    toggle_overlay: String,
    click_through: String,
    click_through_off: String,
    opacity_up: String,
    opacity_down: String,
    read_speed_down: String,
    read_speed_up: String,
    read_replay: String,
    read_stop_continue: String,
}

#[derive(Default)]
struct PendingRevocations(Mutex<Vec<BoxFuture<'static, ()>>>);

impl PendingRevocations {
    fn queue<F: Future<Output = ()> + Send + 'static>(
        &self,
        (token, result): (Option<String>, Result<(), AuthError>),
        revoke: impl FnOnce(String) -> F,
    ) -> Result<(), AuthError> {
        if let Some(token) = token {
            self.0.lock().unwrap().push(Box::pin(revoke(token)));
        }
        result
    }

    fn finish_change(&self, login: &startup_credits::StartupCredits, publish: impl FnOnce(u64)) {
        let (revision, jobs) = {
            let mut queued = self.0.lock().unwrap();
            let Some(revision) = login.finish_change() else { return };
            (revision, std::mem::take(&mut *queued))
        };
        publish(revision);
        for job in jobs {
            tauri::async_runtime::spawn(job);
        }
    }
}

struct LoginChange<'a>(&'a AppState);

impl Drop for LoginChange<'_> {
    fn drop(&mut self) {
        self.0.data_cache.clear();
        self.0.pending_revocations.finish_change(&self.0.startup_credits, |revision| {
            work_connector::login_committed(self.0);
            let _ = self.0.handle.emit(SETTINGS_EVENT, revision.to_string());
        });
    }
}

impl AppState {
    fn clock(&self) -> Duration {
        self.started.elapsed()
    }

    /// What the update schedule needs: whether a session is running or starting, and when
    /// the user last touched the app or ended a session.
    #[cfg_attr(not(feature = "release"), allow(dead_code))]
    fn activity(&self) -> Activity {
        let session = self.engine.lock().unwrap().is_some()
            || self.seat.lock().unwrap().is_some()
            || self.gate.starting();
        Activity { session, ..*self.activity.lock().unwrap() }
    }

    /// For the installer: true if no session runs or starts, and none can start from now on.
    #[cfg_attr(not(feature = "release"), allow(dead_code))]
    fn claim_for_install(&self) -> bool {
        if shutdown::pending(&self.handle) {
            return false;
        }
        // Keep both session slots locked until the gate is claimed. A start cannot publish
        // its handle between observing idle state and beginning the install.
        let engine = self.engine.lock().unwrap();
        let seat = self.seat.lock().unwrap();
        self.gate.claim_install(engine.is_some() || seat.is_some())
    }

    /// For start_session: refuse while an update installs, else mark a session as starting
    /// until the returned guard drops.
    fn begin_start(&self) -> Res<Starting<'_>> {
        if shutdown::pending(&self.handle) {
            return Err("Wait for this session to end before starting another.".into());
        }
        let running = self.engine.lock().unwrap().is_some();
        self.gate.begin_start(running).map_err(str::to_string)
    }

    fn active_session_id(&self) -> Option<Uuid> {
        self.engine().ok().and_then(|engine| engine.session_id())
    }

    fn engine(&self) -> Result<Arc<Engine>, String> {
        self.engine.lock().unwrap().clone().ok_or_else(|| "no session is running".into())
    }

    fn update_settings(&self, f: impl FnOnce(&mut Settings)) {
        let mut s = self.settings.lock().unwrap();
        f(&mut s);
        if let Err(e) = s.save(&self.settings_path) {
            tracing::warn!("could not save settings: {e}");
        }
    }

    /// The sign-in provider for the configured stage, if the app has signed in to one.
    fn oauth(&self) -> Option<Arc<OAuthTokenProvider>> {
        let cfg = self.settings.lock().unwrap().oauth.clone()?;
        let mut slot = self.oauth.lock().unwrap();
        if let Some(p) = slot.as_ref().filter(|p| *p.config() == cfg) {
            return Some(p.clone());
        }
        let p = Arc::new(OAuthTokenProvider::new(cfg, self.secrets.clone()));
        *slot = Some(p.clone());
        Some(p)
    }

    /// The email sign-in for the configured stage; None without a cloud API URL.
    fn email(&self) -> Option<Arc<EmailTokenProvider>> {
        let stage = self.settings.lock().unwrap().cloud_api_url.trim().to_string();
        if stage.is_empty() {
            return None;
        }
        let mut slot = self.email.lock().unwrap();
        if let Some(p) = slot.as_ref().filter(|p| p.stage() == stage) {
            return Some(p.clone());
        }
        let base = Arc::new(StageApi { app: self.handle.clone(), stage: stage.clone() });
        let p = Arc::new(EmailTokenProvider::new(stage, base, self.secrets.clone()));
        *slot = Some(p.clone());
        Some(p)
    }

    /// The email sign-in, if that is how the user is signed in to the stage.
    fn email_signed_in(&self) -> Option<Arc<EmailTokenProvider>> {
        self.email().filter(|p| p.signed_in_as().is_some())
    }

    /// The Career-OS sign-in for the configured stage; None without a cloud API URL.
    fn career_os(&self) -> Option<Arc<CareerOsTokenProvider>> {
        let stage = self.settings.lock().unwrap().cloud_api_url.trim().to_string();
        if stage.is_empty() {
            return None;
        }
        let mut slot = self.career_os.lock().unwrap();
        if let Some(p) = slot.as_ref().filter(|p| p.stage() == stage) {
            return Some(p.clone());
        }
        let base = Arc::new(StageApi { app: self.handle.clone(), stage: stage.clone() });
        let p = Arc::new(CareerOsTokenProvider::new(stage, base, self.secrets.clone()));
        *slot = Some(p.clone());
        Some(p)
    }

    /// The Career-OS sign-in, if that is how the user is signed in to the stage.
    fn career_os_signed_in(&self) -> Option<Arc<CareerOsTokenProvider>> {
        self.career_os().filter(|p| p.signed_in_as().is_some())
    }

    /// Only user-initiated recovery releases a parked noninteractive credential lookup.
    fn retry_saved_login(&self) {
        self.dev_tokens.retry_login_lookup();
        if let Some(p) = self.email.lock().unwrap().as_ref() {
            p.retry_login_lookup();
        }
        if let Some(p) = self.career_os.lock().unwrap().as_ref() {
            p.retry_login_lookup();
        }
        if let Some(p) = self.oauth.lock().unwrap().as_ref() {
            p.retry_login_lookup();
        }
    }

    /// Who is signed in to the stage, and how: at most one of email, Career-OS, or the browser.
    fn signed_in(&self) -> Option<(String, &'static str, Arc<dyn TokenProvider>)> {
        if let Some(p) = self.email()
            && let Some(who) = p.signed_in_as()
        {
            return Some((who, "email", p));
        }
        if let Some(p) = self.career_os()
            && let Some(who) = p.signed_in_as()
        {
            return Some((who, "career_os", p));
        }
        let p = self.oauth()?;
        Some((p.signed_in_as()?, "browser", p))
    }

    /// The access token of the sign-in already on this computer, for proving an account or for
    /// adding Career-OS to it. None when nobody is signed in.
    async fn proof_token(&self) -> Option<String> {
        let provider: Arc<dyn TokenProvider> = if let Some(p) = self.email_signed_in() {
            p
        } else if let Some(p) = self.career_os_signed_in() {
            p
        } else {
            self.oauth().filter(|p| p.signed_in_as().is_some())?
        };
        provider.current().await.ok().map(|t| t.access_token)
    }

    /// Retire the old scope before any credential changes. Drop publishes the committed state
    /// even when deleting a local credential or revoking a sign-in returns an error.
    fn begin_login_change(&self) -> LoginChange<'_> {
        let revision = self.startup_credits.begin_change(self.secrets.as_ref());
        self.publish_login_change(revision)
    }

    fn publish_login_change(&self, revision: u64) -> LoginChange<'_> {
        support_reports::bind(None, "", None);
        work_connector::login_changing(self);
        calendar_reminders::clear(&self.handle);
        #[cfg(windows)]
        session_feedback::clear(&self.handle);
        self.data_cache.clear();
        let _ = self.handle.emit(SETTINGS_EVENT, revision.to_string());
        LoginChange(self)
    }

    /// Forget local credentials before publishing the new account. Server revocations use
    /// the removed tokens independently, including when a store deletion reports an error.
    async fn clear_sign_ins(&self, keep: Option<&str>) -> Res<()> {
        let (email, hubruby, browser) = tokio::join!(
            async {
                if keep != Some("email")
                    && let Some(p) = self.email()
                {
                    let cleared = p.clear_sign_in().await;
                    self.pending_revocations
                        .queue(cleared, |token| async move { p.revoke_sign_in(token).await })
                } else {
                    Ok(())
                }
            },
            async {
                if keep != Some("career_os")
                    && let Some(p) = self.career_os()
                {
                    let cleared = p.clear_sign_in().await;
                    self.pending_revocations
                        .queue(cleared, |token| async move { p.revoke_sign_in(token).await })
                } else {
                    Ok(())
                }
            },
            async {
                if keep != Some("browser")
                    && let Some(p) = self.oauth()
                {
                    let cleared = p.clear_sign_in().await;
                    self.pending_revocations
                        .queue(cleared, |token| async move { p.revoke_sign_in(token).await })
                } else {
                    Ok(())
                }
            },
        );
        let errors: Vec<_> =
            [email, hubruby, browser].into_iter().filter_map(Result::err).map(|e| e.to_string()).collect();
        if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
    }

    /// The token source for the current environment: the dev token locally, the sign-in in the
    /// cloud (an emailed code or the browser, whichever the user signed in with).
    fn tokens(&self) -> Res<Arc<dyn TokenProvider>> {
        let env = self.settings.lock().unwrap().environment;
        match env {
            Environment::Local => Ok(self.dev_tokens.clone()),
            Environment::Cloud => {
                if let Some(p) = self.email_signed_in() {
                    return Ok(p);
                }
                if let Some(p) = self.career_os_signed_in() {
                    return Ok(p);
                }
                match self.oauth() {
                    Some(p) => Ok(p),
                    None => Err("Sign in under Settings first.".into()),
                }
            }
        }
    }

    fn api_tokens(&self) -> Res<Arc<dyn TokenProvider>> {
        self.scoped_api_tokens().map(|(_, tokens)| tokens)
    }

    fn scoped_api_tokens(&self) -> Res<(u64, Arc<dyn TokenProvider>)> {
        let revision = self.startup_credits.active_revision().ok_or("Your sign-in is changing.")?;
        Ok((revision, self.startup_credits.scoped(revision, self.tokens()?)))
    }

    /// Keep what `GET /v1/auth/config` said: the browser sign-in's settings (when the stage has
    /// one), and whether it signs in by email and by Career-OS too.
    fn keep_auth_config(&self, cfg: &oauth::AuthConfig) {
        let browser = cfg.oauth().ok();
        let email = cfg.email.is_some();
        let career_os = cfg.career_os.is_some();
        self.update_settings(|s| {
            if browser.is_some() {
                s.oauth = browser;
            }
            s.email_sign_in = Some(email);
            s.career_os_sign_in = Some(career_os);
            s.hubruby_accounts = Some(cfg.account_authority.is_some());
        });
    }

    /// The API client. `wake`: start the stage's VM if it is not known to run (a call the user
    /// made); otherwise a stopped VM fails the call with SERVER_ASLEEP (background polls).
    async fn api(&self, app: &AppHandle, wake: bool) -> Result<ApiClient, String> {
        let context = self.data_cache.context();
        let (url, profile) = {
            let s = self.settings.lock().unwrap();
            (s.active_urls().1.to_string(), s.profile.clone())
        };
        let tokens = self.api_tokens()?;
        let url = self.fill_url(app, &url, wake).await?;
        if self.data_cache.context() != context {
            return Err("Workspace changed while connecting; try again.".into());
        }
        Ok(ApiClient::new(&url, tokens)
            .map_err(|e| e.to_string())?
            .with_client(self.client.clone())
            .with_profile(profile))
    }

    /// Ensure an on-demand stage is awake; fill legacy `{host}` URLs and preserve fixed domains.
    async fn fill_url(&self, app: &AppHandle, url: &str, wake: bool) -> Res<String> {
        if !uses_wake(url) {
            return Ok(url.to_string());
        }
        Ok(wake::fill(url, &self.server_host(app, wake).await?))
    }

    /// The VM's address: the known one, or (with `wake`) a start through the wake function,
    /// waiting until the API answers. The UI hears each step as SERVER_EVENT.
    async fn server_host(&self, app: &AppHandle, wake: bool) -> Res<String> {
        if let Some(host) = self.server_host.lock().unwrap().clone() {
            return Ok(host);
        }
        if !wake {
            return Err(SERVER_ASLEEP.into());
        }
        let _one = self.server_start.lock().await;
        if let Some(host) = self.server_host.lock().unwrap().clone() {
            return Ok(host);
        }
        let wake_url = release::config()
            .and_then(|r| r.wake_url.clone())
            .ok_or("the server URL needs a host, but this build has no wake URL")?;
        let api_url = self.settings.lock().unwrap().cloud_api_url.trim().to_string();
        let _ = app.emit(SERVER_EVENT, serde_json::json!({ "state": "starting", "detail": null }));
        let progress = {
            let app = app.clone();
            move |p: Progress| {
                let detail = match p {
                    Progress::Vm(status) => format!("the server is {}", status.to_lowercase()),
                    Progress::Services => "the services are starting".to_string(),
                };
                let _ = app.emit(SERVER_EVENT, serde_json::json!({ "state": "starting", "detail": detail }));
            }
        };
        match wake::start(&wake_url, &api_url, progress).await {
            Ok(host) => {
                tracing::info!("server up at {host}");
                *self.server_host.lock().unwrap() = Some(host.clone());
                let _ = app.emit(SERVER_EVENT, serde_json::json!({ "state": "ready", "detail": null }));
                Ok(host)
            }
            Err(e) => {
                let _ = app.emit(SERVER_EVENT, serde_json::json!({ "state": "failed", "detail": e }));
                Err(e)
            }
        }
    }

    /// The VM did not answer: it may have stopped (idle), so the next call asks again.
    fn forget_server(&self) {
        *self.server_host.lock().unwrap() = None;
    }
}

/// The stage's API for the email sign-in: its address now, starting the server if it sleeps.
struct StageApi {
    app: AppHandle,
    stage: String,
}

impl ApiBase for StageApi {
    fn api_url(&self) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            // The token belongs to the issuing stage even if Settings has changed since
            // local sign-out. Never send a delayed revocation to a newly configured API.
            if !uses_wake(&self.stage) {
                return Ok(self.stage.clone());
            }
            let same_stage = || state.settings.lock().unwrap().cloud_api_url.trim() == self.stage;
            if !same_stage() {
                return Err("The configured sign-in server changed.".into());
            }
            let url = state.fill_url(&self.app, &self.stage, true).await?;
            if !same_stage() {
                return Err("The configured sign-in server changed.".into());
            }
            Ok(url)
        })
    }
}

/// An API error for the UI. A 426 (this app is too old for the server) also starts the
/// update at once.
fn api_error(app: &AppHandle, e: ApiError) -> String {
    if let ApiError::Outdated { min_version, .. } = &e {
        outdated(app, &format!("the API needs {min_version} or newer"));
    }
    if let ApiError::Network(_) = &e {
        app.state::<AppState>().forget_server();
    }
    e.to_string()
}

/// The server refused this version (close 4426 or HTTP 426).
fn outdated(app: &AppHandle, why: &str) {
    #[cfg(feature = "release")]
    release::updater::urgent(app, why);
    #[cfg(not(feature = "release"))]
    {
        let _ = app;
        tracing::warn!("{why}; this build does not update itself");
    }
}

type Res<T> = Result<T, String>;

/// WebView2's flags, the same for every window: windows that share a profile must open with the
/// very same flags, so tauri.conf.json gives the main window this exact string (a test checks).
/// wry's defaults (no mini menu, no SmartScreen, sound without a click), plus: a hidden,
/// minimized or covered window keeps its full speed. The window sharing the screen is often
/// out of sight during a call, and it carries out the controlling guest's input.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
--autoplay-policy=no-user-gesture-required --disable-renderer-backgrounding \
--disable-background-timer-throttling --disable-backgrounding-occluded-windows";

/// What the settings screen shows of a release build: the stage it is pinned to.
#[derive(Serialize)]
struct ReleaseView {
    stage: String,
    api_url: String,
}

/// The updater, for the settings screen.
#[derive(Serialize)]
struct UpdatesView {
    /// A release build: it updates itself.
    enabled: bool,
    /// The last check, Unix milliseconds.
    checked_at: Option<u64>,
}

#[derive(Serialize)]
struct SettingsView {
    settings: Settings,
    /// The app's version (the tag's, in a release build).
    version: String,
    /// A cloud build: no local environment or dev token, the stage's URLs fixed.
    release: Option<ReleaseView>,
    dev_token_set: bool,
    /// The cloud environment's signed-in user (their email), if any.
    signed_in_as: Option<String>,
    /// How they signed in: "email", "career_os", or "browser" (Google or Cognito).
    signed_in_with: Option<&'static str>,
    session_only_login: bool,
    account_scope: Option<String>,
    account_changing: bool,
    last_known_credits: Option<startup_credits::Balance>,
    /// Whether the stage offers sign-in by email; None until the app has asked it.
    email_sign_in: Option<bool>,
    /// Whether the current environment can make calls: the dev token set, or signed in.
    ready: bool,
    /// Plain HTTP or WS to another machine, for the active environment.
    warnings: Vec<String>,
    updates: UpdatesView,
    /// Hotkeys that do not parse, and sets of hotkeys bound to one key (hotkeys.rs), for the
    /// settings screen to warn about.
    hotkey_review: hotkeys::Review,
}

#[tauri::command]
async fn get_settings(app: AppHandle) -> Res<SettingsView> {
    // Both the first workspace frame and focus changes read settings. Keychain can
    // ask for approval while loading the stored login, so keep AppKit responsive.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.startup_credits.with_login(|scope| settings_view(&app, &state, scope))
    })
    .await
    .map_err(|error| error.to_string())
}

fn settings_view(app: &AppHandle, state: &AppState, scope: Option<u64>) -> SettingsView {
    let mut settings = state.settings.lock().unwrap().clone();
    if scope.is_none() {
        settings.profile = None;
        settings.last_session_id = None;
    }
    let dev_token_set = scope.is_some() && release::config().is_none() && state.dev_tokens.is_set();
    let (signed_in_as, signed_in_with, provider) = match scope.and_then(|_| state.signed_in()) {
        Some((who, how, provider)) => (Some(who), Some(how), Some(provider)),
        None => (None, None, None),
    };
    let email_sign_in = settings.email_sign_in;
    let ready = match settings.environment {
        Environment::Local => dev_token_set,
        Environment::Cloud => signed_in_as.is_some(),
    };
    let (gateway, api) = settings.active_urls();
    let session_only_login = match settings.environment {
        Environment::Cloud => provider.as_ref().is_some_and(|p| p.session_only()),
        Environment::Local => dev_token_set && state.dev_tokens.session_only(),
    };
    let login = match settings.environment {
        Environment::Cloud => provider.and_then(|p| p.stored_login_id()),
        Environment::Local if dev_token_set => state.dev_tokens.stored_login_id(),
        Environment::Local => None,
    };
    support_reports::bind(scope, api, login.as_deref());
    let last_known_credits =
        login.and_then(|id| state.startup_credits.load(state.secrets.as_ref(), api, &id));
    let warnings = [gateway, api].into_iter().filter_map(insecure_url_warning).collect();
    let hotkey_review = hotkeys::review(&settings);
    SettingsView {
        settings,
        version: app.package_info().version.to_string(),
        release: release::config()
            .map(|r| ReleaseView { stage: r.stage.clone(), api_url: r.api_url.clone() }),
        dev_token_set,
        signed_in_as,
        signed_in_with,
        session_only_login,
        account_scope: scope.map(|id| id.to_string()),
        account_changing: scope.is_none(),
        last_known_credits,
        email_sign_in,
        ready,
        warnings,
        updates: UpdatesView { enabled: cfg!(feature = "release"), checked_at: checked_at(app) },
        hotkey_review,
    }
}

fn checked_at(app: &AppHandle) -> Option<u64> {
    #[cfg(feature = "release")]
    return app.state::<release::updater::Updates>().checked_at();
    #[cfg(not(feature = "release"))]
    {
        let _ = app;
        None
    }
}

fn check_urls(gateway: &str, api: &str) -> Res<()> {
    if !(gateway.starts_with("ws://") || gateway.starts_with("wss://")) {
        return Err("the gateway URL needs ws:// or wss://".into());
    }
    if !(api.starts_with("http://") || api.starts_with("https://")) {
        return Err("the API URL needs http:// or https://".into());
    }
    Ok(())
}

#[tauri::command]
fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: Settings,
    dev_token: Option<String>,
) -> Res<()> {
    if let Some(release) = release::config() {
        if dev_token.is_some() {
            return Err("this build signs in with Google only; it has no dev token".into());
        }
        settings.pin_to_release(release);
    }
    let (gateway, api) = settings.active_urls();
    check_urls(gateway, api)?;
    settings.display_name = stealth::normalize_display_name(&settings.display_name)?;
    let token_changed = dev_token.is_some();
    let kept = state.settings.lock().unwrap().clone();
    let context_changed = token_changed
        || settings.environment != kept.environment
        || settings.active_urls().1 != kept.active_urls().1;
    let _change = context_changed.then(|| state.begin_login_change());
    if let Some(token) = dev_token {
        state.dev_tokens.save(&token).map_err(|e| e.to_string())?;
    }
    if context_changed {
        state.forget_server();
    }
    // The sign-in settings belong to the stage they came from: a new cloud API URL needs a new
    // sign-in.
    let same_stage = settings.cloud_api_url.trim() == kept.cloud_api_url.trim();
    let oauth = if same_stage { kept.oauth } else { None };
    let email_sign_in = if same_stage { kept.email_sign_in } else { None };
    let career_os_sign_in = if same_stage { kept.career_os_sign_in } else { None };
    let hubruby_accounts = if same_stage { kept.hubruby_accounts } else { None };
    // What the app keeps for itself, whatever the screen sent (the per-monitor overlay layouts
    // and the monitor it was last on are the app's, not the screen's).
    state.update_settings(|s| {
        *s = Settings {
            last_session_id: kept.last_session_id,
            profile: kept.profile,
            oauth,
            email_sign_in,
            career_os_sign_in,
            hubruby_accounts,
            last_version: kept.last_version,
            pending_update: kept.pending_update,
            layouts: kept.layouts,
            overlay_monitor: kept.overlay_monitor,
            overlay_on_top: s.overlay_on_top,
            window_opacity: s.window_opacity,
            coding_mode: kept.coding_mode,
            coding_language: kept.coding_language,
            // Audio is edited one preference at a time. Other windows may send older copies.
            mic_device: s.mic_device.clone(),
            output_device: s.output_device.clone(),
            echo_cancellation: s.echo_cancellation,
            ..settings.clone()
        }
    });
    // A waiting update shows the new mode at once.
    #[cfg(feature = "release")]
    release::updater::refresh_ready(&app);
    // The hotkeys may have been rebound: register the new set.
    register_hotkeys(&app);
    // Reconcile OFF too, including a hidden overlay or an earlier failed native transition.
    // apply() reads the current saved settings, so concurrent saves cannot restore stale ON.
    stealth::apply(&app, settings.stealth, &settings.display_name);
    // A failed file write still stores the name. The next save tries the file again.
    if settings.display_name != kept.display_name || program_name::differs(&settings.display_name) {
        program_name::install(&settings.display_name)?;
    }
    if !context_changed {
        let _ = app.emit(SETTINGS_EVENT, ());
    }
    Ok(())
}

/// The audio test (Settings and the Session tab, before a call; audio::check): the speaking
/// phase, then the tone on the output. The microphone is judged only while the user speaks, so
/// a mic that hears the speakers does not pass on the tone.
const AUDIO_CHECK_SPEAK: Duration = Duration::from_millis(3_000);
const AUDIO_CHECK_AFTER_TONE: Duration = Duration::from_millis(300);
const AUDIO_CHECK_EVENT: &str = "copilot://audio-check";

#[derive(Clone, Serialize)]
struct AudioCheckMeter {
    phase: &'static str,
    #[serde(flatten)]
    meter: check::Meter,
}

/// Opens the chosen microphone and output (loopback) for about five seconds: three for the
/// user to speak, then a short tone on the output. Refused while a session runs or starts, and
/// no session starts meanwhile, since both would open the same devices.
#[tauri::command]
async fn audio_check(
    app: AppHandle,
    state: State<'_, AppState>,
    mic_device: Option<String>,
    output_device: Option<String>,
    part: Option<String>,
) -> Res<check::AudioCheck> {
    let _starting = state.begin_start()?;
    // Settings tests each device on its own row: "mic" only listens, "call" only plays the
    // tone; without a part, both in turn.
    let (speak, play) = match part.as_deref() {
        Some("mic") => (AUDIO_CHECK_SPEAK, false),
        Some("call") => (Duration::ZERO, true),
        _ => (AUDIO_CHECK_SPEAK, true),
    };
    tauri::async_runtime::spawn_blocking(move || {
        run_audio_check(&app, mic_device, output_device, speak, play)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn run_audio_check(
    app: &AppHandle,
    mic: Option<String>,
    output: Option<String>,
    speak: Duration,
    play: bool,
) -> Res<check::AudioCheck> {
    let (tx, rx) = std::sync::mpsc::sync_channel(512);
    #[cfg(target_os = "macos")]
    let mut source = DeviceSource::for_check(mic, output.clone(), !speak.is_zero(), play);
    #[cfg(not(target_os = "macos"))]
    let mut source = DeviceSource::new(mic, output.clone());
    let diagnostics = support_reports::recorder();
    source.start(tx).map_err(|error| {
        use copilot_client::audio::source::CaptureError;
        use support_reports::{Audio, Code};
        let kind = match &error {
            CaptureError::NoDevice(_) => Audio::DeviceUnavailable,
            CaptureError::Device(message) if message.contains("macos_audio_permission:microphone") => {
                Audio::MicrophoneDenied
            }
            _ => Audio::CheckFailed,
        };
        diagnostics.code(Code::Audio(kind));
        error.to_string()
    })?;
    let mut result = check::Check::new();
    let started = Instant::now();
    let tone_ms = if play {
        Duration::from_millis(u64::from(check::TONE_MS)) + AUDIO_CHECK_AFTER_TONE
    } else {
        Duration::ZERO
    };
    let mut tone: Option<std::thread::JoinHandle<bool>> = None;
    let mut emitted = Instant::now();
    while started.elapsed() < speak + tone_ms {
        let speaking = started.elapsed() < speak;
        if play && !speaking && tone.is_none() {
            let out = output.clone();
            tone = Some(std::thread::spawn(move || capture::play_tone(out.as_deref()).is_ok()));
        }
        if let Ok(packet) = rx.recv_timeout(Duration::from_millis(20))
            && (speaking || matches!(packet, Packet::Them(_)))
        {
            result.push(&packet);
        }
        if emitted.elapsed() >= Duration::from_millis(100) {
            emitted = Instant::now();
            let phase = if speaking { "speak" } else { "tone" };
            let _ = app.emit(AUDIO_CHECK_EVENT, AudioCheckMeter { phase, meter: result.meter() });
        }
    }
    source.stop();
    let played = tone.is_some_and(|t| t.join().unwrap_or(false));
    Ok(result.result(played))
}

#[derive(Serialize)]
struct Devices {
    inputs: Vec<DeviceInfo>,
    outputs: Vec<DeviceInfo>,
}

#[tauri::command]
async fn list_devices() -> Devices {
    tauri::async_runtime::spawn_blocking(|| Devices {
        inputs: capture::input_devices(),
        outputs: capture::output_devices(),
    })
    .await
    .unwrap_or(Devices { inputs: vec![], outputs: vec![] })
}

#[derive(Serialize)]
struct AudioPermissions {
    microphone: &'static str,
    system_audio: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_read_only: Option<bool>,
}

#[tauri::command]
async fn get_audio_permissions() -> Option<AudioPermissions> {
    #[cfg(target_os = "macos")]
    {
        let (microphone, system_audio) = capture::audio_permissions();
        let (app_path, app_read_only) = capture::app_location();
        Some(AudioPermissions { microphone, system_audio, app_path, app_read_only })
    }
    #[cfg(not(target_os = "macos"))]
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum AudioPrivacyPane {
    Microphone,
    SystemAudio,
}

#[tauri::command]
fn open_audio_privacy_settings(app: AppHandle, kind: AudioPrivacyPane) -> Res<()> {
    if !cfg!(target_os = "macos") {
        return Err("Audio privacy settings are available on macOS.".into());
    }
    let url = match kind {
        AudioPrivacyPane::Microphone => {
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone"
        }
        AudioPrivacyPane::SystemAudio => {
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture"
        }
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("Could not open System Settings: {e}"))
}

#[tauri::command]
fn open_xruby_account(app: AppHandle, support: bool) -> Res<()> {
    // The browser establishes its own website session. Never pass a profile ID or desktop credential.
    let url = if support {
        "https://xruby.tech/account/support/?product=CoRuby"
    } else {
        "https://xruby.tech/account/"
    };
    app.opener().open_url(url, None::<&str>).map_err(|error| error.to_string())
}

#[tauri::command]
fn open_xruby_website(app: AppHandle) -> Res<()> {
    app.opener().open_url("https://xruby.tech/", None::<&str>).map_err(|error| error.to_string())
}

/// One Copilot API call for the UI's screens (documents, jobs, interviews, sessions, usage).
#[tauri::command]
fn open_calendar_authorization(app: AppHandle, url: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    if !(url.starts_with("https://accounts.google.com/")
        || url.starts_with("https://login.microsoftonline.com/"))
    {
        return Err("Only configured calendar authorization providers may be opened".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|error| error.to_string())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequestScope {
    account_scope: String,
    profile: Option<String>,
}

fn check_request_scope(
    current_revision: Option<u64>,
    requested_revision: u64,
    current_profile: Option<&str>,
    requested_profile: Option<Option<&str>>,
) -> Res<()> {
    if current_revision != Some(requested_revision) {
        return Err("Your sign-in changed. Reopen this page.".into());
    }
    if requested_profile.is_some_and(|profile| profile != current_profile) {
        return Err("Your selected profile changed. Reopen this page.".into());
    }
    Ok(())
}

/// Support conversations have their own refresh cycle and do not change workspace data.
fn is_workspace_mutation(method: &str, path: &str) -> bool {
    let route = path.split('?').next().unwrap_or(path);
    !method.eq_ignore_ascii_case("GET")
        && !(method.eq_ignore_ascii_case("POST")
            && matches!(
                route,
                "/support/ask" | "/support/messages" | "/support/conversations" | "/support/typing"
            ))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn api_call(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<Value>,
    refresh: Option<bool>,
    wake: Option<bool>,
    account_scope: Option<String>,
    workspace_scope: Option<WorkspaceRequestScope>,
    support_progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> Res<Value> {
    // The Session screen polls the live calls every ten seconds, and the invites to someone
    // else's call (guest seats); that alone does not keep or start the VM (copilotctl idle
    // ignores both too).
    let diagnostics = support_reports::recorder();
    let failure = |error: ApiError| {
        if matches!(&error, ApiError::Network(_)) {
            diagnostics.code(support_reports::Code::Network(support_reports::Network::RequestFailed));
        }
        api_error(&app, error)
    };
    let is_read = method.eq_ignore_ascii_case("GET");
    if support_progress.is_some()
        && (workspace_scope.is_none() || path != "/support/messages" || method != "POST" || body.is_none())
    {
        return Err("Chat progress requires an authenticated support message.".into());
    }
    let mutates = is_workspace_mutation(&method, &path);
    let wake = wake.unwrap_or(!(is_read && (path == "/sessions/live" || path == "/seats")));
    // Screen grants always use the current call and bypass cached responses.
    if copilot_client::screen_return::is_grant_request(&path) {
        if account_scope.is_some() || workspace_scope.is_some() {
            return Err("Screen sharing belongs to the active call.".into());
        }
        if path.starts_with("/sessions/") {
            if path.ends_with("/token") {
                screen_return_window::protect(&window).await?;
            }
            let requested = path.split('/').nth(2).and_then(|id| Uuid::parse_str(id).ok());
            if requested != state.active_session_id() {
                return Err("The host call is no longer active on this desktop.".into());
            }
        }
        return state.api(&app, wake).await?.call(&method, &path, body.as_ref()).await.map_err(failure);
    }
    if account_scope.is_some() && workspace_scope.is_some() {
        return Err("Choose either an account scope or a workspace scope.".into());
    }
    if let Some(scope) =
        account_scope.as_deref().or_else(|| workspace_scope.as_ref().map(|s| s.account_scope.as_str()))
    {
        // Account-wide reads address Me. A calendar editor pins the exact profile as well,
        // including an explicit Me, through VM wake, token refresh and the response.
        let revision = scope.parse::<u64>().map_err(|_| "Invalid account scope.")?;
        let profile = workspace_scope.as_ref().map(|s| s.profile.as_deref());
        let check = || {
            state.startup_credits.with_login(|current| {
                let settings = state.settings.lock().unwrap();
                check_request_scope(current, revision, settings.profile.as_deref(), profile)
            })
        };
        check()?;
        let client = state.api(&app, wake).await?.with_profile(profile.flatten().map(str::to_owned));
        check()?;
        let profile_write = workspace_scope.is_some() && mutates;
        if profile_write {
            state.data_cache.invalidate(&path);
        }
        let result = if let (Some(progress), Some(turn)) = (support_progress, body.as_ref()) {
            let progress = progress.channel_on::<_, Value>(window.as_ref().clone());
            client
                .support_message(turn, |event| {
                    check().map_err(ApiError::Invalid)?;
                    progress.send(event).map_err(|_| ApiError::Invalid("Chat closed.".into()))
                })
                .await
        } else {
            client.call(&method, &path, body.as_ref()).await
        };
        if profile_write {
            state.data_cache.invalidate(&path);
        }
        check()?;
        if is_read
            && path == "/me"
            && profile.flatten().is_none()
            && let Ok(me) = &result
        {
            work_connector::observed_account(&state, revision, me).await;
        }
        if profile_write {
            let _ = app.emit("copilot://data-changed", &path);
        }
        return result.map_err(failure);
    }
    if !is_read {
        if mutates {
            state.data_cache.invalidate(&path);
        }
        let result = state.api(&app, wake).await?.call(&method, &path, body.as_ref()).await;
        if mutates {
            state.data_cache.invalidate(&path);
            let _ = app.emit("copilot://data-changed", &path);
        }
        return result.map_err(failure);
    }
    let context = state.data_cache.context();
    let (origin, profile) = {
        let settings = state.settings.lock().unwrap();
        (settings.active_urls().1.to_string(), settings.profile.clone())
    };
    // Refreshing an expired email token can itself use the wake function. Background
    // intent must be enforced before asking the token provider, not only before HTTP.
    if !wake && uses_wake(&origin) && state.server_host.lock().unwrap().is_none() {
        return Err(SERVER_ASLEEP.into());
    }
    let tokens = state.api_tokens()?;
    // This checks local credential expiry even for a memory hit; a cache never becomes
    // an alternate sign-in mechanism. Cloud wake happens only inside the miss closure.
    let balance_revision =
        (path == "/usage/totals").then(|| state.startup_credits.active_revision()).flatten();
    let token = tokens.current().await.map_err(|e| e.to_string())?;
    if state.data_cache.context() != context {
        return Err("Workspace changed while loading.".into());
    }
    let ns = namespace(&origin, &token.access_token, profile.as_deref());
    let native = &*state;
    let handle = &app;
    let result = native
        .data_cache
        .read(&ns, &path, refresh.unwrap_or(false), context, |path, tag| {
            let tokens = tokens.clone();
            let origin = origin.clone();
            let profile = profile.clone();
            async move {
                let url = native.fill_url(handle, &origin, wake).await.map_err(ApiError::Invalid)?;
                if native.data_cache.context() != context {
                    return Err(ApiError::Invalid("Workspace changed while loading.".into()));
                }
                ApiClient::new(&url, tokens)?
                    .with_client(native.client.clone())
                    .with_profile(profile)
                    .get_conditional(&path, tag.as_deref())
                    .await
            }
        })
        .await;
    if let Some(revision) = balance_revision
        && let Some(login) = tokens.stored_login_id()
    {
        // A 401 retry may rotate the refresh credential. Bind the receipt to the current
        // credential only while the provider still represents the original account.
        let same_account = result.is_err()
            || tokens
                .current()
                .await
                .is_ok_and(|active| namespace(&origin, &active.access_token, profile.as_deref()) == ns);
        if same_account {
            native.startup_credits.record(revision, native.secrets.as_ref(), &origin, &login, &result);
        }
    }
    result.map_err(failure)
}

/// A resume, job description or interview document from the UI. The raw body contains the file
/// bytes. The `x-kind` and `x-file-name` headers carry its URI-encoded kind and name.
#[tauri::command]
async fn upload_document(app: AppHandle, state: State<'_, AppState>, request: Request<'_>) -> Res<Value> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the file's bytes".into());
    };
    let header = |name: &str| -> Res<String> {
        let raw =
            request.headers().get(name).and_then(|v| v.to_str().ok()).ok_or(format!("missing {name}"))?;
        Ok(percent_decode(raw))
    };
    let kind = header("x-kind")?;
    if !matches!(kind.as_str(), "resume" | "job_description" | "interview_document") {
        return Err(format!("cannot upload a {kind}"));
    }
    let file_name = header("x-file-name")?;
    // Optional: what the upload is for, as URI-encoded JSON (application_id, resume_version_id,
    // label); the core refuses anything else.
    let target = match request.headers().get("x-target").and_then(|v| v.to_str().ok()) {
        Some(raw) => serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&percent_decode(raw))
            .map_err(|e| format!("x-target: {e}"))?,
        None => serde_json::Map::new(),
    };
    state.data_cache.invalidate("/documents");
    let result =
        state.api(&app, true).await?.upload_document_for(&kind, &file_name, bytes.clone(), &target).await;
    state.data_cache.invalidate("/documents");
    let _ = app.emit("copilot://data-changed", "/documents");
    result.map_err(|e| api_error(&app, e))
}

/// A company document or work log attachment from the UI: the file's bytes as the raw body,
/// the API path to post it to in `x-api-path` and its name in `x-file-name` (URI-encoded).
#[tauri::command]
async fn upload_company_file(app: AppHandle, state: State<'_, AppState>, request: Request<'_>) -> Res<Value> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the file's bytes".into());
    };
    let header = |name: &str| -> Res<String> {
        let raw =
            request.headers().get(name).and_then(|v| v.to_str().ok()).ok_or(format!("missing {name}"))?;
        Ok(percent_decode(raw))
    };
    let path = header("x-api-path")?;
    if !path.starts_with("/employers/") {
        return Err(format!("cannot upload to {path}"));
    }
    let file_name = header("x-file-name")?;
    state.data_cache.invalidate(&path);
    let result = state.api(&app, true).await?.upload_raw(&path, &file_name, bytes.clone()).await;
    state.data_cache.invalidate(&path);
    let _ = app.emit("copilot://data-changed", &path);
    result.map_err(|e| api_error(&app, e))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(b) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Start the stage's VM now if it is stopped (the "Try again" on the server note); Ok at once
/// when it is known to run or the stage has no on-demand VM.
#[tauri::command]
async fn wake_server(app: AppHandle, state: State<'_, AppState>) -> Res<()> {
    let api_url = state.settings.lock().unwrap().active_urls().1.to_string();
    state.fill_url(&app, &api_url, true).await.map(|_| ())
}

#[derive(Serialize)]
struct SignInOptions {
    hubruby_accounts: bool,
    email_sign_in: bool,
    career_os_sign_in: bool,
}

#[tauri::command]
async fn discover_sign_in(app: AppHandle, state: State<'_, AppState>) -> Res<SignInOptions> {
    let configured = state.settings.lock().unwrap().cloud_api_url.clone();
    let api_url = state.fill_url(&app, configured.trim(), true).await?;
    let cfg = oauth::fetch_auth_config(&api_url).await.map_err(|e| e.to_string())?;
    if state.settings.lock().unwrap().cloud_api_url != configured {
        return Err("The workspace changed. Start sign-in again.".into());
    }
    state.keep_auth_config(&cfg);
    let _ = app.emit(SETTINGS_EVENT, ());
    Ok(SignInOptions {
        hubruby_accounts: cfg.account_authority.is_some(),
        email_sign_in: cfg.email.is_some(),
        career_os_sign_in: cfg.career_os.is_some(),
    })
}

/// Open the configured native browser provider, including existing account recovery.
#[tauri::command]
async fn sign_in(app: AppHandle, state: State<'_, AppState>) -> Res<String> {
    let api_url = state.settings.lock().unwrap().cloud_api_url.trim().to_string();
    if api_url.is_empty() {
        return Err("Set the cloud API URL and save first.".into());
    }
    let api_url = state.fill_url(&app, &api_url, true).await?;
    let fetched = oauth::fetch_auth_config(&api_url).await.map_err(|e| e.to_string())?;
    state.keep_auth_config(&fetched);
    let cfg = fetched.oauth().map_err(|e| e.to_string())?;
    state.update_settings(|s| s.oauth = Some(cfg));
    let provider = state.oauth().ok_or("no sign-in settings")?;
    let opener = app.clone();
    let mut _change = None;
    let email = provider
        .sign_in_with(
            move |url| {
                opener
                    .opener()
                    .open_url(url, None::<&str>)
                    .map_err(|e| format!("could not open the browser: {e}"))
            },
            || _change = Some(state.begin_login_change()),
        )
        .await
        .map_err(|e| e.to_string())?;
    // One sign-in at a time: an email or Career-OS sign-in to this stage ends here.
    state.clear_sign_ins(Some("browser")).await?;
    Ok(email)
}

/// Email sign-in, step one: mail a code to the address. Starts the stage's server first if it
/// sleeps, as the browser sign-in does.
#[tauri::command]
async fn email_sign_in_start(
    app: AppHandle,
    state: State<'_, AppState>,
    email: String,
) -> Result<CodeSent, EmailFailure> {
    let provider = state
        .email()
        .ok_or_else(|| EmailFailure::new("unavailable", "Set the cloud API URL and save first."))?;
    // Learn whether the stage offers it (and keep its sign-in settings current) before asking.
    let api_url = state.settings.lock().unwrap().cloud_api_url.trim().to_string();
    let api_url = state.fill_url(&app, &api_url, true).await.map_err(|e| EmailFailure::new("network", e))?;
    match oauth::fetch_auth_config(&api_url).await {
        Ok(cfg) => {
            state.keep_auth_config(&cfg);
            if cfg.email.is_none() {
                return Err(EmailFailure::new("not_offered", "This server does not offer email sign-in."));
            }
        }
        Err(e) => return Err(EmailFailure::network(e)),
    }
    provider.start(&email).await
}

/// Email sign-in, step two: the code for the tokens. Returns the address signed in.
#[tauri::command]
async fn email_sign_in_verify(
    state: State<'_, AppState>,
    email: String,
    code: String,
) -> Result<String, EmailFailure> {
    let provider = state
        .email()
        .ok_or_else(|| EmailFailure::new("unavailable", "Set the cloud API URL and save first."))?;
    let before = state.signed_in().map(|(who, _, _)| who);
    let mut _change = None;
    let who = provider.verify_with(&email, &code, || _change = Some(state.begin_login_change())).await?;
    // One sign-in at a time: a browser or Career-OS sign-in to this stage ends here.
    state.clear_sign_ins(Some("email")).await.map_err(|e| EmailFailure::new("unavailable", e))?;
    if before.as_deref() != Some(who.as_str()) {
        state.update_settings(|s| s.profile = None);
    }
    Ok(who)
}

/// Career-OS sign-in: the browser page on Career-OS, then the code to the API. Returns a
/// sign-in, or a choice (several linked accounts, or an email that matches one).
#[tauri::command]
async fn career_os_sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
    link_account: Option<bool>,
) -> Result<CareerOsOutcome, CareerOsFailure> {
    let provider = state
        .career_os()
        .ok_or_else(|| CareerOsFailure::new("unavailable", "Set the cloud API URL and save first."))?;
    let api_url = state.settings.lock().unwrap().cloud_api_url.trim().to_string();
    let api_url =
        state.fill_url(&app, &api_url, true).await.map_err(|e| CareerOsFailure::new("network", e))?;
    let cfg = match oauth::fetch_auth_config(&api_url).await {
        Ok(cfg) => cfg,
        Err(e) => return Err(CareerOsFailure::new("network", e.to_string())),
    };
    state.keep_auth_config(&cfg);
    let Some(option) = cfg.career_os else {
        return Err(CareerOsFailure::new("not_offered", "This server does not offer HubRuby sign-in."));
    };
    // Only Settings' explicit "Add HubRuby sign-in" may attach the current account.
    // Capture its proof before opening the browser so a session change during the
    // browser flow cannot silently choose a different account to link.
    let bearer = if link_account.unwrap_or(false) {
        Some(state.proof_token().await.ok_or_else(|| {
            CareerOsFailure::new("proof_required", "Sign in to the account before adding HubRuby.")
        })?)
    } else {
        None
    };
    let opener = app.clone();
    let pending = copilot_client::careerossignin::browser_code(&option, move |url| {
        opener.opener().open_url(url, None::<&str>).map_err(|e| format!("could not open the browser: {e}"))
    })
    .await?;
    let before = state.signed_in().map(|(who, _, _)| who);
    let mut _change = None;
    let outcome = provider
        .exchange_with(&pending, bearer.as_deref(), || _change = Some(state.begin_login_change()))
        .await?;
    if outcome.name().is_some() {
        state.clear_sign_ins(Some("career_os")).await.map_err(|e| CareerOsFailure::new("unavailable", e))?;
        if before.as_deref() != outcome.name() {
            state.update_settings(|s| s.profile = None);
        }
    }
    Ok(outcome)
}

/// The person's answer when Career-OS sign-in asked which account, or whether to use an
/// existing one. `existing` uses the sign-in now on this computer as proof.
#[tauri::command]
async fn career_os_complete(
    state: State<'_, AppState>,
    ticket: String,
    choice: String,
    account_id: Option<String>,
) -> Result<CareerOsOutcome, CareerOsFailure> {
    let provider = state
        .career_os()
        .ok_or_else(|| CareerOsFailure::new("unavailable", "Set the cloud API URL and save first."))?;
    let bearer = if choice == "existing" { state.proof_token().await } else { None };
    let before = state.signed_in().map(|(who, _, _)| who);
    let mut _change = None;
    let outcome = provider
        .complete_with(&ticket, &choice, account_id.as_deref(), bearer.as_deref(), || {
            _change = Some(state.begin_login_change())
        })
        .await?;
    if outcome.name().is_some() {
        state.clear_sign_ins(Some("career_os")).await.map_err(|e| CareerOsFailure::new("unavailable", e))?;
        if before.as_deref() != outcome.name() {
            state.update_settings(|s| s.profile = None);
        }
    }
    Ok(outcome)
}

#[tauri::command]
async fn sign_out(state: State<'_, AppState>) -> Res<()> {
    let _change = state.begin_login_change();
    let result = state.clear_sign_ins(None).await;
    state.update_settings(|s| s.profile = None);
    result
}

/// The profile switch (ARCHITECTURE.md, "Profiles"): the profile every API call and the next
/// session act for; None is the account itself. Refused while a session runs or starts, so a
/// session never changes profile halfway.
#[tauri::command]
async fn set_profile(app: AppHandle, state: State<'_, AppState>, profile: Option<String>) -> Res<()> {
    let _starting = state.begin_start()?;
    if state.engine.lock().unwrap().is_some() || state.seat.lock().unwrap().is_some() {
        return Err("end the session first".into());
    }
    let profile = profile.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
    if state.settings.lock().unwrap().profile == profile {
        return Ok(());
    }
    state.data_cache.clear();
    state.update_settings(|s| {
        s.profile = profile;
        s.last_session_id = None;
    });
    state.data_cache.clear();
    let elected = {
        let mut history = state.history.lock().unwrap();
        state.event_delivery.enqueue(history.reset_context())
    };
    if elected {
        drain_events(&app, &state.event_delivery);
    }
    Ok(())
}

/// `DELETE /me`. In the cloud the sign-in goes too (on AWS the account deletion also removes
/// the Cognito user); the dev token stays (it is the local gateway's).
#[tauri::command]
async fn delete_account(app: AppHandle, state: State<'_, AppState>) -> Res<Value> {
    state.data_cache.clear();
    let revision = state.startup_credits.active_revision().ok_or("Your sign-in is changing.")?;
    let origin = state.settings.lock().unwrap().active_urls().1.to_owned();
    let api = state.api(&app, true).await?;
    let me = api.get("/me").await.map_err(|e| api_error(&app, e))?;
    let root = local_recording::recording_root(&state)?;
    let account = local_recording::account_key(&origin, &me)?;
    let store = app.state::<local_recording::RecordingStore>();
    let _purge = state.startup_credits.with_login(|current| {
        if current != Some(revision) || state.settings.lock().unwrap().active_urls().1 != origin {
            return Err("Your sign-in changed. Reopen Settings.".into());
        }
        store.purge_account(&root, &account)
            .map_err(|e| format!("Could not finish removing recordings and Project AI chats on this device. Account deletion has not been requested. {e}"))
    })?;
    let mut result = api.delete("/me").await.map_err(|e| {
        format!("Recordings and Project AI chats for this account were removed from this device. Account deletion could not be confirmed. {}", api_error(&app, e))
    })?;
    work_connector::account_deleted(&state, &account, revision);
    if let Some(next) = state.startup_credits.begin_change_if(Some(revision), state.secrets.as_ref()) {
        let _change = state.publish_login_change(next);
        state.update_settings(|s| s.last_session_id = None);
        let cloud = state.settings.lock().unwrap().environment == Environment::Cloud;
        if cloud && let Err(e) = state.clear_sign_ins(None).await {
            result["sign_out_error"] = Value::String(e);
        }
    }
    Ok(result)
}

#[derive(Debug, Deserialize)]
struct StartRequest {
    #[serde(default)]
    spoken_language: Option<String>,
    mode: Mode,
    job_id: Option<Uuid>,
    interview_id: Option<Uuid>,
    meeting_title: Option<String>,
    interview_role: Option<String>,
    interview_company: Option<String>,
    calendar_material_id: Option<Uuid>,
    #[serde(default)]
    employer_id: Option<Uuid>,
    #[serde(default)]
    agenda: Option<String>,
    #[serde(default)]
    material_ids: Vec<Uuid>,
    platform: String,
    store_transcript: bool,
    #[serde(default)]
    microphone_only: bool,
    /// The Session tab's detailed-answer style; absent from older windows.
    #[serde(default)]
    answer_style: Option<AnswerStyle>,
    #[serde(default)]
    response_length: Option<ResponseLength>,
    /// An online test with no call (coding mode): no audio device is opened.
    #[serde(default)]
    no_call: bool,
}

/// Events are numbered per session (`n`), so a window that replays the snapshot applies only
/// the live events after it.
fn drain_events(app: &AppHandle, delivery: &OrderedDelivery<Value>) {
    delivery.drain(|event| {
        let _ = app.emit(EVENT, event);
    });
}

fn local_session_event(
    event: &UiEvent,
    host_workspace: Option<&WorkspaceRequestScope>,
) -> serde_json::Result<Value> {
    let mut local_event = serde_json::to_value(event)?;
    if let (UiEvent::Connection { state: ConnectionState::Live { .. } }, Some(workspace)) =
        (event, host_workspace)
    {
        // The meeting's original sign-in is available to late-opening windows through history.
        // It belongs only to the native event. The gateway never receives it.
        local_event["workspace"] = serde_json::json!(workspace);
    }
    Ok(local_event)
}

fn emit(
    app: &AppHandle,
    history: &Mutex<History>,
    delivery: &OrderedDelivery<Value>,
    epoch: u64,
    event: &UiEvent,
    host_workspace: Option<&WorkspaceRequestScope>,
) {
    let Ok(local_event) = local_session_event(event, host_workspace) else { return };
    let elected = {
        let mut history = history.lock().unwrap();
        if history.epoch() != epoch {
            return;
        }
        let n = history.push(local_event.clone());
        // Number assignment and enqueue are atomic across audio and network sinks.
        delivery.enqueue(serde_json::json!({ "n": n, "epoch": epoch, "event": local_event }))
    };
    // Tauri invokes native listeners synchronously. Never hold history while emitting.
    if elected {
        drain_events(app, delivery);
    }
}

/// The server's message when the stage requires a Career-OS link (copilot_core.careeros).
const CAREER_OS_REQUIRED: &str = "Please link your HubRuby account to use this app (Settings â†’ HubRuby).";

#[tauri::command]
async fn start_session(app: AppHandle, state: State<'_, AppState>, request: StartRequest) -> Res<()> {
    let diagnostics = support_reports::recorder();
    launch(app, state, request, None).await.inspect_err(|_| {
        diagnostics.code(support_reports::Code::Session(support_reports::Session::StartFailed))
    })
}

/// "Open" on the profile's running call (Session and History, "Live now"; GET /sessions/live):
/// take it over in this app, with this computer's audio, from wherever it was running. The
/// call is the current profile's, so the session URL names it.
#[derive(Debug, Deserialize)]
struct OpenRequest {
    session_id: Uuid,
    mode: Mode,
    platform: String,
    /// The next frame numbers the gateway accepts, them and me.
    next_frame: [u32; 2],
    me_audio: bool,
    /// How long the call has been running, to continue its capture clock.
    elapsed_ms: u64,
    #[serde(default)]
    microphone_only: bool,
    /// An online test with no call: no audio is opened here either.
    #[serde(default)]
    no_call: bool,
}

#[tauri::command]
async fn open_session(app: AppHandle, state: State<'_, AppState>, request: OpenRequest) -> Res<()> {
    let adopt = Adopt {
        session_id: request.session_id,
        next_frame: request.next_frame,
        me_audio: request.me_audio,
        capture_offset_ms: u32::try_from(request.elapsed_ms).unwrap_or(u32::MAX),
    };
    // The start parameters are what the gateway already has; they are only sent if the call
    // is gone, and then the client stops instead (Adopt).
    let start = StartRequest {
        spoken_language: None,
        mode: request.mode,
        job_id: None,
        interview_id: None,
        meeting_title: None,
        interview_role: None,
        interview_company: None,
        calendar_material_id: None,
        employer_id: None,
        agenda: None,
        material_ids: vec![],
        platform: request.platform,
        store_transcript: true,
        answer_style: None,
        response_length: None,
        no_call: request.no_call,
        microphone_only: request.microphone_only,
    };
    let diagnostics = support_reports::recorder();
    launch(app, state, start, Some(adopt)).await.inspect_err(|_| {
        diagnostics.code(support_reports::Code::Session(support_reports::Session::ResumeFailed))
    })
}

/// "End" on the profile's running call: this app's own live call ends as usual; any other is
/// resumed from here and ended, which stops the app still holding it (4410). `profile` is the
/// app's current profile (None: "Me").
#[tauri::command]
async fn end_live_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: Uuid,
    profile: Option<String>,
) -> Res<String> {
    state.data_cache.invalidate(&format!("/sessions/{session_id}"));
    let mine = state
        .engine
        .lock()
        .unwrap()
        .clone()
        .filter(|_| state.settings.lock().unwrap().last_session_id == Some(session_id));
    if let Some(engine) = mine {
        if let Ok(audio) = live_audio::current(&state) {
            audio.end_session(session_id);
        }
        engine.request_end(true).await;
        return Ok(format!("ending session {session_id}"));
    }
    let url = {
        let mut s = state.settings.lock().unwrap().clone();
        s.profile = profile;
        s.session_url()
    };
    let url = state.fill_url(&app, &url, true).await?;
    let tokens = state.tokens()?;
    let code = client::end_session(&url, tokens.as_ref(), session_id).await?;
    state.data_cache.invalidate(&format!("/sessions/{session_id}"));
    let _ = app.emit("copilot://data-changed", format!("/sessions/{session_id}"));
    state.update_settings(|s| {
        if s.last_session_id == Some(session_id) {
            s.last_session_id = None;
        }
    });
    Ok(format!("ended session {session_id} (close {code:?})"))
}

fn session_audio_source(
    mic: Option<String>,
    output: Option<String>,
    no_call: bool,
    microphone_only: bool,
    isolation: copilot_client::audio::isolation::Isolation,
) -> Res<Box<dyn AudioSource>> {
    if microphone_only && no_call {
        return Err("Microphone capture requires a call with audio.".into());
    }
    if no_call {
        return Ok(Box::new(SilentSource));
    }
    let mut source = DeviceSource::live(mic, output, None, isolation);
    if microphone_only {
        if !cfg!(target_os = "macos") {
            return Err("Microphone-only sessions are available on macOS.".into());
        }
        source.use_microphone_only().map_err(|error| error.to_string())?;
    }
    Ok(Box::new(source))
}

async fn launch(
    app: AppHandle,
    state: State<'_, AppState>,
    request: StartRequest,
    adopt: Option<Adopt>,
) -> Res<()> {
    let _starting = state.begin_start()?;
    if state.seat.lock().unwrap().is_some() {
        return Err("Stop assisting before you start your own session.".into());
    }
    let notification_lease = session_notifications::SessionLease::begin(&app).await;
    let (login_revision, tokens) = state.scoped_api_tokens()?;
    #[cfg(windows)]
    let feedback_context = state.data_cache.context();
    let _token = tokens.current().await.map_err(|e| e.to_string())?;
    let settings = state.settings.lock().unwrap().clone();
    let host_workspace = WorkspaceRequestScope {
        account_scope: login_revision.to_string(),
        profile: settings.profile.clone(),
    };
    #[cfg(windows)]
    let feedback_scope =
        namespace(settings.active_urls().1, &_token.access_token, settings.profile.as_deref());
    if settings.environment == Environment::Cloud {
        // A stage that requires a Career-OS link refuses the session anyway; say why first.
        // The check is best effort: when it cannot be made, the gateway decides.
        if let Ok(conn) = state.api(&app, true).await?.get("/career-os/connection").await
            && conn["required"] == Value::Bool(true)
            && conn["connected"] != Value::Bool(true)
        {
            return Err(CAREER_OS_REQUIRED.into());
        }
    }
    let epoch = {
        let mut history = state.history.lock().unwrap();
        history.clear();
        history.epoch()
    };

    let vad = || -> Res<ChannelVad> {
        Ok(ChannelVad::new(Box::new(Silero::new().map_err(|e| e.to_string())?), VadParams::default()))
    };
    let (them_vad, me_vad) = (vad()?, vad()?);
    let session_url = state.fill_url(&app, &settings.session_url(), true).await?;
    let mut config = ClientConfig::new(
        session_url,
        StartParams {
            spoken_language: request.spoken_language,
            mode: request.mode,
            job_id: request.job_id,
            interview_id: request.interview_id,
            meeting_title: request.meeting_title,
            interview_role: request.interview_role,
            interview_company: request.interview_company,
            calendar_material_id: request.calendar_material_id,
            employer_id: request.employer_id,
            agenda: request.agenda,
            material_ids: request.material_ids,
            platform: request.platform,
            client_version: state.client.clone(),
            store_transcript: request.store_transcript,
            answer_style: request.answer_style,
            response_length: request.response_length,
            no_call: request.no_call,
        },
    );
    config.adopt = adopt;
    let isolation = copilot_client::audio::isolation::Isolation::default();
    let audio =
        Arc::new(live_audio::LiveAudio::new(!request.no_call && !request.microphone_only, isolation.clone()));
    #[cfg(windows)]
    let feedback = Mutex::new(session_feedback::Session::default());
    let sink = {
        let audio = audio.clone();
        let app = app.clone();
        let history = state.history.clone();
        let delivery = state.event_delivery.clone();
        let diagnostics = support_reports::recorder();
        Arc::new(move |event: UiEvent| {
            if history.lock().unwrap().epoch() != epoch {
                return;
            }
            match &event {
                UiEvent::Connection { state: ConnectionState::Reconnecting { .. } } => {
                    diagnostics.code(support_reports::Code::Network(support_reports::Network::Reconnecting))
                }
                UiEvent::Closed { code, .. } if !matches!(code, Some(1000 | 4410)) => diagnostics
                    .code(support_reports::Code::Network(support_reports::Network::ConnectionClosed)),
                _ => {}
            }
            #[cfg(windows)]
            if let Some(sid) = feedback.lock().unwrap().observe(&event) {
                session_feedback::offer(&app, sid, feedback_scope.clone(), feedback_context);
            }
            if let UiEvent::Connection { state: ConnectionState::Live { session_id, .. } } = &event {
                let sid = *session_id;
                audio.bind(sid);
                app.state::<AppState>().data_cache.invalidate(&format!("/sessions/{sid}"));
                let _ = app.emit("copilot://data-changed", format!("/sessions/{sid}"));
                app.state::<AppState>().update_settings(|s| s.last_session_id = Some(sid));
            }
            if matches!(&event, UiEvent::Stopped { .. }) {
                audio.end();
                let state = app.state::<AppState>();
                let sid = state.settings.lock().unwrap().last_session_id;
                if let Some(sid) = sid {
                    state.data_cache.invalidate(&format!("/sessions/{sid}"));
                    let _ = app.emit("copilot://data-changed", format!("/sessions/{sid}"));
                }
            }
            if let UiEvent::Stopped { reason: StopReason::Ended | StopReason::Replaced } = &event {
                app.state::<AppState>().update_settings(|s| s.last_session_id = None);
            }
            if let UiEvent::Stopped { reason: StopReason::Outdated } = &event {
                outdated(&app, "the gateway closed the session with 4426");
            }
            emit(&app, &history, &delivery, epoch, &event, Some(&host_workspace));
        })
    };
    let engine = {
        let _audio = state.audio_preferences.lock().unwrap();
        // Devices can change while sign-in or the server is waking. Read them at capture startup.
        let (source, aec) = {
            let settings = state.settings.lock().unwrap();
            let source = session_audio_source(
                settings.mic_device.clone(),
                settings.output_device.clone(),
                request.no_call,
                request.microphone_only,
                isolation,
            )?;
            (source, audio_preferences::echo_canceller(settings.echo_cancellation))
        };
        let parts = AudioParts { source, aec, them_vad, me_vad };
        let engine = Engine::start(config, tokens, parts, sink).map_err(|e| e.to_string())?;
        *state.live_audio.lock().unwrap() = Some(audio.clone());
        *state.engine.lock().unwrap() = Some(engine.clone());
        engine
    };

    audio.clone().monitor(app.clone(), Arc::downgrade(&engine));
    let showing = engine.clone();
    let show_app = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let current = {
            let state = show_app.state::<AppState>();
            state.engine.lock().unwrap().as_ref().is_some_and(|engine| Arc::ptr_eq(engine, &showing))
        };
        // Check identity after reaching the UI thread: an immediate failure or a newer call
        // may already have replaced this one. No engine lock crosses native window calls.
        if current && let Err(error) = call_window::started(&show_app) {
            tracing::warn!("show live call window: {error}");
        }
    }) {
        tracing::warn!("schedule live call window: {error}");
    }

    // When the client stops (ended, replaced, no minutes, ...), stop the audio and clear up:
    // the socket is closed for good.
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        engine.finish().await;
        audio.end();
        let finished_current = {
            let state = app2.state::<AppState>();
            let finished_current = {
                let mut slot = state.engine.lock().unwrap();
                let current = slot.as_ref().is_some_and(|e| Arc::ptr_eq(e, &engine));
                if current {
                    *slot = None;
                }
                current
            };
            let now = state.clock();
            state.activity.lock().unwrap().last_session_end = Some(now);
            finished_current
        };
        drop(notification_lease);
        if finished_current {
            let restore_app = app2.clone();
            if let Err(error) = app2.run_on_main_thread(move || {
                let active = {
                    let state = restore_app.state::<AppState>();
                    state.engine.lock().unwrap().is_some() || state.seat.lock().unwrap().is_some()
                };
                if !active && let Err(error) = call_window::stopped(&restore_app) {
                    tracing::warn!("restore main call window: {error}");
                }
            }) {
                tracing::warn!("schedule main call window: {error}");
            }
        }
    });
    Ok(())
}

/// End the live session. `summarize` (default true) writes the post-call outputs; false keeps
/// the transcript only.
#[tauri::command]
async fn end_session(state: State<'_, AppState>, summarize: Option<bool>) -> Res<()> {
    if let Ok(audio) = live_audio::current(&state) {
        audio.end();
    }
    state.engine()?.request_end(summarize.unwrap_or(true)).await;
    Ok(())
}

/// The 4409 offer: end the session this app last had live, so a new one can start.
#[tauri::command]
async fn end_other_session(app: AppHandle, state: State<'_, AppState>) -> Res<String> {
    let (url, sid) = {
        let s = state.settings.lock().unwrap();
        (s.session_url(), s.last_session_id)
    };
    let url = state.fill_url(&app, &url, true).await?;
    let Some(sid) = sid else {
        return Err("The other session was not started from this app. Close it there, or wait two \
                    minutes after it lost its connection."
            .into());
    };
    let tokens = state.tokens()?;
    let code = client::end_session(&url, tokens.as_ref(), sid).await?;
    state.update_settings(|s| s.last_session_id = None);
    Ok(format!("ended session {sid} (close {code:?})"))
}

#[tauri::command]
async fn force_question(state: State<'_, AppState>, text: Option<String>) -> Res<()> {
    state.engine()?.force_question(text).await;
    Ok(())
}

#[tauri::command]
async fn respond(state: State<'_, AppState>, text: Option<String>) -> Res<()> {
    state.engine()?.respond(text).await;
    Ok(())
}

/// Capture on a worker thread. A display grab temporarily applies the overlay's capture
/// exclusion and restores the user's previous setting once the image is available.
async fn take_shot(app: &AppHandle, window_only: bool) -> Res<shots::Shot> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let exclusion = std::sync::Mutex::new(None);
        let keep_out = |on: bool| {
            if on {
                let mut guard = exclusion.lock().unwrap();
                if guard.is_none() {
                    *guard = Some(stealth::protect_screenshot_overlay(&app));
                    // The affinity is set on the window's own thread; let it land first.
                    std::thread::sleep(Duration::from_millis(150));
                }
            } else {
                exclusion.lock().unwrap().take();
            }
        };
        let shot = if window_only {
            shots::grab_window(std::process::id(), &keep_out)
        } else {
            shots::grab(std::process::id(), &keep_out)
        }?;
        tracing::info!(
            "coding shot {}: {:?}, {}x{}, {} KB, capture {} ms, encode {} ms",
            shot.id,
            shot.source,
            shot.width,
            shot.height,
            shot.bytes() / 1024,
            shot.capture_ms,
            shot.encode_ms
        );
        Ok(shot)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn current_shots(state: &AppState) -> std::sync::MutexGuard<'_, Vec<shots::Shot>> {
    let session = state.active_session_id();
    let mut tray = state.shots.lock().unwrap();
    tray.retain(|shot| shot.belongs_to_session(session));
    tray
}

fn emit_shots(app: &AppHandle) {
    let views: Vec<shots::ShotView> =
        current_shots(&app.state::<AppState>()).iter().map(|s| s.view()).collect();
    let _ = app.emit(SHOTS_EVENT, views);
}

fn tray_full(app: &AppHandle) -> Res<()> {
    if current_shots(&app.state::<AppState>()).len() >= shots::MAX_SHOTS {
        return Err(format!("{} shots at most: solve these, or remove one", shots::MAX_SHOTS));
    }
    Ok(())
}

/// The Add shot hotkey and button: one more shot of this problem into the tray.
async fn add_shot(app: &AppHandle, window_only: bool, session_id: Option<Uuid>) -> Res<()> {
    if session_id.is_some() && session_id != app.state::<AppState>().active_session_id() {
        return Err("The session changed before the screen could be captured.".into());
    }
    tray_full(app)?;
    let mut shot = take_shot(app, window_only).await?;
    shot.attachment_session = session_id;
    push_shot(app, shot)
}

fn push_shot(app: &AppHandle, shot: shots::Shot) -> Res<()> {
    let state = app.state::<AppState>();
    if !shot.belongs_to_session(state.active_session_id()) {
        return Err("The session ended before the image could be attached.".into());
    }
    let mut tray = current_shots(&state);
    if tray.len() >= shots::MAX_SHOTS {
        return Err(format!("{} images at most. Remove one and try again.", shots::MAX_SHOTS));
    }
    tray.push(shot);
    drop(tray);
    emit_shots(app);
    Ok(())
}

/// The Solve hotkey and button: the tray's shots (or, with none, one taken now) sent as one
/// problem, in the overlay's answer mode and language. The tray empties once they are sent.
async fn solve(
    app: &AppHandle,
    question: Option<String>,
    shot_ids: Option<Vec<u32>>,
    session_id: Option<Uuid>,
) -> Res<()> {
    let state = app.state::<AppState>();
    let engine = state
        .engine()
        .map_err(|_| "Start a session first: shots are answered in a running session".to_string())?;
    let current_session =
        engine.session_id().ok_or("Wait for the session to connect before sending images.")?;
    if session_id.is_some_and(|expected| expected != current_session) {
        return Err("The session has changed. Open the current session before attaching images.".into());
    }
    let question = question.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty());
    if question.as_ref().is_some_and(|text| text.chars().count() > 4000) {
        return Err("Keep the image question to 4,000 characters.".into());
    }
    let mut shots: Vec<shots::Shot> = current_shots(&state).clone();
    if let Some(ids) = shot_ids {
        shots.retain(|shot| ids.contains(&shot.id));
        if shots.is_empty() || shots.len() != ids.len() {
            return Err("The attachments changed. Check the tray and send again.".into());
        }
    }
    if shots.is_empty() {
        shots.push(take_shot(app, false).await?);
    }
    let (mode, language) = {
        let s = state.settings.lock().unwrap();
        (s.coding_mode.clone(), s.coding_language.clone())
    };
    let answer_mode = if mode == "assessment" { AnswerMode::Assessment } else { AnswerMode::Interview };
    let images = shots
        .iter()
        .map(|s| ScreenImage {
            data: s.data.clone(),
            media_type: match s.media_type {
                "image/jpeg" => ScreenImageMediaType::ImageJpeg,
                "image/png" => ScreenImageMediaType::ImagePng,
                _ => ScreenImageMediaType::ImageWebp,
            },
            width: u64::from(s.width),
            height: u64::from(s.height),
            title: s.title.as_ref().map(|t| t.chars().take(300).collect()),
        })
        .collect();
    let sent: Vec<u32> = shots.iter().map(|s| s.id).collect();
    // The question's id is ours, so its card can show the shots it was asked with.
    let question_id = Uuid::now_v7();
    let record = SentShots { question_id, shots: shots.iter().map(|s| s.view()).collect() };
    if !engine.screenshot(current_session, question_id, images, question, answer_mode, Some(language)).await {
        return Err("Images were not sent. Check the session connection and try again.".into());
    }
    {
        let mut kept = state.sent_shots.lock().unwrap();
        kept.push_back(record.clone());
        while kept.len() > SENT_SHOTS_KEPT {
            kept.pop_front();
        }
    }
    let _ = app.emit(SHOTS_SENT_EVENT, record);
    // Shots added while this one was being taken stay for the next problem.
    state.shots.lock().unwrap().retain(|s| !sent.contains(&s.id));
    emit_shots(app);
    Ok(())
}

#[tauri::command]
async fn coding_add_shot(app: AppHandle, window_only: Option<bool>, session_id: Option<Uuid>) -> Res<()> {
    let session_id = session_id.or_else(|| app.state::<AppState>().active_session_id());
    add_shot(&app, window_only.unwrap_or(false), session_id).await
}

#[tauri::command]
async fn coding_attach_image(app: AppHandle, request: Request<'_>) -> Res<()> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected image bytes.".into());
    };
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("Choose an image of 16 MB or less.".into());
    }
    let session_id = request
        .headers()
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|value| Uuid::parse_str(value).ok())
        .ok_or("Start a session before attaching an image.")?;
    let title = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_else(|| "Pasted image".to_string());
    let state = app.state::<AppState>();
    if state.engine()?.session_id() != Some(session_id) {
        return Err("Start a session before attaching an image.".into());
    }
    tray_full(&app)?;
    let image = bytes.clone();
    let shot = tauri::async_runtime::spawn_blocking(move || shots::attachment(&image, title, session_id))
        .await
        .map_err(|error| error.to_string())??;
    push_shot(&app, shot)
}

#[tauri::command]
async fn coding_solve(
    app: AppHandle,
    question: Option<String>,
    shot_ids: Option<Vec<u32>>,
    session_id: Option<Uuid>,
) -> Res<()> {
    solve(&app, question, shot_ids, session_id).await
}

#[tauri::command]
fn coding_remove_shot(app: AppHandle, state: State<'_, AppState>, id: u32) {
    state.shots.lock().unwrap().retain(|s| s.id != id);
    emit_shots(&app);
}

/// The shots of the last problems sent, for cards drawn after a reload.
#[tauri::command]
fn coding_sent_shots(state: State<'_, AppState>) -> Vec<SentShots> {
    state.sent_shots.lock().unwrap().iter().cloned().collect()
}

#[tauri::command]
fn coding_shots(state: State<'_, AppState>) -> Vec<shots::ShotView> {
    current_shots(&state).iter().map(|s| s.view()).collect()
}

/// The overlay's answer mode ("interview" or "assessment") and language ("" lets the screen
/// decide), kept across calls.
#[tauri::command]
fn set_coding_prefs(state: State<'_, AppState>, mode: String, language: String) {
    let mode = if mode == "assessment" { mode } else { "interview".to_string() };
    let language: String = language.trim().chars().take(40).collect();
    state.update_settings(|s| {
        s.coding_mode = mode;
        s.coding_language = language;
    });
}

#[tauri::command]
async fn expand_answer(state: State<'_, AppState>, question_id: Uuid) -> Res<()> {
    state.engine()?.expand(question_id).await;
    Ok(())
}

#[tauri::command]
async fn send_feedback(
    state: State<'_, AppState>,
    question_id: Uuid,
    up: bool,
    reason: Option<String>,
) -> Res<()> {
    state.engine()?.feedback(question_id, up, reason).await;
    Ok(())
}

#[tauri::command]
async fn set_mode(state: State<'_, AppState>, mode: Mode) -> Res<()> {
    state.engine()?.set_mode(mode).await;
    Ok(())
}

/// Change a live call's language without replacing the capture session.
#[tauri::command]
async fn set_spoken_language(state: State<'_, AppState>, language: String, request_id: Uuid) -> Res<()> {
    state.engine()?.set_spoken_language(language, request_id).await;
    Ok(())
}

/// The Session tab's detailed-answer style, changed during a call.
#[tauri::command]
async fn set_answer_style(
    state: State<'_, AppState>,
    style: AnswerStyle,
    response_length: Option<ResponseLength>,
) -> Res<()> {
    state.engine()?.set_answer_style(style, response_length).await;
    Ok(())
}

/// The session's events so far (compacted), whether a session is running, and the number of
/// the next event: a window applies these, then live events from that number on.
#[tauri::command]
fn snapshot(state: State<'_, AppState>) -> (Vec<serde_json::Value>, bool, u64, u64) {
    let (events, next, epoch) = {
        let history = state.history.lock().unwrap();
        let (events, next) = history.snapshot();
        (events, next, history.epoch())
    };
    let running = state.engine.lock().unwrap().is_some() || state.seat.lock().unwrap().is_some();
    (events, running, next, epoch)
}

/// Join someone else's live call as a guest (ARCHITECTURE.md, "Guest seats"), once the host
/// admitted this account (`GET /seats`). The overlay shows the call read only, from the
/// gateway's `/v1/seat`; nothing of this app's audio is used. The assistant's own Stealth
/// setting controls capture visibility, exactly as it does while hosting a call.
#[derive(Debug, Deserialize)]
struct SeatJoinRequest {
    session_id: Uuid,
    seat_id: Uuid,
}

#[tauri::command]
async fn seat_join(app: AppHandle, state: State<'_, AppState>, request: SeatJoinRequest) -> Res<()> {
    if state.engine.lock().unwrap().is_some() {
        return Err("End your session before joining someone else's.".into());
    }
    let _starting = state.begin_start()?;
    let notification_lease = session_notifications::SessionLease::begin(&app).await;
    if let Some(old) = state.seat.lock().unwrap().take() {
        old.leave();
    }
    let tokens = state.tokens()?;
    tokens.current().await.map_err(|e| e.to_string())?;
    let settings = state.settings.lock().unwrap().clone();
    let url = state.fill_url(&app, &settings.seat_url(), true).await?;
    let epoch = {
        let mut history = state.history.lock().unwrap();
        history.clear();
        history.epoch()
    };
    let sink = {
        let app = app.clone();
        let history = state.history.clone();
        let delivery = state.event_delivery.clone();
        Arc::new(move |event: UiEvent| emit(&app, &history, &delivery, epoch, &event, None))
    };
    let params = SeatParams {
        url,
        session_id: request.session_id,
        seat_id: request.seat_id,
        client_version: state.client.clone(),
    };
    let (handle, task) = seat::spawn(params, tokens, sink);
    *state.seat.lock().unwrap() = Some(handle.clone());
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = task.await;
        let state = app2.state::<AppState>();
        {
            let mut slot = state.seat.lock().unwrap();
            if slot.as_ref().is_some_and(|s| s.same_connection(&handle)) {
                state.activity.lock().unwrap().last_session_end = Some(state.clock());
                *slot = None;
            }
        }
        drop(notification_lease);
    });
    if let Some(overlay) = app.get_webview_window("overlay") {
        if let Err(error) = place_overlay_for_workspace(&overlay) {
            tracing::warn!("Assistant overlay placement: {error}");
        }
        let _ = stealth::show(&overlay);
        stealth::refresh(&app);
    }
    Ok(())
}

/// Stop watching: the seat stays this account's until the host removes it or the call ends.
/// The overlay goes away with the call it showed.
#[tauri::command]
async fn seat_leave(app: AppHandle, state: State<'_, AppState>, seat_id: Uuid) -> Res<()> {
    let Some(seat) = state.seat.lock().unwrap().take_if(|seat| seat.seat_id == seat_id) else {
        return Ok(());
    };
    state.activity.lock().unwrap().last_session_end = Some(state.clock());
    seat.leave();
    // Mute the assistant's private LiveKit room even if a hidden webview hasn't repainted yet.
    let _ = app.emit("voice:cmd", serde_json::json!({ "cmd": "guest_off" }));
    open_main_call(app).await
}

/// A note for the host of the call this app watches; returns its id (its result names it).
#[tauri::command]
fn seat_note(state: State<'_, AppState>, text: String) -> Res<Uuid> {
    let text = text.trim().to_string();
    if text.is_empty() || text.chars().count() > 1000 {
        return Err("A note is 1 to 1,000 characters.".into());
    }
    let seat = state.seat.lock().unwrap().clone().ok_or("No session is open for viewing")?;
    Ok(seat.note(text))
}

/// Host: Ask AI, on a guest's note. The note's words become a typed question.
#[tauri::command]
async fn ask_note(state: State<'_, AppState>, note_id: Uuid, text: String) -> Res<()> {
    state.engine()?.ask_note(note_id, text).await;
    Ok(())
}

/// Host: pause (false) or resume what the call's guests see.
#[tauri::command]
async fn set_sharing(state: State<'_, AppState>, on: bool) -> Res<()> {
    state.engine()?.set_sharing(on).await;
    Ok(())
}

#[derive(Serialize)]
struct Live {
    running: bool,
    /// Unknown while a new call's capture is opening.
    captures_audio: Option<bool>,
    session_id: Option<Uuid>,
    levels: Option<Levels>,
    stats: Option<ClientStats>,
}

#[tauri::command]
fn live_status(state: State<'_, AppState>) -> Live {
    match state.engine.lock().unwrap().as_ref() {
        Some(e) => Live {
            running: true,
            captures_audio: Some(e.captures_audio()),
            session_id: e.session_id(),
            levels: e.levels(),
            stats: Some(e.stats()),
        },
        None => Live {
            running: false,
            captures_audio: (!state.gate.starting()).then_some(false),
            session_id: None,
            levels: None,
            stats: None,
        },
    }
}

/// A click, key or scroll in a window (throttled by the UI): an update waits for quiet.
#[tauri::command]
fn note_activity(app: AppHandle, state: State<'_, AppState>) {
    let now = state.clock();
    state.activity.lock().unwrap().last_input = Some(now);
    // A waiting update's countdown starts again.
    #[cfg(feature = "release")]
    release::updater::refresh_ready(&app);
    #[cfg(not(feature = "release"))]
    let _ = app;
}

/// Look for an update now (the settings' "Check now").
#[tauri::command]
fn check_updates(app: AppHandle) -> Res<()> {
    #[cfg(feature = "release")]
    {
        app.state::<release::updater::Updates>().ask(&app);
        Ok(())
    }
    #[cfg(not(feature = "release"))]
    {
        let _ = app;
        Err("this build does not update itself".into())
    }
}

/// The updater's state (release builds).
#[tauri::command]
fn update_status(app: AppHandle) -> UpdateState {
    #[cfg(feature = "release")]
    return app.state::<release::updater::Updates>().state();
    #[cfg(not(feature = "release"))]
    {
        let _ = app;
        UpdateState::None
    }
}

/// "Update and restart": the downloaded update, now. Never during a session.
#[tauri::command]
fn install_update(app: AppHandle) -> Res<()> {
    #[cfg(feature = "release")]
    return release::updater::install(&app, true);
    #[cfg(not(feature = "release"))]
    {
        let _ = app;
        Err("this build does not update itself".into())
    }
}

#[tauri::command]
fn show_overlay(app: AppHandle, show: bool, follow_workspace: Option<bool>) -> Res<()> {
    let w = app.get_webview_window("overlay").ok_or("no overlay window")?;
    if show {
        if follow_workspace == Some(true) {
            place_overlay_for_workspace(&w)?;
        }
        bring_back_overlay(&w);
        // The overlay is created hidden. Set exclusion again once it is on screen, in case the
        // call at startup did not stick, and give it the same name as the main window.
        let (on, name) = {
            let state = app.state::<AppState>();
            let settings = state.settings.lock().unwrap();
            (settings.stealth, settings.display_name.clone())
        };
        stealth::apply(&app, on, &name);
        Ok(())
    } else {
        w.hide().map_err(|e| e.to_string())
    }
}

/// Minimize keeps the normal taskbar entry; Stealth uses the show hotkey to restore.
#[tauri::command]
fn minimize_overlay(app: AppHandle) -> Res<()> {
    let w = overlay_window(&app).ok_or("no overlay window")?;
    w.minimize().map_err(|e| e.to_string())
}
/// Show the overlay, restoring it if it was minimized, and focus it.
fn bring_back_overlay(w: &WebviewWindow) {
    let _ = stealth::show(w);
    if matches!(w.is_minimized(), Ok(true)) {
        let _ = w.unminimize();
    }
    let _ = w.set_focus();
}

/// Register every bound hotkey from settings and remember which action each fired key drives,
/// so the handler can dispatch. Invalid or unbound accelerators are skipped (the settings
/// screen flags them); the click-through off switch always keeps a working key (hotkeys.rs).
fn register_hotkeys(app: &AppHandle) {
    if let Err(error) = workspace_window::clear_click_through(app) {
        tracing::warn!("workspace click-through recovery before rebinding: {error}");
        return;
    }
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let state = app.state::<AppState>();
    let to_reg = hotkeys::to_register(&state.settings.lock().unwrap());
    let reading = live_audio::current(&state).is_ok_and(|audio| audio.uses_reading_hotkeys());
    let mut registered = Vec::new();
    for (shortcut, action) in to_reg {
        if action.is_reading() && !reading {
            continue;
        }
        match gs.register(shortcut) {
            Ok(()) => registered.push((shortcut, action)),
            Err(e) => tracing::warn!("hotkey for {action:?} not registered: {e}"),
        }
    }
    *state.overlay.shortcuts.lock().unwrap() = registered;
}

/// Only reserve narration keys while reading is enabled. Other shortcuts and
/// click-through remain available when the reader arms, disarms or loses its device.
fn sync_reading_hotkeys(app: &AppHandle) -> Res<()> {
    let state = app.state::<AppState>();
    let enabled = live_audio::current(&state).is_ok_and(|audio| audio.uses_reading_hotkeys());
    let desired: Vec<_> = hotkeys::to_register(&state.settings.lock().unwrap())
        .into_iter()
        .filter(|(_, action)| enabled && action.is_reading())
        .collect();
    let existing = state.overlay.shortcuts.lock().unwrap().clone();
    let gs = app.global_shortcut();
    let mut unavailable = Vec::new();
    for &(key, action) in &existing {
        if action.is_reading() && !desired.contains(&(key, action)) && gs.unregister(key).is_ok() {
            state.overlay.shortcuts.lock().unwrap().retain(|&(bound, _)| bound != key);
        }
    }
    for (key, action) in desired {
        if existing.iter().any(|(bound, _)| *bound == key) {
            continue;
        }
        match gs.register(key) {
            Ok(()) => state.overlay.shortcuts.lock().unwrap().push((key, action)),
            Err(error) => {
                tracing::warn!("hotkey for {action:?} not registered: {error}");
                unavailable.push(key.to_string());
            }
        }
    }
    if unavailable.is_empty() {
        Ok(())
    } else {
        Err(format!("{} is unavailable. Choose another key in Settings → Shortcuts.", unavailable.join(", ")))
    }
}

/// Run the action a hotkey is bound to. Keeps the overlay comfort actions off the force-
/// question path, which still needs a running session.
fn dispatch(app: &AppHandle, action: Action) {
    match action {
        Action::ForceQuestion => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let engine = app.state::<AppState>().engine.lock().unwrap().clone();
                if let Some(engine) = engine {
                    engine.force_question(None).await;
                }
            });
        }
        Action::ToggleOverlay => toggle_overlay(app),
        Action::ToggleStealth => toggle_stealth(app),
        Action::ClickThrough => {
            let on = !app.state::<AppState>().overlay.click_through.load(Ordering::SeqCst);
            if let Err(error) = apply_click_through(app, on) {
                tracing::warn!("click-through: {error}");
            }
        }
        Action::ClickThroughOff => {
            if let Err(error) = apply_click_through(app, false) {
                tracing::warn!("workspace click-through recovery: {error}");
            }
        }
        Action::ReadSpeedDown | Action::ReadSpeedUp | Action::ReadReplay | Action::ReadStopContinue => {
            let _ = app.emit_to("overlay", "copilot://reading-hotkey", action);
        }
        Action::OpacityUp => nudge_opacity(app, 1),
        Action::OpacityDown => nudge_opacity(app, -1),
        Action::AddShot | Action::Solve => {
            let session_id = app.state::<AppState>().active_session_id();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let done = if action == Action::AddShot {
                    add_shot(&app, false, session_id).await
                } else if session_id.is_some() {
                    solve(&app, None, None, session_id).await
                } else {
                    Err("Start a session before sending images.".into())
                };
                if let Err(e) = done {
                    let _ = app.emit(SHOTS_ERROR_EVENT, e);
                }
            });
        }
        Action::StopControl => {
            // A guest controlling the screen stops at once, whatever the windows do.
            remote::end();
            let _ = app.emit("remote:stopped", ());
        }
    }
}

/// Flip the live saved value under the settings lock. No session or visible window is needed,
/// and the verified native path also clears exclusion on a hidden overlay.
fn toggle_stealth(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.update_settings(|settings| settings.stealth = !settings.stealth);
    let (on, name) = {
        let settings = state.settings.lock().unwrap();
        (settings.stealth, settings.display_name.clone())
    };
    stealth::apply(app, on, &name);
    let _ = app.emit(SETTINGS_EVENT, ());
}

fn overlay_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("overlay")
}

/// The overlay's outer frame right now (physical pixels).
fn overlay_frame(w: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    let pos = w.outer_position().ok()?;
    let size = w.inner_size().ok()?;
    Some((pos.x, pos.y, size.width, size.height))
}

/// The monitors that exist now, by their work area (so the overlay never hides under a taskbar).
fn monitor_infos(w: &WebviewWindow) -> Vec<layout::MonitorInfo> {
    w.available_monitors().unwrap_or_default().iter().map(monitor_info).collect()
}

fn monitor_info(m: &tauri::Monitor) -> layout::MonitorInfo {
    let a = m.work_area();
    layout::MonitorInfo {
        key: layout::monitor_key(
            m.name().map(String::as_str),
            a.position.x,
            a.position.y,
            a.size.width,
            a.size.height,
        ),
        x: a.position.x,
        y: a.position.y,
        w: a.size.width,
        h: a.size.height,
        scale: m.scale_factor(),
    }
}

fn overlay_monitor_key(w: &WebviewWindow, frame: (i32, i32, u32, u32)) -> Option<String> {
    if let Ok(Some(monitor)) = w.current_monitor() {
        return Some(monitor_info(&monitor).key);
    }
    let (x, y, width, height) = frame;
    let monitors = monitor_infos(w);
    layout::monitor_for_window(&monitors, x, y, width, height).map(|index| monitors[index].key.clone())
}

/// The monitor the overlay is on now and the layout remembered for it, deriving a default from
/// the current frame when that monitor has none saved yet.
fn current_layout(app: &AppHandle) -> Option<(String, MonitorLayout)> {
    let w = overlay_window(app)?;
    let (x, y, fw, fh) = overlay_frame(&w)?;
    let key = overlay_monitor_key(&w, (x, y, fw, fh))?;
    let saved = app.state::<AppState>().settings.lock().unwrap().layouts.get(&key).copied();
    let l =
        saved.unwrap_or(MonitorLayout { x, y, w: fw, h: fh, opacity: layout::MAX_OPACITY, compact: false });
    Some((key, l))
}

fn store_layout(app: &AppHandle, key: &str, l: MonitorLayout) {
    app.state::<AppState>().update_settings(|s| {
        s.layouts.insert(key.to_string(), l);
        s.overlay_monitor = Some(key.to_string());
    });
}

/// Both windows read the same appearance and interaction preferences; only compact view
/// belongs to the overlay. Geometry and monitor changes cannot override appearance.
fn build_prefs(app: &AppHandle, compact: bool) -> OverlayPrefs {
    let state = app.state::<AppState>();
    let click_through = state.overlay.click_through.load(Ordering::SeqCst);
    let (opacity, on_top, hotkeys) = {
        let s = state.settings.lock().unwrap();
        (
            s.window_opacity(),
            s.overlay_on_top,
            OverlayHotkeys {
                toggle_overlay: s.toggle_overlay_hotkey.trim().to_string(),
                click_through: s.click_through_hotkey.trim().to_string(),
                click_through_off: hotkeys::click_through_off(&s),
                opacity_up: s.opacity_up_hotkey.trim().to_string(),
                opacity_down: s.opacity_down_hotkey.trim().to_string(),
                read_speed_down: s.read_speed_down_hotkey.trim().to_string(),
                read_speed_up: s.read_speed_up_hotkey.trim().to_string(),
                read_replay: s.read_replay_hotkey.trim().to_string(),
                read_stop_continue: s.read_stop_continue_hotkey.trim().to_string(),
            },
        )
    };
    OverlayPrefs { opacity, compact, click_through, on_top, hotkeys }
}

fn emit_prefs(app: &AppHandle, l: MonitorLayout) {
    let _ = app.emit_to("overlay", OVERLAY_EVENT, build_prefs(app, l.compact));
}

fn toggle_overlay(app: &AppHandle) {
    let Some(w) = overlay_window(app) else { return };
    // A minimized overlay counts as visible, but the hotkey should bring it back, not hide it.
    if matches!(w.is_visible(), Ok(true)) && !matches!(w.is_minimized(), Ok(true)) {
        let _ = w.hide();
    } else {
        bring_back_overlay(&w);
    }
}

/// Notify both renderers, including a hidden window waiting for the next call.
fn emit_window_prefs(app: &AppHandle) {
    let compact = current_layout(app).is_some_and(|(_, layout)| layout.compact);
    let _ = app.emit_to("overlay", OVERLAY_EVENT, build_prefs(app, compact));
    if let Some(main) = app.get_webview_window("main") {
        let _ = workspace_window::emit_prefs(&main);
    }
}

/// One click-through preference, with a temporary exception for main-window consent.
fn apply_click_through(app: &AppHandle, on: bool) -> Res<()> {
    if on && workspace_window::recovery_shortcut(app).is_none() {
        return Err(
            "Click-through needs a working recovery shortcut. Set a Click-through off key in Settings first."
                .into(),
        );
    }
    let previous = app.state::<AppState>().overlay.click_through.load(Ordering::SeqCst);
    workspace_window::update_both(previous, on, on, |label, value| {
        let Some(window) = app.get_webview_window(label) else { return Ok(()) };
        if label == "main" {
            workspace_window::apply_click_through(&window, value)
        } else {
            click_through::apply(&window, value)
        }
    })?;
    app.state::<AppState>().overlay.click_through.store(on, Ordering::SeqCst);
    emit_window_prefs(app);
    Ok(())
}

fn nudge_opacity(app: &AppHandle, steps: i32) {
    app.state::<AppState>().update_settings(|settings| {
        settings.window_opacity = Some(layout::step_opacity(settings.window_opacity(), steps));
    });
    emit_window_prefs(app);
}

/// Debounced save of the overlay's frame as it is dragged or resized: a burst of events bumps
/// a counter, and only the last one (after a short quiet) writes, so settings are not churned.
fn schedule_remember(app: &AppHandle) {
    let generation = app.state::<AppState>().overlay.geom_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(600)).await;
        if app.state::<AppState>().overlay.geom_gen.load(Ordering::SeqCst) == generation {
            remember_geometry(&app);
        }
    });
}

/// File the overlay's current frame under the monitor it now sits on, keeping that monitor's
/// remembered view. Background opacity is shared and never changes when switching monitors.
fn remember_geometry(app: &AppHandle) {
    let Some(w) = overlay_window(app) else { return };
    // Minimized, Windows parks the window off screen: not a place to remember.
    if matches!(w.is_minimized(), Ok(true)) {
        return;
    }
    let Some((x, y, fw, fh)) = overlay_frame(&w) else { return };
    let Some(key) = overlay_monitor_key(&w, (x, y, fw, fh)) else { return };
    let (prev_monitor, saved) = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        (s.overlay_monitor.clone(), s.layouts.get(&key).copied())
    };
    let mut l =
        saved.unwrap_or(MonitorLayout { x, y, w: fw, h: fh, opacity: layout::MAX_OPACITY, compact: false });
    l.x = x;
    l.y = y;
    l.w = fw;
    l.h = fh;
    store_layout(app, &key, l);
    if prev_monitor.as_deref() != Some(key.as_str()) {
        emit_prefs(app, l);
    }
}

/// Place the overlay where it was last left, recovering onto a monitor that still exists when
/// the one it was on is gone (layout.rs). Called once at startup, before the overlay is shown.
fn place_overlay(app: &AppHandle) {
    let Some(w) = overlay_window(app) else { return };
    let monitors = monitor_infos(&w);
    let (layouts, prefer) = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        (s.layouts.clone(), s.overlay_monitor.clone())
    };
    if let Some(p) = layout::place(&layouts, &monitors, prefer.as_deref())
        && let Err(error) = apply_overlay_placement(&w, p)
    {
        tracing::warn!("Initial overlay placement: {error}");
    }
}

/// A new session follows the workspace even if the overlay last lived on another screen.
fn place_overlay_for_workspace(w: &WebviewWindow) -> Res<()> {
    let app = w.app_handle();
    let Some(target) = app.get_webview_window("main").and_then(|main| main.current_monitor().ok().flatten())
    else {
        return Ok(());
    };
    if w.is_minimized().map_err(|error| error.to_string())? {
        w.unminimize().map_err(|error| error.to_string())?;
    }
    let target = monitor_info(&target);
    let placement = target.placement(&app.state::<AppState>().settings.lock().unwrap().layouts);
    apply_overlay_placement(w, placement)
}

fn apply_overlay_placement(w: &WebviewWindow, placement: layout::Placement<'_>) -> Res<()> {
    let mon = placement.monitor;
    let frame = placement.layout;
    let pos = PhysicalPosition::new(frame.x, frame.y);
    let size = PhysicalSize::new(frame.w, frame.h);
    // AppKit positions its windows in desktop points. Converting using the target's scale
    // avoids interpreting its coordinates with the old screen's Retina scale during a move.
    #[cfg(target_os = "macos")]
    let (pos, size) = (pos.to_logical::<f64>(mon.scale), size.to_logical::<f64>(mon.scale));
    let minimum = tauri::LogicalSize::new(
        f64::from(layout::MIN_W).min(f64::from(mon.w) / mon.scale),
        f64::from(layout::MIN_H).min(f64::from(mon.h) / mon.scale),
    );
    w.set_min_size(Some(minimum)).map_err(|e| e.to_string())?;
    // On Windows the monitor transition may resize for DPI. Move first, then apply the target size.
    #[cfg(not(target_os = "macos"))]
    w.set_position(pos).map_err(|e| e.to_string())?;
    w.set_size(size).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    w.set_position(pos).map_err(|e| e.to_string())?;
    store_layout(w.app_handle(), &mon.key, frame);
    emit_prefs(w.app_handle(), frame);
    Ok(())
}

/// The overlay's starting prefs, which the overlay window asks for as it mounts.
#[tauri::command]
fn overlay_prefs(app: AppHandle) -> OverlayPrefs {
    let compact = current_layout(&app).is_some_and(|(_, layout)| layout.compact);
    build_prefs(&app, compact)
}

/// Both window sliders and the opacity hotkeys update this shared preference.
#[tauri::command]
fn set_overlay_opacity(app: AppHandle, value: f64) {
    app.state::<AppState>()
        .update_settings(|settings| settings.window_opacity = Some(layout::clamp_opacity(value)));
    emit_window_prefs(&app);
}

/// The overlay's compact toggle: remember the view for the monitor it is on.
#[tauri::command]
fn set_overlay_view(app: AppHandle, compact: bool) {
    let Some((key, mut l)) = current_layout(&app) else { return };
    l.compact = compact;
    store_layout(&app, &key, l);
}

/// The overlay's click-through button (turning it on; the off switch is a hotkey).
#[tauri::command]
fn set_click_through(app: AppHandle, on: bool) -> Res<()> {
    apply_click_through(&app, on)
}

/// Both windows stay above other applications, remembered between runs.
#[tauri::command]
fn set_overlay_on_top(app: AppHandle, on: bool) -> Res<()> {
    let previous = app.state::<AppState>().settings.lock().unwrap().overlay_on_top;
    workspace_window::update_both(previous, on, true, |label, value| {
        let Some(window) = app.get_webview_window(label) else { return Ok(()) };
        if label == "main" {
            workspace_window::apply_on_top(&window, value)
        } else {
            window.set_always_on_top(value).map_err(|error| error.to_string())
        }
    })?;
    app.state::<AppState>().update_settings(|s| s.overlay_on_top = on);
    if let Some(viewer) = app.get_webview_window(screen_return_window::LABEL)
        && let Err(error) = screen_return_window::sync_on_top(&viewer)
    {
        tracing::warn!("Could not apply Always on top to the private viewer: {error}");
    }
    emit_window_prefs(&app);
    Ok(())
}
/// The overlay's "All settings…": bring the main window forward on its Settings screen.
#[tauri::command]
fn open_main_settings(app: AppHandle, destination: Option<String>) -> Res<()> {
    let w = app.get_webview_window("main").ok_or("no main window")?;
    stealth::show(&w)?;
    let _ = w.unminimize();
    let _ = w.set_focus();
    let destination = destination.as_deref().filter(|value| *value == "local-project");
    let _ = app.emit_to("main", OPEN_SETTINGS_EVENT, destination);
    Ok(())
}

/// The idle overlay's power button returns to setup. During a live call, opening the main
/// screen leaves its overlay in place; only an actual terminal stop hides live controls.
#[tauri::command]
async fn open_main_call(app: AppHandle) -> Res<()> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let main_app = app.clone();
    app.run_on_main_thread(move || {
        let active = {
            let state = main_app.state::<AppState>();
            state.engine.lock().unwrap().is_some() || state.seat.lock().unwrap().is_some()
        };
        let result = if active { call_window::show_main(&main_app) } else { call_window::stopped(&main_app) };
        let _ = send.send(result);
    })
    .map_err(|error| error.to_string())?;
    receive.await.map_err(|_| "main window operation was interrupted".to_string())?
}

/// The app's log file, emptied once it passes 2 MB so it never grows without bound.
/// `None` off Windows or when the folder cannot be written; logs then go to stderr.
fn open_log_file() -> Option<std::fs::File> {
    let dir =
        std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("com.copilot.desktop").join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("desktop.log");
    let too_big = std::fs::metadata(&path).is_ok_and(|m| m.len() > 2 * 1024 * 1024);
    std::fs::OpenOptions::new().create(true).append(!too_big).write(true).truncate(too_big).open(path).ok()
}

/// The overlay's "Quit": close the whole app.
#[tauri::command]
async fn quit_app(app: AppHandle) -> Res<()> {
    shutdown::quit(&app).await
}

#[cfg(windows)]
mod windows_audio_launch;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    if windows_audio_launch::prepare() {
        return;
    }
    #[cfg(not(mobile))]
    if work_connector::workspace_tools::run_if_requested() {
        return;
    }
    let filter = || tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    // The installed app has no console, so its warnings go to a file a teammate can send:
    // %LOCALAPPDATA%\com.copilot.desktop\logs\desktop.log, beside updates.log.
    match open_log_file() {
        Some(file) => tracing_subscriber::fmt()
            .with_env_filter(filter())
            .with_ansi(false)
            .with_writer(std::sync::Mutex::new(file))
            .init(),
        None => tracing_subscriber::fmt().with_env_filter(filter()).init(),
    }
    tracing::info!("starting on Windows build {}", stealth::build_number());
    // One app per computer (2026-10-29: two copies on one computer ran two sessions on the
    // same microphone and speakers, under two profiles). A second launch brings the running
    // app's window forward instead.
    let builder = tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        #[cfg(windows)]
        if session_feedback::activation(app, &args) {
            return;
        }
        if session_notifications::is_quiet(app) && args.get(1).is_some_and(|arg| arg == "--calendar-reminder")
        {
            return;
        }
        calendar_reminders::handle_launch(app, &args);
        background::second_instance(app, &args);
    }));
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_window_menu::build).on_menu_event(macos_window_menu::handle);
    #[cfg(windows)]
    let builder = builder.plugin(native_helpers::init());
    #[cfg(feature = "release")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .register_asynchronous_uri_scheme_protocol("recording", recording_playback::handle)
        // Closing the main window quits the app. Otherwise the hidden overlay window kept the
        // process alive with no window to show, and a second launch had nothing to bring forward.
        .on_page_load(|webview, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Started {
                return;
            }
            if webview.label() == "overlay" {
                recording_audio::interrupt(webview.app_handle());
            }
            if webview.label() == "main" {
                session_notifications::main_reloaded(webview.app_handle());
            }
            if matches!(webview.label(), "main" | "overlay")
                && let Some(window) = webview.get_webview_window(webview.label())
            {
                let _ = click_through::set_click_through_regions(window, Vec::new(), 0.0, 0.0);
            }
        })
        .on_window_event(|window, event| {
            if background::on_window_event(window, event) {
                return;
            }
            compact_window::on_window_event(window, event);
            #[cfg(feature = "release")]
            if matches!(window.label(), "main" | "overlay") && matches!(event, WindowEvent::Focused(true)) {
                release::updater::foreground(window.app_handle());
            }
            if window.label() == "main" && matches!(event, WindowEvent::Focused(true)) {
                work_connector::resumed(window.app_handle());
            }
            if window.label() == "overlay" && matches!(event, WindowEvent::Destroyed) {
                recording_audio::interrupt(window.app_handle());
            }
            if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
                // A guest's control ends with the app: nothing they held stays pressed.
                remote::end();
                window.app_handle().exit(0);
            }
            // Re-read native affinity after old Windows reattaches WebView2 on focus.
            // Reconcile OFF as well; only bounded screenshot captures temporarily override it.
            if matches!(event, WindowEvent::Focused(true)) && stealth::capture_needs_repeat() {
                stealth::refresh(window.app_handle());
            }
        })
        .plugin(tauri_plugin_opener::init())
        .manage(local_recording::RecordingStore::default())
        .manage(project_chat_history::ChatStore::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    // Find which action this key is bound to now, then run it.
                    let action = app
                        .state::<AppState>()
                        .overlay
                        .shortcuts
                        .lock()
                        .unwrap()
                        .iter()
                        .find(|(sc, _)| sc == shortcut)
                        .map(|(_, a)| *a);
                    if let Some(action) = action {
                        dispatch(app, action);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            let settings_path = dir.join("settings.json");
            let mut settings = Settings::load(&settings_path);
            if let Some(release) = release::config() {
                settings.pin_to_release(release);
            }
            let version = app.package_info().version.to_string();
            let journal = Journal::new(app.path().app_log_dir()?.join("updates.log"));
            // After an update's restart: the "Updated to" note, or a log line that it did not take.
            let after = release::schedule::after_start(
                settings.last_version.as_deref(),
                settings.pending_update.as_deref(),
                &version,
            );
            let updated = match &after {
                AfterStart::Updated { from } => {
                    let from = from.as_deref().unwrap_or("an older version");
                    journal.write(&format!("updated to {version} (from {from})"));
                    true
                }
                AfterStart::DidNotTake { version: wanted } => {
                    journal.write(&format!("the update to {wanted} did not complete; still on {version}"));
                    false
                }
                AfterStart::Nothing => false,
            };
            if release::config().is_some() {
                journal.write(&format!("started {version}"));
            }
            settings.last_version = Some(version.clone());
            settings.pending_update = None;
            if let Err(e) = settings.save(&settings_path) {
                tracing::warn!("could not save settings: {e}");
            }
            let needs_auth_config = release::config().is_some();
            let overlay_on_top = settings.overlay_on_top;
            // Production retains its com.copilot.desktop Keychain service. Independently
            // identified app bundles must never read or create each other's credentials.
            let native = Arc::new(OsSecretStore::new(&app.config().identifier));
            #[cfg(windows)]
            let project_store: Arc<dyn work_connector::ProjectStorage> =
                Arc::new(work_connector::windows_store::WindowsProjectStore::new(native.clone()));
            #[cfg(not(any(windows, target_os = "macos")))]
            let project_store: Arc<dyn work_connector::ProjectStorage> = native.clone();
            let secrets: Arc<dyn SecretStore> = native;
            #[cfg(target_os = "macos")]
            let secrets: Arc<dyn SecretStore> = Arc::new(copilot_client::auth::RecoverableLoginStore::new(
                secrets,
                dir.join("login-recovery"),
            ));
            // Versions before live transcription recorded the user's audio for an upload after
            // the call; the gateway no longer takes those, so what is left goes, with its key.
            let leftover = app.path().app_local_data_dir()?.join("me-audio");
            if leftover.exists() {
                let secrets = secrets.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = std::fs::remove_dir_all(leftover);
                    let _ = secrets.delete(OLD_RECORDING_KEY);
                });
            }
            support_reports::setup(app.path().app_local_data_dir()?.join("support-journal-v1"));
            app.manage(work_connector::WorkConnector::default());
            app.manage(work_connector::direct::LocalJobs::default());
            app.manage(workspace_window::WorkspaceWindowState::default());
            let data_cache = DataCache::new(app.path().app_cache_dir()?.join("data-v1"), secrets.clone());
            #[cfg(target_os = "macos")]
            let project_store: Arc<dyn work_connector::ProjectStorage> =
                Arc::new(work_connector::mac_store::MacProjectStore::new(
                    app.path().app_local_data_dir()?.join("project-grants-v3"),
                    secrets.clone(),
                ));
            app.manage(AppState {
                project_store,
                settings: Mutex::new(settings),
                settings_path,
                dev_tokens: Arc::new(DevTokenProvider::new(secrets.clone())),
                oauth: Mutex::new(None),
                email: Mutex::new(None),
                career_os: Mutex::new(None),
                handle: app.handle().clone(),
                secrets,
                data_cache,
                startup_credits: Default::default(),
                pending_revocations: Default::default(),
                engine: Mutex::new(None),
                audio_preferences: Mutex::new(()),
                live_audio: Mutex::new(None),
                seat: Mutex::new(None),
                history: Arc::new(Mutex::new(History::default())),
                event_delivery: Arc::new(OrderedDelivery::default()),
                client: format!("desktop-{version}"),
                started: Instant::now(),
                activity: Mutex::new(Activity::default()),
                gate: Gate::default(),
                overlay: OverlayState::default(),
                server_host: Mutex::new(None),
                server_start: tokio::sync::Mutex::new(()),
                shots: Mutex::new(Vec::new()),
                sent_shots: Mutex::new(std::collections::VecDeque::new()),
            });
            #[cfg(feature = "release")]
            app.manage(release::updater::Updates::new(journal, updated.then(|| version.clone())));
            #[cfg(not(feature = "release"))]
            let _ = (updated, journal);
            app.manage(shutdown::QuitState::default());
            #[cfg(feature = "release")]
            release::updater::start(app.handle());
            app.manage(session_notifications::QuietState::default());
            work_connector::restore(app.handle().clone());
            background::setup(app.handle())?;
            calendar_reminders::setup(app.handle());
            #[cfg(windows)]
            if let Err(error) = session_feedback::setup(app.handle()) {
                tracing::warn!("Session feedback unavailable: {error}");
            }
            register_hotkeys(app.handle());
            // Passive startup checks never wake the VM. Foreground data reads and sign-in
            // still wake it when they need an online response.
            if !background::background_start_requested() {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    // A release build learns its stage's sign-in settings at once, so a sign-in kept
                    // in the Credential Manager (from an earlier install) works without a new one.
                    if needs_auth_config {
                        let state = handle.state::<AppState>();
                        let api_url = state.settings.lock().unwrap().cloud_api_url.clone();
                        let fetched = match state.fill_url(&handle, &api_url, false).await {
                            Ok(api_url) => oauth::fetch_auth_config(&api_url).await,
                            Err(e) => Err(copilot_client::auth::AuthError::NotSignedIn(e)),
                        };
                        match fetched {
                            Ok(cfg) => {
                                state.keep_auth_config(&cfg);
                                // The settings screen may have loaded before this answered.
                                let _ = handle.emit(SETTINGS_EVENT, ());
                            }
                            Err(e) => tracing::info!("sign-in settings not fetched at startup: {e}"),
                        }
                    }
                    if let Ok(api) = handle.state::<AppState>().api(&handle, false).await
                        && let Err(e) = api.get("/me").await
                    {
                        tracing::info!("GET /me at startup: {}", api_error(&handle, e));
                    }
                });
            }
            // Transparent so the opacity setting can make the overlay see-through to the window
            // underneath (the panel paints its own translucent background in styles.css).
            let overlay =
                WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html#overlay".into()))
                    .title("CoRuby overlay")
                    .inner_size(layout::DEFAULT_W as f64, layout::DEFAULT_H as f64)
                    .min_inner_size(320.0, 240.0)
                    .always_on_top(overlay_on_top)
                    .decorations(false)
                    .skip_taskbar(true)
                    .transparent(true)
                    .visible(false)
                    .additional_browser_args(BROWSER_ARGS)
                    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
                    .build()?;
            if let Some(main) = app.get_webview_window("main") {
                workspace_window::apply_on_top(&main, overlay_on_top)?;
            }
            window_drag::setup(app.handle())?;
            window_visibility::setup(app.handle())?;
            // Save the overlay's frame per monitor as it is dragged or resized (debounced).
            let handle = app.handle().clone();
            overlay.on_window_event(move |event| {
                if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
                    schedule_remember(&handle);
                }
            });
            // Reopen where it was last left, recovering onto a monitor that still exists.
            place_overlay(app.handle());
            // Guest seats' voice runs in the main window (src/voice.ts): its microphone,
            // asked for only while a guest talks, needs no WebView2 prompt.
            if let Some(main) = app.get_webview_window("main") {
                voice::allow_microphone(&main);
                if let Err(error) = workspace_window::fit_initial_window(&main) {
                    tracing::warn!("Initial workspace size: {error}");
                }
            }
            // Both windows exist now. A saved stealth choice excludes them from capture.
            // The overlay stays hidden here, so applying stealth does not paint it.
            program_name::cleanup_previous();
            let (on, name) = {
                let state = app.state::<AppState>();
                let settings = state.settings.lock().unwrap();
                (settings.stealth, settings.display_name.clone())
            };
            let name = stealth::normalize_display_name(&name)
                .unwrap_or_else(|_| stealth::DEFAULT_DISPLAY_NAME.to_string());
            tracing::info!(
                "version {}, stealth {}",
                app.package_info().version,
                if on { "on" } else { "off" }
            );
            stealth::apply(app.handle(), on, &name);
            // Size the initially hidden workspace before presenting it. Background launches
            // remain hidden; normal launches use the existing capture-aware show path.
            if !background::background_start_requested()
                && let Some(main) = app.get_webview_window("main")
                && let Err(error) = stealth::show(&main)
            {
                tracing::warn!("Show workspace: {error}");
            }
            // Task Manager reads the program file, not the window title. Write the saved name
            // now; it shows up the next time this program starts.
            if let Err(e) = program_name::install(&name) {
                tracing::warn!("task manager name: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            support_reports::record_ui_diagnostic,
            support_reports::send_support_report,
            work_connector::work_connector_status,
            work_connector::work_connector_statuses,
            work_connector::work_connector_local,
            work_connector::work_connector_locals,
            work_connector::direct::work_connector_local_ask,
            work_connector::direct::work_connector_local_get,
            work_connector::direct::work_connector_local_decide,
            agent_hub::agent_hub_state,
            agent_hub::agent_hub_choose,
            agent_hub::agent_hub_save,
            agent_hub::agent_hub_remove,
            agent_hub::agent_hub_default,
            agent_hub::agent_hub_behavior,
            agent_hub::catalog::agent_hub_catalog,
            agent_hub::catalog::agent_hub_install,
            agent_hub::catalog::agent_hub_open_guide,
            agent_mcp::agent_mcp_list,
            agent_mcp::agent_mcp_save,
            work_connector::work_connector_choose_project,
            work_connector::work_connector_open_project_folder,
            work_connector::work_connector_enable,
            work_connector::work_connector_update_settings,
            work_connector::work_connector_set_access,
            work_connector::work_connector_allow_agent_switching,
            work_connector::work_connector_disable,
            open_xruby_website,
            open_xruby_account,
            open_calendar_authorization,
            calendar_meeting::open_calendar_meeting_url,
            calendar_meeting::open_calendar_invitation_url,
            calendar_meeting::open_application_posting,
            calendar_reminders::sync_calendar_interview_reminders,
            calendar_reminders::take_calendar_reminder_action,
            session_notifications::session_notification_quiet,
            session_notifications::set_mock_notification_quiet,
            session_notifications::test_windows_notification,
            session_feedback::pending_session_feedback,
            session_feedback::choose_session_feedback,
            session_feedback::dismiss_session_feedback,
            background::background_start_pending,
            background::background_status,
            background::background_detection_status,
            background::background_hushed_devices,
            background::background_hushed_connect,
            background::background_suggestion,
            background::background_respond,
            background::background_take_accepted,
            background::background_request_permissions,
            background::background_native_activity,
            background::background_set_preferences,
            compact_window::set_compact_window_shape,
            compact_window::resize_compact_window,
            window_drag::start_window_drag,
            window_drag::start_window_resize,
            workspace_window::window_prefs,
            workspace_window::set_window_opacity,
            workspace_window::set_window_on_top,
            workspace_window::set_window_click_through,
            click_through::set_click_through_regions,
            workspace_window::screen_control_prompt,
            get_settings,
            save_settings,
            audio_preferences::set_audio_preference,
            live_audio::live_audio_status,
            live_audio::control_live_answer,
            live_audio::set_reading_hotkeys,
            live_audio::live_narration_voices,
            live_audio::speak_live_answer,
            live_audio::stop_live_answer,
            live_audio::open_helper_audio,
            live_audio::helper_audio_chunk,
            live_audio::close_helper_audio,
            stealth::capture_exclusion_status,
            list_devices,
            get_audio_permissions,
            open_audio_privacy_settings,
            audio_check,
            api_call,
            wake_server,
            upload_document,
            upload_company_file,
            delete_account,
            discover_sign_in,
            sign_in,
            email_sign_in_start,
            email_sign_in_verify,
            career_os_sign_in,
            career_os_complete,
            sign_out,
            set_profile,
            start_session,
            end_session,
            end_other_session,
            open_session,
            end_live_session,
            force_question,
            coding_add_shot,
            coding_attach_image,
            coding_solve,
            coding_remove_shot,
            coding_shots,
            coding_sent_shots,
            set_coding_prefs,
            respond,
            expand_answer,
            send_feedback,
            set_mode,
            set_answer_style,
            set_spoken_language,
            snapshot,
            live_status,
            seat_join,
            seat_leave,
            seat_note,
            ask_note,
            set_sharing,
            voice_devices,
            project_chat_history::project_chat_preference,
            project_chat_history::project_chat_set_preference,
            project_chat_history::project_chat_save,
            project_chat_history::project_chat_list,
            project_chat_history::project_chat_groups,
            project_chat_history::project_chat_delete,
            local_recording::recording_begin,
            local_recording::recording_append,
            local_recording::recording_finish,
            local_recording::recording_abort,
            local_recording::recording_list,
            local_recording::recording_open,
            local_recording::recording_reveal,
            local_recording::recording_open_folder,
            local_recording::recording_delete,
            recording_audio::recording_audio_start,
            recording_audio::recording_audio_read,
            recording_audio::recording_audio_stop,
            screen_return_window::open_screen_return_window,
            native_screen::native_screen_sources,
            native_screen::native_screen_thumbnail,
            native_screen::native_recording_monitor,
            native_screen::native_screen_start,
            native_screen::native_screen_frame,
            native_screen::native_recording_frame,
            native_screen::native_screen_stop,
            native_screen::native_screen_quality,
            remote_monitors,
            remote_begin,
            remote_input,
            remote_end,
            show_overlay,
            minimize_overlay,
            overlay_prefs,
            set_overlay_opacity,
            set_overlay_view,
            set_click_through,
            set_overlay_on_top,
            open_main_settings,
            open_main_call,
            quit_app,
            update_status,
            install_update,
            check_updates,
            note_activity,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    #[cfg(target_os = "macos")]
    app.run(|handle, event| {
        // Finder and the Dock reopen the running process without launching a second executable.
        // A suggestion window can be visible while the workspace is hidden.
        if matches!(event, tauri::RunEvent::Reopen { .. })
            && let Err(error) = background::open(handle)
        {
            tracing::warn!("Could not reopen CoRuby: {error}");
        }
    });
    #[cfg(not(target_os = "macos"))]
    app.run(|_, _| {});
}

// --- Guest seats' voice (voice.rs; the audio itself is src/voice.ts) ---------------------------

/// The output devices, each with what Windows says it is and whether it is the call's own.
#[tauri::command]
async fn voice_devices(state: State<'_, AppState>) -> Res<Vec<voice::VoiceDevice>> {
    let call = state.settings.lock().unwrap().output_device.clone();
    tauri::async_runtime::spawn_blocking(move || voice::devices(call.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

// --- Guest seats' remote input (remote.rs; the decisions are in src/screen.ts) ---------------

/// The monitors, to match the shared picture to one.
#[tauri::command]
fn remote_monitors() -> Vec<remote::Monitor> {
    remote::monitors()
}

/// A guest begins controlling the shared monitor `target`.
#[tauri::command]
fn remote_begin(target: remote::Rect) -> Res<()> {
    remote::begin(target)
}

/// The controlling guest's events, carried out on that monitor. Err when no one controls.
/// Async so it runs on a worker thread: a plain command waits its turn on the UI thread,
/// behind the windows' own work, which the guest feels as lag. SendInput works from any thread.
#[tauri::command]
async fn remote_input(events: Vec<remote::Input>) -> Res<()> {
    remote::input(&events)
}

/// Control ends: everything the guest held is let go.
#[tauri::command]
fn remote_end() {
    remote::end();
}

#[cfg(test)]
mod tests {
    use super::percent_decode;

    #[test]
    fn host_live_events_replay_the_launch_workspace_only_on_this_device() {
        use super::{ConnectionState, History, UiEvent, WorkspaceRequestScope, local_session_event};
        use serde_json::json;
        let live = UiEvent::Connection {
            state: ConnectionState::Live { session_id: uuid::Uuid::now_v7(), resumed: true },
        };
        let workspace = WorkspaceRequestScope { account_scope: "41".into(), profile: Some("eng".into()) };
        let mut history = History::default();
        history.push(local_session_event(&live, Some(&workspace)).unwrap());
        assert_eq!(
            history.snapshot().0[0]["event"]["workspace"],
            json!({"accountScope":"41","profile":"eng"})
        );
        assert!(local_session_event(&live, None).unwrap().get("workspace").is_none());
        let other = UiEvent::Connection { state: ConnectionState::Connecting { attempt: 0 } };
        assert!(local_session_event(&other, Some(&workspace)).unwrap().get("workspace").is_none());
    }

    #[test]
    fn microphone_only_is_an_explicit_exclusive_session_capture_choice() {
        use super::{OpenRequest, StartRequest, session_audio_source};
        use serde_json::json;
        let mut start = json!({"mode":"meeting","platform":"zoom","store_transcript":true});
        let mut open = json!({"mode":"meeting","platform":"zoom","session_id":uuid::Uuid::now_v7(),
            "next_frame":[9,3],"me_audio":true,"elapsed_ms":1500});
        // Persisted windows from older versions can still send the retired picker flag.
        // The ordinary call accepts it without changing its source or showing a chooser.
        start["choose_audio_source"] = true.into();
        open["choose_audio_source"] = true.into();
        for enabled in [false, true] {
            if enabled {
                start["microphone_only"] = true.into();
                open["microphone_only"] = true.into();
            }
            let start: StartRequest = serde_json::from_value(start.clone()).unwrap();
            let open: OpenRequest = serde_json::from_value(open.clone()).unwrap();
            assert_eq!((start.microphone_only, open.microphone_only), (enabled, enabled));
            assert!(!start.no_call && !open.no_call);
        }
        assert!(session_audio_source(None, None, true, true, Default::default()).is_err());
        assert!(
            !session_audio_source(None, None, false, false, Default::default()).unwrap().microphone_only()
        );
        let requested = session_audio_source(None, None, false, true, Default::default());
        #[cfg(target_os = "macos")]
        assert!(requested.unwrap().microphone_only());
        #[cfg(not(target_os = "macos"))]
        assert!(requested.is_err());
    }

    #[test]
    fn support_questions_leave_workspace_data_untouched() {
        use super::is_workspace_mutation;

        assert!(!is_workspace_mutation("POST", "/support/ask"));
        assert!(!is_workspace_mutation("post", "/support/ask?lang=en"));
        for route in ["/support/messages", "/support/conversations", "/support/typing"] {
            assert!(!is_workspace_mutation("POST", route));
        }
        assert!(!is_workspace_mutation("GET", "/applications"));
        assert!(is_workspace_mutation("POST", "/applications"));
        assert!(is_workspace_mutation("PATCH", "/applications/example"));
        assert!(is_workspace_mutation("DELETE", "/applications/example"));
    }

    #[test]
    fn profile_scoped_edits_require_the_same_login_and_selected_profile() {
        use super::check_request_scope;
        let theirs = Some("another-profile");
        assert!(check_request_scope(Some(4), 4, theirs, Some(theirs)).is_ok());
        assert!(check_request_scope(Some(5), 4, theirs, Some(theirs)).is_err());
        assert!(check_request_scope(None, 4, theirs, Some(theirs)).is_err());
        assert!(check_request_scope(Some(4), 4, None, Some(theirs)).is_err());
        assert!(check_request_scope(Some(4), 4, theirs, Some(None)).is_err());
        assert!(check_request_scope(Some(4), 4, None, Some(None)).is_ok());
        assert!(check_request_scope(Some(4), 4, theirs, None).is_ok());
    }

    #[tokio::test]
    async fn revocation_waits_for_all_local_changes_and_published_settings() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::oneshot;

        let login = super::startup_credits::StartupCredits::default();
        let store = copilot_client::auth::MemorySecretStore::default();
        let pending = super::PendingRevocations::default();
        login.begin_change(&store);
        let final_revision = login.begin_change(&store);
        let (done, mut result) = oneshot::channel();
        let published = Arc::new(AtomicBool::new(false));
        let seen = published.clone();
        let removed = (Some("removed token".into()), Err(super::AuthError::Store("local write".into())));
        assert!(
            pending
                .queue(removed, |token| async move {
                    let _ = done.send((token, seen.load(Ordering::SeqCst)));
                })
                .is_err()
        );
        pending.finish_change(&login, |_| panic!("another local login change is pending"));
        assert!(matches!(result.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        pending.finish_change(&login, |revision| {
            assert_eq!(revision, final_revision);
            published.store(true, Ordering::SeqCst);
        });
        assert_eq!(
            tokio::time::timeout(super::Duration::from_secs(2), result).await.unwrap().unwrap(),
            ("removed token".into(), true)
        );
    }

    #[test]
    fn every_window_opens_webview2_with_the_same_flags() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = &conf["app"]["windows"][0];
        assert_eq!(main["label"], "main");
        assert_eq!(main["additionalBrowserArgs"], super::BROWSER_ARGS);
    }

    #[test]
    fn file_names_are_uri_decoded() {
        assert_eq!(percent_decode("R%C3%A9sum%C3%A9%20Alex.pdf"), "Résumé Alex.pdf");
        assert_eq!(percent_decode("plain.md"), "plain.md");
        assert_eq!(percent_decode("bad%zz.txt"), "bad%zz.txt");
    }
}
