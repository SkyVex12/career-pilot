//! Presentation policy shared by session startup, Windows scheduling and the workspace.
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::Res;
#[cfg(windows)]
mod notification_test;

#[derive(Default)]
struct Sessions {
    native: usize,
    mock: Option<String>,
}

impl Sessions {
    fn quiet(&self) -> bool {
        self.native > 0 || self.mock.is_some()
    }

    fn update(&mut self, apply: impl FnOnce(&mut Self)) -> bool {
        let was_quiet = self.quiet();
        apply(self);
        was_quiet != self.quiet()
    }

    fn set_mock(&mut self, id: String, active: bool) -> bool {
        self.update(|sessions| {
            if active {
                sessions.mock = Some(id);
            } else if sessions.mock.as_ref() == Some(&id) {
                sessions.mock = None;
            }
        })
    }
}

#[derive(Default)]
pub(crate) struct QuietState(Mutex<Sessions>);

pub(crate) fn is_quiet(app: &AppHandle) -> bool {
    app.try_state::<QuietState>().is_some_and(|s| s.0.lock().unwrap().quiet())
}

#[cfg(windows)]
pub(crate) fn notifications_blocked(app: &AppHandle) -> bool {
    is_quiet(app) || crate::background::suggestions_paused(app)
}

#[tauri::command]
pub(crate) fn session_notification_quiet(app: AppHandle) -> bool {
    is_quiet(&app)
}

fn publish(app: &AppHandle) {
    let _ = app.emit("copilot://session-notification-quiet", is_quiet(app));
}

fn reconcile(app: &AppHandle) {
    // Windows owns previously scheduled reminders; withdraw them before cosmetic cleanup.
    if let Err(error) = crate::calendar_reminders::sync_session_quiet(app) {
        tracing::warn!("Could not synchronize session reminders: {error}");
    }
    if is_quiet(app) {
        crate::background::silence_session_suggestions(app);
        #[cfg(windows)]
        {
            crate::session_feedback::silence_banner(app);
            if let Err(error) = notification_test::withdraw(app) {
                tracing::debug!("Could not withdraw notification test: {error}");
            }
        }
    }
    #[cfg(windows)]
    if !notifications_blocked(app) {
        crate::session_feedback::notifications_resumed(app);
    }
}

async fn reconcile_before_start(app: &AppHandle) {
    let app = app.clone();
    let worker = tauri::async_runtime::spawn_blocking(move || reconcile(&app));
    // The shared quiet flag is already in force. A stalled Windows shell can finish cleanup
    // in the background without holding the microphone or the session startup gate indefinitely.
    match tokio::time::timeout(std::time::Duration::from_secs(3), worker).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!("Session notification worker failed: {error}"),
        Err(_) => tracing::warn!("Windows notification cleanup continues in the background"),
    }
}

fn reconcile_after_change(app: &AppHandle) {
    publish(app);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || reconcile(&app));
}

/// Held across connection attempts, reconnects and teardown. Failed starts release on return.
pub(crate) struct SessionLease(AppHandle);

impl SessionLease {
    pub(crate) async fn begin(app: &AppHandle) -> Self {
        let changed = app.state::<QuietState>().0.lock().unwrap().update(|s| s.native += 1);
        let lease = Self(app.clone());
        if changed {
            publish(app);
        }
        // Another entry may still be removing previously scheduled Windows reminders.
        reconcile_before_start(app).await;
        lease
    }
}

impl Drop for SessionLease {
    fn drop(&mut self) {
        let changed = self.0.state::<QuietState>().0.lock().unwrap().update(|s| s.native -= 1);
        if changed {
            reconcile_after_change(&self.0);
        }
    }
}

#[tauri::command]
pub(crate) async fn set_mock_notification_quiet(
    window: WebviewWindow,
    session_id: String,
    active: bool,
) -> Res<()> {
    if window.label() != "main" || session_id.is_empty() || session_id.len() > 256 {
        return Err("Manage mock interview notifications from the main workspace.".into());
    }
    let app = window.app_handle();
    let changed = app.state::<QuietState>().0.lock().unwrap().set_mock(session_id, active);
    if active {
        if changed {
            publish(app);
        }
        reconcile_before_start(app).await;
    } else if changed {
        reconcile_after_change(app);
    }
    Ok(())
}

// The renderer owns mock audio. Reloading it leaves native host and guest sessions running.
pub(crate) fn main_reloaded(app: &AppHandle) {
    if app.try_state::<QuietState>().is_some_and(|s| s.0.lock().unwrap().update(|s| s.mock = None)) {
        reconcile_after_change(app);
    }
}

#[tauri::command]
pub(crate) async fn test_windows_notification(window: WebviewWindow) -> Res<()> {
    if window.label() != "main" {
        return Err("Test notifications from Settings.".into());
    }
    #[cfg(windows)]
    {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || notification_test::show(&app))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    Err("This test is available on Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::Sessions;

    #[test]
    fn stays_quiet_until_host_guest_and_current_mock_have_all_ended() {
        let mut sessions = Sessions::default();
        assert!(sessions.update(|s| s.native += 1));
        assert!(!sessions.update(|s| s.native += 1));
        assert!(!sessions.set_mock("first".into(), true));
        assert!(!sessions.set_mock("next".into(), true));
        assert!(!sessions.set_mock("first".into(), false));
        assert!(!sessions.update(|s| s.native -= 1));
        assert!(!sessions.update(|s| s.native -= 1));
        assert!(sessions.quiet());
        assert!(sessions.set_mock("next".into(), false));
        assert!(!sessions.set_mock("next".into(), false));
        assert!(!sessions.quiet());
    }

    #[test]
    fn renderer_reload_cannot_release_native_session() {
        let mut sessions = Sessions::default();
        sessions.set_mock("mock".into(), true);
        sessions.update(|s| s.native += 1);
        assert!(!sessions.update(|s| s.mock = None));
        assert!(sessions.quiet());
        assert!(sessions.update(|s| s.native -= 1));
    }
}
