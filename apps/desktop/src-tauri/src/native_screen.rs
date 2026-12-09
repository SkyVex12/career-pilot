//! Native desktop screen video, bridged to a canvas MediaStream for the LiveKit room.
//! Only the newest frame is retained; stopped/reloaded webviews cannot leave capture running.
use serde::Serialize;
#[derive(Serialize)]
pub struct Source {
    id: u32,
    kind: &'static str,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    monitor_id: Option<String>,
}
const MAX_JPEG: usize = 8_000_000;
const HEADER_BYTES: usize = 24;

/// Little-endian header, followed by a single JPEG. Empty means no newer frame.
/// Both duration fields use the producer's own clock. No wall-clock synchronization is needed.
fn frame_packet(
    sequence: u64,
    width: u32,
    height: u32,
    capture_us: u32,
    age_us: u32,
    jpeg: &[u8],
) -> Result<Vec<u8>, String> {
    if jpeg.is_empty() || jpeg.len() > MAX_JPEG || width == 0 || height == 0 {
        return Err("Invalid or oversized screen frame.".into());
    }
    let mut packet = Vec::with_capacity(HEADER_BYTES + jpeg.len());
    packet.extend_from_slice(&sequence.to_le_bytes());
    for value in [width, height, capture_us, age_us] {
        packet.extend_from_slice(&value.to_le_bytes());
    }
    packet.extend_from_slice(jpeg);
    Ok(packet)
}

fn micros(elapsed: std::time::Duration) -> u32 {
    elapsed.as_micros().min(u32::MAX as u128) as u32
}

#[cfg(test)]
mod share_packet_tests {
    use super::*;

    #[test]
    fn binary_frame_preserves_bytes_and_clock_units() {
        let jpeg = [0xff, 0xd8, 0xff, 0xd9];
        let packet = frame_packet(513, 1920, 1080, 2_500, 4_000, &jpeg).unwrap();
        assert_eq!(packet.len(), HEADER_BYTES + jpeg.len());
        assert_eq!(u64::from_le_bytes(packet[..8].try_into().unwrap()), 513);
        let (fields, remainder) = packet[8..HEADER_BYTES].as_chunks::<4>();
        assert!(remainder.is_empty());
        let numbers: Vec<_> = fields.iter().copied().map(u32::from_le_bytes).collect();
        assert_eq!(numbers, [1920, 1080, 2_500, 4_000]);
        assert_eq!(packet[HEADER_BYTES..], jpeg);
        assert!(frame_packet(1, 1920, 1080, 0, 0, &[]).is_err());
    }
}

/// Call on the GUI thread after placement and before permitting private video to render.
pub(crate) fn protect_return_viewer(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "screen-return" {
        return Err("A private viewer requires its own window.".into());
    }
    #[cfg(windows)]
    return privacy::protect(window);
    #[cfg(target_os = "macos")]
    return crate::stealth::prepare_private_viewer(window);
    #[cfg(not(any(windows, target_os = "macos")))]
    Err("Private screen viewing is unavailable on this platform.".into())
}

#[cfg(windows)]
#[path = "native_screen_privacy_windows.rs"]
mod privacy;

