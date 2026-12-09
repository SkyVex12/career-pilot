//! Explicitly requested support reports. Never attach general logs or serialize an application error.
mod journal;
mod model;
#[cfg(test)]
mod tests;
use crate::{AppState, Res};
use copilot_client::api::ApiError;
pub(crate) use journal::Recorder;
use journal::Reports;
#[cfg(feature = "release")]
pub(crate) use model::Updater;
pub(crate) use model::{Agent, Audio, Code, Network, Project, Session};
use model::{Event, ExceptionClass, Ui};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::OnceLock};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use uuid::Uuid;

const MAX_EVENTS: usize = 32;
const ACCOUNT_CHANGED: &str =
    "Your sign-in changed. Open Support again to send a report for the current account.";
const EVENT: &str = "copilot://support-report";
static REPORTS: OnceLock<Reports> = OnceLock::new();

pub fn setup(root: PathBuf) {
    if REPORTS.set(Reports::new(root)).is_err() {
        return;
    }
    copilot_client::auth::observe_login_rotations(|previous, next| {
        if let Some(manager) = REPORTS.get() {
            manager.rotate(previous, next);
        }
    });
    let prior = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(manager) = REPORTS.get() {
            manager.try_panic();
        }
        prior(info);
    }));
    #[cfg(target_os = "macos")]
    copilot_client::audio::capture::set_support_recorder(|| {
        let owner = recorder();
        Box::new(move |stage, domain, code, mic, screen| {
            use model::{Domain, Mic};
            let stage = match stage {
                1 => Audio::DiscoveryFailed,
                2 => Audio::StreamConfigurationFailed,
                3 => Audio::StreamStartFailed,
                4 => Audio::StreamStopped,
                5 => Audio::MicrophoneDenied,
                _ => return,
            };
            let mut event = Event::new(Code::Audio(stage));
            if domain != 0 {
                event.native_domain = Some(match domain {
                    1 => Domain::Screencapturekit,
                    2 => Domain::Osstatus,
                    3 => Domain::Cocoa,
                    4 => Domain::Posix,
                    5 => Domain::Authorization,
                    _ => Domain::Other,
                });
                event.native_code = Some(code);
            }
            event.mic_authorization = Some(match mic {
                0 => Mic::NotDetermined,
                1 => Mic::Restricted,
                2 => Mic::Denied,
                3 => Mic::Granted,
                _ => Mic::Unknown,
            });
            event.screen_preflight = Some(screen);
            owner.event(event);
        })
    });
}
pub fn bind(rev: Option<u64>, origin: &str, login: Option<&str>) {
    if let Some(reports) = REPORTS.get() {
        reports.bind(rev, origin, login);
    }
}
pub fn recorder() -> Recorder {
    REPORTS.get().map(Reports::recorder).unwrap_or_default()
}

pub(crate) fn recorder_for_revision(revision: u64) -> Recorder {
    REPORTS.get().map(|reports| reports.recorder_for_revision(revision)).unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn record_ui_diagnostic(
    window: WebviewWindow,
    kind: Ui,
    line: Option<u32>,
    column: Option<u32>,
    exception_class: Option<ExceptionClass>,
) {
    let app = window.app_handle().clone();
    let event = Event::ui(kind, window.label(), line, column, exception_class);
    let Some(expected) = app.state::<AppState>().startup_credits.active_revision() else { return };
    // An error may precede the first settings render. Resolve only the same existing login using
    // noninteractive metadata. Never wake the server, refresh credentials or start capture.
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let Some(manager) = REPORTS.get() else { return };
        let owner = state.startup_credits.with_login(|scope| {
            if scope != Some(expected) {
                return None;
            }
            if manager.scoped(expected).is_none() {
                let login = state.tokens().ok()?.stored_login_id()?;
                let settings = state.settings.lock().unwrap();
                manager.bind(scope, settings.active_urls().1, Some(&login));
            }
            manager.scoped(expected).map(|_| manager.recorder())
        });
        if let Some(owner) = owner {
            owner.event(event);
        }
    })
    .await;
}

