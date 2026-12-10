//! Only this top-level window presents the private helper track. The capture guard
//! is installed before the compositor can present any of its contents.
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const LABEL: &str = "screen-return";

pub(crate) fn title(stealth: bool) -> &'static str {
    if cfg!(windows) && stealth { "" } else { "Assistant’s screen" }
}

#[tauri::command]
pub async fn open_screen_return_window(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Open the private viewer from the host workspace.".into());
    }
    // Serialize a click in the overlay with one in the workspace.
    static OPEN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = OPEN.lock().await;
    let (stealth, on_top) = {
        let state = app.state::<crate::AppState>();
        let settings = state.settings.lock().unwrap();
        (settings.stealth, settings.overlay_on_top)
    };
    let viewer = match app.get_webview_window(LABEL) {
        Some(viewer) => viewer,
        None => WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html#screen-return".into()))
            .title(title(stealth))
            .inner_size(640.0, 432.0)
            .min_inner_size(320.0, 220.0)
            .center()
            .visible(false)
            .decorations(true)
            .resizable(true)
            .skip_taskbar(stealth)
            .content_protected(stealth)
            .always_on_top(on_top)
            .additional_browser_args(super::BROWSER_ARGS)
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
            .build()
            .map_err(|error| error.to_string())?,
    };
    sync_on_top(&viewer)?;
    prepare(&viewer, Some(window)).await
}

pub(crate) fn sync_on_top(viewer: &WebviewWindow) -> Result<(), String> {
    let on = viewer.state::<crate::AppState>().settings.lock().unwrap().overlay_on_top;
    if viewer.is_always_on_top().map_err(|e| e.to_string())? != on {
        viewer.set_always_on_top(on).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// A hidden webview can mount before its first native show. Acknowledge the
/// capture guard on the UI thread before either showing the window or minting its token.
pub async fn protect(viewer: &WebviewWindow) -> Result<(), String> {
    prepare(viewer, None).await
}

async fn prepare(viewer: &WebviewWindow, opener: Option<WebviewWindow>) -> Result<(), String> {
    if viewer.label() != LABEL {
        return Err("Open the protected viewer to watch the assistant's screen.".into());
    }
    #[cfg(target_os = "macos")]
    let outcome = super::stealth::prepare_private_viewer(viewer, opener).await;
    #[cfg(not(target_os = "macos"))]
    let outcome = prepare_on_main_thread(viewer, opener).await;
    if outcome.is_err() {
        let _ = viewer.destroy();
    }
    outcome
}

#[cfg(not(target_os = "macos"))]
async fn prepare_on_main_thread(viewer: &WebviewWindow, opener: Option<WebviewWindow>) -> Result<(), String> {
    let (send, done) = tokio::sync::oneshot::channel();
    let presentation = viewer.clone();
    viewer
        .run_on_main_thread(move || {
            let outcome = super::native_screen::protect_return_viewer(&presentation).and_then(|()| {
                if opener.is_some() {
                    if presentation.is_minimized().map_err(|e| e.to_string())? {
                        presentation.unminimize().map_err(|e| e.to_string())?;
                    }
                    super::stealth::show(&presentation)?;
                    presentation.set_focus().map_err(|e| e.to_string())?;
                }
                Ok(())
            });
            let _ = send.send(outcome);
        })
        .map_err(|error| error.to_string())?;
    done.await.map_err(|_| "The private screen viewer closed.".to_string())?
}