#[tauri::command]
pub async fn native_screen_sources(displays_only: Option<bool>) -> Result<Vec<Source>, String> {
    #[cfg(any(windows, target_os = "macos"))]
    return tauri::async_runtime::spawn_blocking(move || native::sources(displays_only.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = displays_only;
        Err("Native screen capture is unavailable on this platform.".into())
    }
}
#[tauri::command]
pub async fn native_screen_thumbnail(
    window: tauri::WebviewWindow,
    id: u32,
    kind: String,
) -> Result<tauri::ipc::Response, String> {
    if !matches!(window.label(), "main" | "overlay") || !matches!(kind.as_str(), "window" | "monitor") {
        return Err("Preview unavailable for this source.".into());
    }
    #[cfg(any(windows, target_os = "macos"))]
    {
        // A dismissed picker can still have a snapshot finishing in the OS.
        static SNAPSHOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
        let permit = SNAPSHOTS.try_acquire().map_err(|_| "Preview capture is busy.".to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            native::source_preview(&kind, id).map(tauri::ipc::Response::new)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = id;
        Err("Native screen capture is unavailable on this platform.".into())
    }
}

#[tauri::command]
pub async fn native_recording_monitor(window: tauri::WebviewWindow) -> Result<u32, String> {
    if window.label() != "overlay" {
        return Err("Start recording from the overlay.".into());
    }
    #[cfg(any(windows, target_os = "macos"))]
    return tauri::async_runtime::spawn_blocking(move || native::overlay_monitor(&window))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(any(windows, target_os = "macos")))]
    Err("Native screen capture is unavailable on this platform.".into())
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapturePurpose {
    Sharing,
    Recording,
}

// Recording traffic stays binary through the Tauri bridge. No data URL or JSON string per frame.
#[cfg(any(windows, target_os = "macos"))]
fn recording_packet(
    sequence: u64,
    width: u32,
    height: u32,
    pixels: &[u8],
    after: u64,
    error: Option<&str>,
) -> Result<Vec<u8>, String> {
    if let Some(error) = error {
        return Err(error.to_owned());
    }
    if sequence <= after {
        return Ok(Vec::new());
    }
    let mut packet = Vec::with_capacity(16 + pixels.len());
    packet.extend_from_slice(&sequence.to_le_bytes());
    packet.extend_from_slice(&width.to_le_bytes());
    packet.extend_from_slice(&height.to_le_bytes());
    packet.extend_from_slice(pixels);
    Ok(packet)
}

#[tauri::command]
pub fn native_recording_frame(
    window: tauri::WebviewWindow,
    token: u64,
    after: u64,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(any(windows, target_os = "macos"))]
    return native::recording_frame(window.label(), token, after).map(tauri::ipc::Response::new);
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (window, token, after);
        Err("Native screen capture is unavailable on this platform.".into())
    }
}

#[tauri::command]
pub async fn native_screen_start(
    window: tauri::WebviewWindow,
    id: u32,
    kind: String,
    purpose: Option<CapturePurpose>,
    view_only: Option<bool>,
) -> Result<u64, String> {
    let purpose = purpose.unwrap_or(CapturePurpose::Sharing);
    let view_only = purpose == CapturePurpose::Sharing && view_only.unwrap_or(false);
    if purpose == CapturePurpose::Recording && window.label() != "overlay" {
        return Err("Start recording from the overlay.".into());
    }
    #[cfg(any(windows, target_os = "macos"))]
    return tauri::async_runtime::spawn_blocking(move || {
        native::start(window.label().to_owned(), id, kind, purpose, view_only)
    })
    .await
    .map_err(|e| e.to_string())?;
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (window, id, kind, purpose, view_only);
        Err("Native screen capture is unavailable on this platform.".into())
    }
}
#[tauri::command]
pub async fn native_screen_frame(
    window: tauri::WebviewWindow,
    token: u64,
    after: u64,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(any(windows, target_os = "macos"))]
    return native::frame(window.label(), token, after).map(tauri::ipc::Response::new);
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (window, token, after);
        Err("Native screen capture is unavailable on this platform.".into())
    }
}
#[tauri::command]
pub async fn native_screen_stop(window: tauri::WebviewWindow, token: u64) -> Result<(), String> {
    #[cfg(any(windows, target_os = "macos"))]
    return tauri::async_runtime::spawn_blocking(move || native::stop(Some(window.label()), token))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (window, token);
        Ok(())
    }
}

#[tauri::command]
pub async fn native_screen_quality(
    window: tauri::WebviewWindow,
    token: u64,
    height: u32,
    fps: Option<u32>,
) -> Result<(), String> {
    if ![720, 1080, 1440, 2160].contains(&height) {
        return Err("Unsupported screen resolution.".into());
    }
    if fps.is_some_and(|rate| !(1..=30).contains(&rate)) {
        return Err("Unsupported screen frame rate.".into());
    }
    #[cfg(any(windows, target_os = "macos"))]
    return tauri::async_runtime::spawn_blocking(move || native::quality(window.label(), token, height, fps))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (window, token, fps);
        Err("Native screen capture is unavailable on this platform.".into())
    }
}

#[cfg(windows)]
#[path = "native_screen_windows.rs"]
mod native;