#[derive(Clone, Serialize)]
pub(crate) struct Receipt {
    pub report_id: Uuid,
    pub submission_id: Uuid,
    pub account_scope: String,
}
#[derive(Deserialize)]
struct Ack {
    report_id: Uuid,
}
#[derive(Clone, Serialize)]
struct Progress<'a> {
    submission_id: Uuid,
    account_scope: &'a str,
    phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    report_id: Option<Uuid>,
}
fn message(err: ApiError) -> String {
    match err {
        ApiError::Unauthorized | ApiError::Auth(_) => "Sign in again to send this report.".into(),
        ApiError::Network(_) => "Couldn’t reach support. Check your connection and retry.".into(),
        ApiError::Status { status: 429, .. } => {
            "Too many reports were sent recently. Wait a moment and retry.".into()
        }
        ApiError::Status { status: 400 | 413 | 422, .. } => {
            "The support service could not accept this diagnostic format. Check for an app update.".into()
        }
        ApiError::Outdated { .. } => "Update CoRuby to send this report.".into(),
        _ => "The support service could not confirm delivery. Retry to send the same report.".into(),
    }
}

#[tauri::command]
pub(crate) async fn send_support_report(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    account_scope: String,
) -> Res<Receipt> {
    if window.label() != "main" {
        return Err("Open Support in the workspace to send a report.".into());
    }
    let rev = account_scope.parse::<u64>().map_err(|_| ACCOUNT_CHANGED.to_owned())?;
    let check_login = || {
        if state.startup_credits.active_revision() == Some(rev) {
            Ok(())
        } else {
            Err(ACCOUNT_CHANGED.to_owned())
        }
    };
    check_login()?;
    let account = REPORTS.get().and_then(|r| r.scoped(rev)).ok_or("Sign in to send a support report.")?;
    let _sending = account.sending.try_lock().map_err(|_| "A support report is already being sent.")?;
    let version = app.package_info().version.to_string();
    let journal = account.clone();
    let snapshot = tauri::async_runtime::spawn_blocking(move || journal.prepare(version))
        .await
        .map_err(|_| "Couldn’t prepare the support report.")?
        .map_err(|_| "Couldn’t save the diagnostic report on this device.")?;
    let submission_id = snapshot.submission_id;
    let progress = |phase, report_id| {
        let _ = app.emit_to(
            "main",
            EVENT,
            Progress { submission_id, account_scope: &account_scope, phase, report_id },
        );
    };
    progress("preparing", None);
    let deliver = async {
        check_login()?;
        // The authenticated API client itself pins the login revision when obtaining/refreshing the token.
        let api = state
            .api(&app, true)
            .await
            .map_err(|_| "Couldn’t connect to support. Check your sign-in and connection.")?
            .with_profile(None);
        check_login()?;
        let body = serde_json::to_value(snapshot).map_err(|_| "Couldn’t prepare the support report.")?;
        progress("uploading", None);
        let response = api.post("/support/reports", &body).await.map_err(message)?;
        let ack: Ack = serde_json::from_value(response)
            .map_err(|_| "Support did not return a report ID. Retry to confirm delivery.")?;
        if ack.report_id.is_nil() {
            return Err("Support did not return a report ID. Retry to confirm delivery.".to_owned());
        }
        // A failure to clear this file is safe: the backend returns the same report ID on retry.
        let journal = account.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || journal.acknowledge(submission_id)).await;
        check_login()?;
        Ok(ack.report_id)
    }
    .await;
    match deliver {
        Ok(report_id) => {
            progress("sent", Some(report_id));
            Ok(Receipt { report_id, submission_id, account_scope })
        }
        Err(error) => {
            progress("failed", None);
            Err(error)
        }
    }
}
