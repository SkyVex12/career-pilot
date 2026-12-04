//! Only the main workspace can act on a completed host session's unanswered feedback prompt.
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use tauri::Manager;
use tauri::WebviewWindow;
use uuid::Uuid;

use crate::Res;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::{Session, activation, clear, notifications_resumed, offer, setup, silence_banner};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Rating {
    Yes,
    Partially,
    No,
}

#[derive(Clone, Copy)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) enum Action {
    Pending,
    Choose(Rating),
    Dismiss,
}

async fn act(window: WebviewWindow, session: Uuid, action: Action) -> Res<bool> {
    if window.label() != "main" {
        return Err("Manage session feedback from the main workspace.".into());
    }
    #[cfg(windows)]
    {
        windows::act(window.app_handle(), windows::Target::Session(session), action).await
    }
    #[cfg(not(windows))]
    {
        let _ = (session, action);
        Ok(false)
    }
}

#[tauri::command]
pub(crate) async fn pending_session_feedback(window: WebviewWindow, session_id: Uuid) -> Res<bool> {
    act(window, session_id, Action::Pending).await
}

#[tauri::command]
pub(crate) async fn choose_session_feedback(
    window: WebviewWindow,
    session_id: Uuid,
    rating: Rating,
) -> Res<bool> {
    act(window, session_id, Action::Choose(rating)).await
}

#[tauri::command]
pub(crate) async fn dismiss_session_feedback(window: WebviewWindow, session_id: Uuid) -> Res<bool> {
    act(window, session_id, Action::Dismiss).await
}