#[cfg(windows)]
pub(crate) use native::{capture_shot_monitor, capture_shot_window};

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use std::{
        ffi::{CStr, c_char, c_void},
        sync::{
            Mutex,
            atomic::{AtomicU64, Ordering},
        },
        time::{Duration, Instant},
    };
    unsafe extern "C" {
        fn copilot_screen_start(
            id: u32,
            window: bool,
            recording: bool,
            token: u64,
            frame: extern "C" fn(u64, *const u8, usize, u32, u32, u32, u32),
            error: extern "C" fn(u64, *const c_char),
        ) -> *mut c_void;
        fn copilot_window_display_id(handle: *mut c_void) -> u32;
        fn copilot_screen_stop(handle: *mut c_void);
        fn copilot_screen_quality(handle: *mut c_void, height: u32, fps: u32) -> bool;
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    struct Running {
        handle: usize,
        token: u64,
        owner: String,
        last_read: Instant,
        purpose: CapturePurpose,
        view_only: bool,
    }
    struct Latest {
        token: u64,
        max_bytes: usize,
        sequence: u64,
        width: u32,
        height: u32,
        capture_us: u32,
        frame_age_us: u32,
        received: Instant,
        data: Vec<u8>,
        error: Option<String>,
    }
    static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
    static LATEST: Mutex<Option<Latest>> = Mutex::new(None);
    static NEXT: AtomicU64 = AtomicU64::new(1);
    extern "C" fn received(
        token: u64,
        data: *const u8,
        len: usize,
        width: u32,
        height: u32,
        capture_us: u32,
        frame_age_us: u32,
    ) {
        let Ok(mut latest) = LATEST.lock() else {
            return;
        };
        if let Some(value) = latest.as_mut().filter(|v| v.token == token) {
            if data.is_null() || len == 0 || len > value.max_bytes {
                value.error = Some("Invalid or oversized screen frame.".into());
                return;
            }
            // SAFETY: the bridge holds NSData alive for this callback and supplies its byte length.
            value.data = unsafe { std::slice::from_raw_parts(data, len) }.to_vec();
            value.width = width;
            value.height = height;
            value.received = Instant::now();
            value.capture_us = capture_us;
            value.frame_age_us = frame_age_us;
            value.sequence += 1;
        }
    }
    extern "C" fn failed(token: u64, error: *const c_char) {
        if error.is_null() {
            return;
        }
        let Ok(mut latest) = LATEST.lock() else {
            return;
        };
        if let Some(value) = latest.as_mut().filter(|v| v.token == token) {
            value.error = Some(unsafe { CStr::from_ptr(error) }.to_string_lossy().into_owned());
        }
    }
    pub fn overlay_monitor(window: &tauri::WebviewWindow) -> Result<u32, String> {
        let (sender, receiver) = std::sync::mpsc::channel();
        window
            .with_webview(move |webview| {
                // SAFETY: with_webview borrows the live NSWindow on AppKit's main thread.
                let display = unsafe { copilot_window_display_id(webview.ns_window()) };
                let _ = sender.send(display);
            })
            .map_err(|error| error.to_string())?;
        let display = receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "Could not locate the overlay window on a display.")?;
        if display == 0 {
            Err("The overlay window is not attached to a display.".into())
        } else {
            Ok(display)
        }
    }

    pub fn source_preview(kind: &str, id: u32) -> Result<Vec<u8>, String> {
        let window = match kind {
            "window" => true,
            "monitor" => false,
            _ => return Err("Unknown capture source.".into()),
        };
        // Listing sources already requests access. Loading several previews must not prompt again.
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err("Screen Recording permission is required to preview a source.".into());
        }
        super::mac_snapshot(id, window, true)
    }

    pub fn sources(displays_only: bool) -> Result<Vec<Source>, String> {
        if !unsafe { CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() } {
            return Err("Allow CoRuby in System Settings > Privacy & Security > Screen Recording, then reopen the app.".into());
        }
        let mut sources: Vec<Source> = crate::remote_macos::monitors()
            .into_iter()
            .enumerate()
            .filter_map(|(index, m)| {
                Some(Source {
                    id: m.id.parse().ok()?,
                    kind: "monitor",
                    monitor_id: Some(m.id.clone()),
                    title: format!(
                        "Display {}{} · {} × {}",
                        index + 1,
                        if m.primary { " (Main)" } else { "" },
                        m.rect.w,
                        m.rect.h
                    ),
                })
            })
            .collect();
        if displays_only {
            return Ok(sources);
        }
        for w in xcap::Window::all().map_err(|e| e.to_string())? {
            if !w.pid().is_ok_and(|pid| pid != std::process::id()) || w.is_minimized().unwrap_or(true) {
                continue;
            }
            if let (Ok(id), Ok(title)) = (w.id(), w.title()) {
                if !title.is_empty() {
                    sources.push(Source { id, kind: "window", title, monitor_id: None });
                }
            }
        }
        Ok(sources)
    }
    pub fn start(
        owner: String,
        id: u32,
        kind: String,
        purpose: CapturePurpose,
        view_only: bool,
    ) -> Result<u64, String> {
        if kind != "window" && kind != "monitor" {
            return Err("Unknown capture source.".into());
        }
        let mut running = RUNNING.lock().unwrap();
        if running.is_some() {
            return Err("A screen share or recording is already using screen capture. Stop it before choosing another source.".into());
        }
        let token = NEXT.fetch_add(1, Ordering::Relaxed);
        *LATEST.lock().unwrap() = Some(Latest {
            token,
            max_bytes: if purpose == CapturePurpose::Recording { 32_000_000 } else { MAX_JPEG },
            sequence: 0,
            width: 0,
            height: 0,
            capture_us: 0,
            frame_age_us: 0,
            received: Instant::now(),
            data: vec![],
            error: None,
        });
        let handle = unsafe {
            copilot_screen_start(
                id,
                kind == "window",
                purpose == CapturePurpose::Recording,
                token,
                received,
                failed,
            )
        };
        if handle.is_null() {
            let error = LATEST
                .lock()
                .unwrap()
                .take()
                .and_then(|v| v.error)
                .unwrap_or("Could not start screen capture.".into());
            return Err(error);
        }
        *running = Some(Running {
            handle: handle as usize,
            token,
            owner,
            purpose,
            view_only,
            last_read: Instant::now(),
        });
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(2));
                let expired = {
                    let running = RUNNING.lock().unwrap();
                    match running.as_ref().filter(|v| v.token == token) {
                        Some(v) => v.last_read.elapsed() > Duration::from_secs(10),
                        None => return,
                    }
                };
                if expired {
                    let _ = stop(None, token);
                    return;
                }
            }
        });
        Ok(token)
    }
    pub fn frame(owner: &str, token: u64, after: u64) -> Result<Vec<u8>, String> {
        let mut running = RUNNING.lock().unwrap();
        let running = running
            .as_mut()
            .filter(|r| r.token == token && r.owner == owner && r.purpose == CapturePurpose::Sharing)
            .ok_or("Screen sharing has stopped.")?;
        running.last_read = Instant::now();
        let mut latest = LATEST.lock().unwrap();
        let Some(value) = latest.as_mut().filter(|v| v.token == token) else {
            return Err("Screen sharing has stopped.".into());
        };
        if let Some(error) = &value.error {
            return Err(error.clone());
        }
        if value.sequence <= after || value.data.is_empty() {
            return Ok(Vec::new());
        }
        let jpeg = std::mem::take(&mut value.data);
        let (seq, w, h, cost, age) = (
            value.sequence,
            value.width,
            value.height,
            value.capture_us,
            value.frame_age_us.saturating_add(micros(value.received.elapsed())),
        );
        drop(latest);
        frame_packet(seq, w, h, cost, age, &jpeg)
    }
    pub fn recording_frame(owner: &str, token: u64, after: u64) -> Result<Vec<u8>, String> {
        let mut active = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
        let active = active
            .as_mut()
            .filter(|r| r.owner == owner && r.token == token && r.purpose == CapturePurpose::Recording)
            .ok_or("Screen recording has stopped.")?;
        active.last_read = Instant::now();
        let latest = LATEST.lock().map_err(|_| "Screen frame is unavailable.")?;
        let value = latest.as_ref().filter(|v| v.token == token).ok_or("Screen recording has stopped.")?;
        recording_packet(
            value.sequence,
            value.width,
            value.height,
            &value.data,
            after,
            value.error.as_deref(),
        )
    }
    pub fn quality(owner: &str, token: u64, height: u32, fps: Option<u32>) -> Result<(), String> {
        let running = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
        let active = running
            .as_ref()
            .filter(|v| v.token == token && v.owner == owner && v.purpose == CapturePurpose::Sharing)
            .ok_or("Screen sharing has stopped.")?;
        if unsafe { copilot_screen_quality(active.handle as *mut c_void, height, fps.unwrap_or(0)) } {
            Ok(())
        } else {
            Err("Could not change screen capture resolution.".into())
        }
    }
    pub fn stop(owner: Option<&str>, token: u64) -> Result<(), String> {
        let mut running = RUNNING.lock().unwrap();
        if !running.as_ref().is_some_and(|r| r.token == token && owner.is_none_or(|o| o == r.owner)) {
            return Ok(());
        }
        let old = running.take().unwrap();
        *LATEST.lock().unwrap() = None;
        unsafe {
            copilot_screen_stop(old.handle as *mut c_void);
        }
        if !old.view_only {
            crate::remote::end();
        }
        Ok(())
    }

    #[cfg(test)]
    mod preview_tests {
        use super::*;

        #[test]
        fn rejects_an_unknown_preview_source_before_checking_permissions() {
            assert!(source_preview("desktop", 1).unwrap_err().contains("Unknown capture source"));
        }

        #[test]
        #[ignore = "requires a physical display and an existing macOS Screen Recording grant"]
        fn selected_display_returns_a_bounded_jpeg() {
            assert!(unsafe { CGPreflightScreenCaptureAccess() }, "Grant Screen Recording before this test");
            let display = sources(true).unwrap().into_iter().find(|item| item.kind == "monitor").unwrap();
            let data = source_preview(display.kind, display.id).unwrap();
            assert_eq!(image::guess_format(&data).unwrap(), image::ImageFormat::Jpeg);
            let preview = image::load_from_memory(&data).unwrap();
            assert!((1..=320).contains(&preview.width()));
            assert!((1..=180).contains(&preview.height()));
            assert!(source_preview("window", u32::MAX).is_err());
        }
    }
}

