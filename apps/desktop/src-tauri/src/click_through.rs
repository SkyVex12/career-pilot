//! Route input to controls or the application underneath using each WebView's measured layout.

use serde::Deserialize;
use std::{cell::RefCell, sync::mpsc, time::Duration};
use tauri::WebviewWindow;

use crate::Res;

#[derive(Deserialize)]
pub(crate) struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

struct Layout {
    width: f64,
    height: f64,
    regions: Vec<Region>,
}

impl Layout {
    fn contains(&self, x: f64, y: f64, width: u32, height: u32) -> bool {
        if width == 0 || height == 0 || self.regions.is_empty() {
            return true;
        }
        if x < 0.0 || y < 0.0 || x >= f64::from(width) || y >= f64::from(height) {
            return false;
        }
        let x = x * self.width / f64::from(width);
        let y = y * self.height / f64::from(height);
        self.regions.iter().any(|r| x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)
    }
}

#[derive(Default)]
struct Target {
    enabled: bool,
    generation: u64,
    ignoring: Option<bool>,
    layout: Option<Layout>,
}

// All reads, writes, native flag changes and timer callbacks run on the Tauri window thread.
thread_local! {
    static TARGETS: RefCell<[Target; 2]> = RefCell::new(Default::default());
}

fn index(window: &WebviewWindow) -> Res<usize> {
    match window.label() {
        "main" => Ok(0),
        "overlay" => Ok(1),
        _ => Err("These controls belong to the workspace or overlay.".into()),
    }
}

fn on_ui(window: &WebviewWindow, work: impl FnOnce(&WebviewWindow) -> Res<()> + Send + 'static) -> Res<()> {
    let target = window.clone();
    let (send, receive) = mpsc::channel();
    // Tauri's Wry dispatcher executes immediately when called from the window thread.
    window
        .run_on_main_thread(move || {
            let _ = send.send(work(&target));
        })
        .map_err(|e| e.to_string())?;
    receive.recv().map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn owns_mouse_capture(window: &WebviewWindow) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GUITHREADINFO, GetGUIThreadInfo, IsChild};
    let Ok(hwnd) = window.hwnd() else { return false };
    let mut info =
        GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    unsafe {
        GetGUIThreadInfo(0, &mut info).is_ok()
            && !info.hwndCapture.is_invalid()
            && (info.hwndCapture == hwnd || IsChild(hwnd, info.hwndCapture).as_bool())
    }
}

#[cfg(not(windows))]
fn owns_mouse_capture(_: &WebviewWindow) -> bool {
    false
}

fn pointer_in_client(window: &WebviewWindow) -> Option<(f64, f64)> {
    let cursor = window.cursor_position().ok()?;
    let origin = window.inner_position().ok()?;
    // Tao's Cocoa backend expresses the cursor in primary-screen physical pixels,
    // but the client origin in this window's display pixels. Normalize mixed-DPI setups.
    #[cfg(target_os = "macos")]
    let cursor = cursor
        .to_logical::<f64>(window.primary_monitor().ok()??.scale_factor())
        .to_physical::<f64>(window.scale_factor().ok()?);
    Some((cursor.x - f64::from(origin.x), cursor.y - f64::from(origin.y)))
}

fn refresh(window: &WebviewWindow, slot: usize) -> Res<Duration> {
    let (enabled, previous, measured) = TARGETS.with_borrow(|items| {
        let t = &items[slot];
        (t.enabled, t.ignoring, t.layout.as_ref().is_some_and(|v| !v.regions.is_empty()))
    });
    let visible =
        enabled && measured && window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true);
    // A new or reloading WebView, a missing window, or a failed geometry read stays interactive.
    let mut ignore = false;
    if visible {
        if let (Some((x, y)), Ok(size)) = (pointer_in_client(window), window.inner_size()) {
            ignore = TARGETS.with_borrow(|items| {
                items[slot]
                    .layout
                    .as_ref()
                    .is_some_and(|layout| !layout.contains(x, y, size.width, size.height))
            });
        }
        if ignore && previous == Some(false) && owns_mouse_capture(window) {
            ignore = false;
        }
    }
    if previous != Some(ignore) {
        // This uses the native transparent-window flag, which also passes input to other processes.
        window.set_ignore_cursor_events(ignore).map_err(|e| e.to_string())?;
        TARGETS.with_borrow_mut(|items| items[slot].ignoring = Some(ignore));
    }
    Ok(if visible { Duration::from_millis(12) } else { Duration::from_millis(150) })
}

