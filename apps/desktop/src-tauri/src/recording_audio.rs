use super::local_recording::RecordingStore;
use super::{AppState, Engine};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, WebviewWindow, ipc::Response};
use uuid::Uuid;

pub(crate) fn interrupt(app: &AppHandle) {
    if let Some(store) = app.try_state::<RecordingStore>() {
        store.interrupt();
    }
    if let Some(state) = app.try_state::<AppState>()
        && let Ok(engine) = state.engine()
    {
        engine.recording_audio.interrupt();
    }
}

fn live(window: &WebviewWindow, state: &AppState, session_id: Uuid) -> Result<Arc<Engine>, String> {
    if window.label() != "overlay" {
        return Err("Open the call overlay to record.".into());
    }
    let engine = state.engine()?;
    if engine.session_id() != Some(session_id) || !engine.captures_audio() {
        return Err("The selected live call is no longer capturing audio.".into());
    }
    Ok(engine)
}

#[tauri::command]
pub fn recording_audio_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    store: State<'_, RecordingStore>,
    session_id: Uuid,
    id: Uuid,
) -> Result<(), String> {
    let engine = live(&window, &state, session_id)?;
    if !store.owns(session_id, id) {
        return Err("This local recording is no longer active.".into());
    }
    engine.recording_audio.start(id)?;
    if !store.owns(session_id, id) {
        engine.recording_audio.stop(id);
        return Err("The recording was interrupted before audio capture began.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn recording_audio_read(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: Uuid,
    id: Uuid,
    wait: bool,
) -> Result<Response, String> {
    if wait {
        // Webviews throttle timers in hidden windows. Pace these reads on the native clock.
        tokio::time::sleep(std::time::Duration::from_millis(45)).await;
    }
    live(&window, &state, session_id)?.recording_audio.read(id).map(Response::new)
}

#[tauri::command]
pub fn recording_audio_stop(window: WebviewWindow, state: State<'_, AppState>, session_id: Uuid, id: Uuid) {
    if let Ok(engine) = live(&window, &state, session_id) {
        engine.recording_audio.stop(id);
    }
}