#[cfg(target_os = "macos")]
pub fn capture_window(id: u32) -> Result<image::RgbaImage, String> {
    image::load_from_memory(&mac_snapshot(id, true, false)?)
        .map(|image| image.into_rgba8())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn mac_snapshot(id: u32, window: bool, preview: bool) -> Result<Vec<u8>, String> {
    use std::ffi::{CStr, c_char, c_void};
    unsafe extern "C" {
        fn copilot_source_snapshot(
            id: u32,
            window: bool,
            preview: bool,
            context: *mut c_void,
            callback: extern "C" fn(*mut c_void, *const u8, usize, *const c_char),
        );
    }
    extern "C" fn receive(context: *mut c_void, bytes: *const u8, len: usize, error: *const c_char) {
        // SAFETY: the bridge calls once on this worker before returning, while result is live.
        // Its async Apple completions never retain this context. Bytes live for the call.
        unsafe {
            let result = &mut *(context as *mut Result<Vec<u8>, String>);
            *result = if !error.is_null() {
                Err(CStr::from_ptr(error).to_string_lossy().into_owned())
            } else if bytes.is_null() || len == 0 || len > 32_000_000 {
                Err("Invalid screenshot data.".into())
            } else {
                Ok(std::slice::from_raw_parts(bytes, len).to_vec())
            };
        }
    }
    let mut result: Result<Vec<u8>, String> = Err("No screenshot arrived.".into());
    unsafe {
        copilot_source_snapshot(id, window, preview, &mut result as *mut _ as *mut c_void, receive);
    }
    result
}

#[cfg(all(test, any(windows, target_os = "macos")))]
mod packet_tests {
    use super::*;

    #[test]
    fn sends_only_new_recording_frames_with_little_endian_metadata() {
        let frame = recording_packet(0x100000042, 2560, 1440, &[0xff, 0xd8], 0, None).unwrap();
        assert_eq!(&frame[..8], &0x100000042u64.to_le_bytes());
        assert_eq!(&frame[8..12], &2560u32.to_le_bytes());
        assert_eq!(&frame[12..16], &1440u32.to_le_bytes());
        assert_eq!(&frame[16..], &[0xff, 0xd8]);
        assert!(recording_packet(8, 2560, 1440, &[123], 8, None).unwrap().is_empty());
        assert_eq!(
            recording_packet(8, 2560, 1440, &[123], 8, Some("Display disconnected")).unwrap_err(),
            "Display disconnected"
        );
    }
}
