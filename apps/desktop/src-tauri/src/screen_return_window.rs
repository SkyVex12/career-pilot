//! Only this top-level window presents the private helper track. The capture guard
//! is installed before the compositor can present any of its contents.
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const LABEL: &str = "screen-return";

#[tauri::command]
pub async fn open_screen_return_window(
    app: AppHandle,
    window: WebviewWindow,
    width: Option<u32>,
) -> Result<(), String> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Open the private viewer from the host workspace.".into());
    }
    // Serialize a click in the overlay with one in the workspace.
    static OPEN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = OPEN.lock().await;
    let width = match width {
        None => 640,
        Some(width @ (480 | 640 | 960)) => width,
        Some(_) => return Err("Choose an available viewer size.".into()),
    };
    let requested = f64::from(width);
    // Retire the Windows surface before reserving a larger or smaller mask.
    #[cfg(windows)]
    if let Some(previous) = app.get_webview_window(LABEL) {
        let current = previous
            .inner_size()
            .map_err(|e| e.to_string())?
            .to_logical::<f64>(previous.scale_factor().map_err(|e| e.to_string())?);
        if (current.width - requested).abs() > 1.0 {
            previous.destroy().map_err(|e| e.to_string())?;
            for _ in 0..40 {
                if app.get_webview_window(LABEL).is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            if app.get_webview_window(LABEL).is_some() {
                return Err("The previous private viewer is still closing. Try again.".into());
            }
        }
    }
    let viewer = match app.get_webview_window(LABEL) {
        Some(viewer) => viewer,
        None => WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html#screen-return".into()))
            .title("Assistant’s screen")
            .inner_size(requested, requested * 9.0 / 16.0 + 72.0)
            .min_inner_size(320.0, 220.0)
            .center()
            .visible(false)
            .decorations(cfg!(target_os = "macos"))
            .resizable(cfg!(target_os = "macos"))
            .minimizable(false)
            .maximizable(false)
            .shadow(false)
            .skip_taskbar(true)
            .content_protected(true)
            .always_on_top(true)
            .additional_browser_args(super::BROWSER_ARGS)
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
            .build()
            .map_err(|error| error.to_string())?,
    };
    protect(&viewer, true).await
}

/// A hidden webview can mount before its first native show. Acknowledge the
/// capture guard on the UI thread before either showing the window or minting its token.
pub async fn protect(viewer: &WebviewWindow, show: bool) -> Result<(), String> {
    if viewer.label() != LABEL {
        return Err("Open the protected viewer to watch the assistant's screen.".into());
    }
    let (send, done) = tokio::sync::oneshot::channel();
    let presentation = viewer.clone();
    viewer
        .run_on_main_thread(move || {
            let outcome = super::native_screen::protect_return_viewer(&presentation).and_then(|()| {
                if show {
                    presentation.show().map_err(|e| e.to_string())?;
                    presentation.set_focus().map_err(|e| e.to_string())?;
                }
                Ok(())
            });
            if outcome.is_err() {
                let _ = presentation.destroy();
            }
            let _ = send.send(outcome);
        })
        .map_err(|error| error.to_string())?;
    done.await.map_err(|_| "The private screen viewer closed.".to_string())?
}