fn track(window: WebviewWindow, slot: usize, generation: u64, mut delay: Duration) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(delay).await;
            let target = window.clone();
            let (send, receive) = tokio::sync::oneshot::channel();
            if window
                .run_on_main_thread(move || {
                    let active = TARGETS
                        .with_borrow(|items| items[slot].enabled && items[slot].generation == generation);
                    let next = active.then(|| refresh(&target, slot).unwrap_or(Duration::from_millis(150)));
                    let _ = send.send(next);
                })
                .is_err()
            {
                break;
            }
            let Ok(Some(next)) = receive.await else { break };
            delay = next;
        }
    });
}

pub(crate) fn apply(window: &WebviewWindow, enabled: bool) -> Res<()> {
    let slot = index(window)?;
    on_ui(window, move |window| {
        let start = TARGETS.with_borrow_mut(|items| {
            let t = &mut items[slot];
            let changed = t.enabled != enabled;
            if changed {
                t.generation = t.generation.wrapping_add(1);
            }
            t.enabled = enabled;
            if !enabled {
                t.ignoring = None;
            }
            (changed && enabled).then_some(t.generation)
        });
        let sampled = refresh(window, slot);
        if let Some(generation) = start {
            let delay = sampled.as_ref().copied().unwrap_or(Duration::from_millis(150));
            track(window.clone(), slot, generation, delay);
        }
        sampled.map(|_| ())
    })
}

#[tauri::command]
pub(crate) fn set_click_through_regions(
    window: WebviewWindow,
    regions: Vec<Region>,
    viewport_width: f64,
    viewport_height: f64,
) -> Res<()> {
    let slot = index(&window)?;
    if regions.len() > 128
        || !viewport_width.is_finite()
        || !viewport_height.is_finite()
        || (!regions.is_empty() && (viewport_width <= 0.0 || viewport_height <= 0.0))
        || regions.iter().any(|r| {
            !r.x.is_finite()
                || !r.y.is_finite()
                || !r.width.is_finite()
                || !r.height.is_finite()
                || r.width <= 0.0
                || r.height <= 0.0
        })
    {
        return Err("Invalid interactive region geometry.".into());
    }
    on_ui(&window, move |window| {
        let enabled = TARGETS.with_borrow_mut(|items| {
            let t = &mut items[slot];
            t.layout = Some(Layout { width: viewport_width, height: viewport_height, regions });
            t.enabled
        });
        if enabled {
            refresh(window, slot)?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_scaled_bar_and_open_menu_accept_clicks() {
        let layout = Layout {
            width: 500.0,
            height: 400.0,
            regions: vec![
                Region { x: 0.0, y: 0.0, width: 500.0, height: 40.0 },
                Region { x: 300.0, y: 48.0, width: 180.0, height: 140.0 },
            ],
        };
        assert!(layout.contains(999.0, 79.0, 1000, 800));
        assert!(!layout.contains(999.0, 80.0, 1000, 800));
        assert!(layout.contains(600.0, 96.0, 1000, 800));
        assert!(!layout.contains(960.0, 96.0, 1000, 800));
        assert!(!layout.contains(-1.0, 0.0, 1000, 800));
        assert!(!layout.contains(60.0, 350.0, 1000, 800));
        assert!(layout.contains(30.0, 40.0, 0, 0));
    }

    #[test]
    fn missing_renderer_layout_preserves_mouse_recovery() {
        let cleared = Layout { width: 0.0, height: 0.0, regions: Vec::new() };
        assert!(cleared.contains(12.0, 80.0, 700, 460));
    }
}
