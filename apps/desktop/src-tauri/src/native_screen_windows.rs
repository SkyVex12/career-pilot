//! Windows capture uses Ruby's explicit source picker and stop controls, rather than a
//! second WebView2 sharing toolbar. Frames stay in memory and only the newest is retained.
use super::{CapturePurpose, Source, frame_packet, micros, privacy, recording_packet};
#[path = "recording_frame_windows.rs"]
mod recording_frame_encoder;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
};
use std::time::{Duration, Instant};
#[path = "native_screen_window_preview.rs"]
mod window_preview;

pub fn overlay_monitor(window: &tauri::WebviewWindow) -> Result<u32, String> {
    use windows::Win32::{
        Foundation::HWND,
        Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromWindow},
    };
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let monitor = unsafe { MonitorFromWindow(HWND(hwnd.0), MONITOR_DEFAULTTONEAREST) };
    if monitor.0.is_null() {
        return Err("The display containing the overlay is unavailable.".into());
    }
    // xcap::Monitor::id uses the same HMONITOR value on Windows.
    Ok(monitor.0 as u32)
}

fn display_title(name: &str, primary: bool, width: u32, height: u32) -> String {
    let label = name.strip_prefix(r"\\.\DISPLAY").map(|n| format!("Display {n}"));
    let primary = if primary { " (main)" } else { "" };
    format!("{}{primary} · {width} × {height}", label.as_deref().unwrap_or(name))
}

pub fn source_preview(kind: &str, id: u32) -> Result<Vec<u8>, String> {
    let capture = Capture::find(id, kind)?;
    let pixels = match &capture {
        Capture::Monitor(_) => capture.image(false)?,
        Capture::Window(_, _) => window_preview::snapshot(id).map_err(|e| e.to_string())?,
    };
    let rgb = image::DynamicImage::ImageRgba8(pixels).thumbnail(320, 180).to_rgb8();
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 78)
        .encode_image(&rgb)
        .map_err(|e| e.to_string())?;
    Ok(jpeg)
}

const LEASE: Duration = Duration::from_secs(10);
static NEXT: AtomicU64 = AtomicU64::new(1);
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

struct Running {
    token: u64,
    owner: String,
    last_read: Instant,
    last_frame: Arc<Mutex<Instant>>,
    cancel: Arc<AtomicBool>,
    latest: Arc<Mutex<Latest>>,
    height: Arc<AtomicU32>,
    purpose: CapturePurpose,
    fps: Arc<AtomicU32>,
    view_only: bool,
}
#[derive(Default)]
struct Latest {
    sequence: u64,
    width: u32,
    height: u32,
    captured: Option<Instant>,
    capture_us: u32,
    data: Vec<u8>,
    error: Option<String>,
}
impl Running {
    fn owns(&self, owner: &str, token: u64) -> bool {
        self.token == token && self.owner == owner
    }
    fn expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_read) > LEASE
            || self.last_frame.lock().map(|last| now.saturating_duration_since(*last) > LEASE).unwrap_or(true)
    }
}

/// The lease cannot depend on capture_image returning: PrintWindow may block in
/// another application's UI thread. This helper never takes the latest-frame lock.
fn expire_current(active: &mut Option<Running>, token: u64, now: Instant) -> bool {
    if !active.as_ref().is_some_and(|running| running.token == token && running.expired(now)) {
        return false;
    }
    if let Some(running) = active.take() {
        running.cancel.store(true, Ordering::Release);
    }
    true
}

fn watch_lease(token: u64) {
    loop {
        std::thread::sleep(Duration::from_secs(2));
        let Ok(mut active) = RUNNING.lock() else { return };
        if !active.as_ref().is_some_and(|running| running.token == token) {
            return;
        }
        let may_control = active.as_ref().is_some_and(|r| !r.view_only);
        if expire_current(&mut active, token, Instant::now()) {
            // Keep the registry locked until input is released so an old capture
            // cannot end a newer share's control after its lease has been replaced.
            if may_control {
                crate::remote::end();
            }
            return;
        }
    }
}

pub fn sources() -> Result<Vec<Source>, String> {
    let mut result = Vec::new();
    for monitor in xcap::Monitor::all().map_err(|e| e.to_string())? {
        let (Ok(id), Ok(name), Ok(width), Ok(height)) =
            (monitor.id(), monitor.name(), monitor.width(), monitor.height())
        else {
            continue;
        };
        let title = display_title(&name, monitor.is_primary().unwrap_or(false), width, height);
        result.push(Source { id, kind: "monitor", title, monitor_id: Some(name) });
    }
    for window in xcap::Window::all().map_err(|e| e.to_string())? {
        if !window.pid().is_ok_and(|pid| pid != std::process::id()) || window.is_minimized().unwrap_or(true) {
            continue;
        }
        if let (Ok(id), Ok(title)) = (window.id(), window.title())
            && !title.trim().is_empty()
        {
            result.push(Source { id, kind: "window", title, monitor_id: None });
        }
    }
    Ok(result)
}

enum Capture {
    Monitor(xcap::Monitor),
    Window(xcap::Window, u32),
}
impl Capture {
    fn find(id: u32, kind: &str) -> Result<Self, String> {
        match kind {
            "monitor" => xcap::Monitor::all()
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|m| m.id().ok() == Some(id))
                .map(Self::Monitor),
            "window" => xcap::Window::all().map_err(|e| e.to_string())?.into_iter().find_map(|w| {
                let pid = w.pid().ok()?;
                (w.id().ok() == Some(id)
                    && pid != 0
                    && pid != std::process::id()
                    && !w.is_minimized().unwrap_or(true)
                    && w.title().is_ok_and(|title| !title.trim().is_empty()))
                .then_some(Self::Window(w, pid))
            }),
            _ => return Err("Unknown capture source.".into()),
        }
        .ok_or_else(|| "That display or window is no longer available. Choose another source.".into())
    }
    fn bounds(&self) -> Option<privacy::Bounds> {
        let (x, y, width, height) = match self {
            Self::Monitor(m) => (m.x(), m.y(), m.width(), m.height()),
            Self::Window(w, _) => (w.x(), w.y(), w.width(), w.height()),
        };
        Some(privacy::Bounds { x: x.ok()?, y: y.ok()?, width: width.ok()?, height: height.ok()? })
    }

    fn image(&self, view_only: bool) -> Result<image::RgbaImage, String> {
        let before = privacy::snapshot(view_only);
        let geometry = before.as_ref().ok().filter(|m| !m.is_empty()).and_then(|_| self.bounds());
        let mut pixels = match self {
            Self::Monitor(m) => m.capture_image(),
            Self::Window(w, pid) => {
                if w.pid().ok() != Some(*pid) {
                    return Err("The selected window closed or changed owner.".into());
                }
                let image = w.capture_image();
                if w.pid().ok() != Some(*pid) {
                    return Err("The selected window closed or changed owner.".into());
                }
                image
            }
        }
        .map_err(|e| e.to_string())?;
        // Query again after the read. Never emit raw pixels across a protection or
        // monitor-layout transition, even when the image was already in flight.
        if let (Ok(before), Ok(after)) = (before, privacy::snapshot(view_only))
            && before == after
        {
            if before.is_empty() {
                return Ok(pixels);
            }
            if let Some(surface) = geometry
                && geometry == self.bounds()
                && (surface.width, surface.height) == pixels.dimensions()
            {
                before.apply(surface, &mut pixels);
                return Ok(pixels);
            }
        }
        pixels.fill(0);
        Ok(pixels)
    }
}

fn encode(image: image::RgbaImage, height: u32) -> Result<(Vec<u8>, u32, u32), String> {
    let mut image = image::DynamicImage::ImageRgba8(image);
    let width = height * 16 / 9;
    if image.width() > width || image.height() > height {
        image = image.resize(width, height, image::imageops::FilterType::Triangle);
    }
    let rgb = image.to_rgb8();
    let (width, height) = rgb.dimensions();
    let mut bytes = Vec::new();
    for quality in [95, 75] {
        bytes.clear();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, quality)
            .encode(rgb.as_raw(), width, height, image::ExtendedColorType::Rgb8)
            .map_err(|e| e.to_string())?;
        if bytes.len() <= super::MAX_JPEG {
            return Ok((bytes, width, height));
        }
    }
    Err("This screen frame is too large for the capture bridge.".into())
}

pub fn start(
    owner: String,
    id: u32,
    kind: String,
    purpose: CapturePurpose,
    view_only: bool,
) -> Result<u64, String> {
    // Validate before creating the lease. No input permission is granted by capture itself.
    Capture::find(id, &kind)?;
    let mut running = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
    if running.is_some() {
        return Err("A screen share or recording is already using screen capture. Stop it before choosing another source.".into());
    }
    let token = NEXT.fetch_add(1, Ordering::Relaxed);
    let cancel = Arc::new(AtomicBool::new(false));
    let latest = Arc::new(Mutex::new(Latest::default()));
    let last_frame = Arc::new(Mutex::new(Instant::now()));
    let height = Arc::new(AtomicU32::new(1080));
    let fps = Arc::new(AtomicU32::new(30));
    *running = Some(Running {
        token,
        owner,
        last_read: Instant::now(),
        last_frame: last_frame.clone(),
        cancel: cancel.clone(),
        latest: latest.clone(),
        height: height.clone(),
        purpose,
        fps: fps.clone(),
        view_only,
    });
    let started = std::thread::Builder::new().name("ruby-screen-capture".into()).spawn(move || {
        let capture = Capture::find(id, &kind);
        let is_recording = purpose == CapturePurpose::Recording;
        let mut encoder = is_recording.then(recording_frame_encoder::Encoder::new);

        let mut previous: Option<image::RgbaImage> = None;
        let mut last_change = Instant::now();
        if let Err(error) = &capture
            && let Ok(mut frame) = latest.lock()
        {
            frame.error = Some(error.clone());
        }
        loop {
            if cancel.load(Ordering::Acquire) {
                return;
            }
            let expired = RUNNING
                .lock()
                .map(|active| match active.as_ref() {
                    Some(active) if active.token == token => active.expired(Instant::now()),
                    _ => true,
                })
                .unwrap_or(true);
            if expired {
                let _ = stop(None, token);
                return;
            }
            let started = Instant::now();
            if let Ok(capture) = &capture {
                let result = capture.image(view_only).and_then(|image| {
                    let Some(encoder) = &mut encoder else {
                        return encode(image, height.load(Ordering::Acquire)).map(Some);
                    };
                    if previous.as_ref().is_some_and(|old| {
                        old.dimensions() == image.dimensions() && old.as_raw() == image.as_raw()
                    }) {
                        return Ok(None);
                    }
                    let encoder = encoder.as_ref().map_err(Clone::clone)?;
                    let result = encoder.encode(&image)?;
                    // Avoid re-encoding an idle editor while bounding memory on very large desktops.
                    previous = (image.as_raw().len() <= 64 * 1024 * 1024).then_some(image);
                    Ok(Some(result))
                });
                if cancel.load(Ordering::Acquire) {
                    return;
                }
                if result.is_ok()
                    && let Ok(mut progress) = last_frame.lock()
                {
                    *progress = Instant::now();
                }
                if let Ok(mut frame) = latest.lock() {
                    match result {
                        Ok(Some((data, width, height))) => {
                            last_change = Instant::now();
                            frame.sequence += 1;
                            frame.width = width;
                            frame.height = height;
                            frame.captured = Some(started);
                            frame.capture_us = micros(started.elapsed());
                            frame.data = data;
                            frame.error = None;
                        }
                        Ok(None) => {}
                        Err(error) => {
                            frame.error = Some(format!("Screen capture stopped: {error}"));
                        }
                    }
                }
            }
            // The renderer reads the newest frame. Nothing queues behind a slow connection.
            let delay = if is_recording && last_change.elapsed() >= Duration::from_secs(1) {
                Duration::from_millis(120)
            } else if is_recording {
                Duration::from_nanos(1_000_000_000 / 24)
            } else {
                Duration::from_micros(1_000_000 / u64::from(fps.load(Ordering::Acquire)))
            };
            std::thread::sleep(delay.saturating_sub(started.elapsed()));
        }
    });
    if let Err(error) = started {
        *running = None;
        return Err(error.to_string());
    }
    if let Err(error) =
        std::thread::Builder::new().name("ruby-screen-lease".into()).spawn(move || watch_lease(token))
    {
        if let Some(active) = running.take() {
            active.cancel.store(true, Ordering::Release);
        }
        return Err(error.to_string());
    }
    Ok(token)
}

pub fn frame(owner: &str, token: u64, after: u64) -> Result<Vec<u8>, String> {
    let mut active = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
    let running = active
        .as_mut()
        .filter(|v| v.owns(owner, token) && v.purpose == CapturePurpose::Sharing)
        .ok_or("Screen sharing has stopped.")?;
    running.last_read = Instant::now();
    let frames = running.latest.clone();
    drop(active);
    let mut latest = frames.lock().map_err(|_| "Screen frame is unavailable.")?;
    if let Some(error) = &latest.error {
        return Err(error.clone());
    }
    if latest.sequence <= after || latest.data.is_empty() {
        return Ok(Vec::new());
    }
    let jpeg = std::mem::take(&mut latest.data);
    let (seq, w, h, cost, age) = (
        latest.sequence,
        latest.width,
        latest.height,
        latest.capture_us,
        latest.captured.map(|t| micros(t.elapsed())).unwrap_or(0),
    );
    drop(latest);
    frame_packet(seq, w, h, cost, age, &jpeg)
}

pub fn recording_frame(owner: &str, token: u64, after: u64) -> Result<Vec<u8>, String> {
    let mut active = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
    let running = active
        .as_mut()
        .filter(|v| v.owns(owner, token) && v.purpose == CapturePurpose::Recording)
        .ok_or("Screen recording has stopped.")?;
    running.last_read = Instant::now();
    let latest = running.latest.lock().map_err(|_| "Screen frame is unavailable.")?;
    recording_packet(
        latest.sequence,
        latest.width,
        latest.height,
        &latest.data,
        after,
        latest.error.as_deref(),
    )
}

pub fn stop(owner: Option<&str>, token: u64) -> Result<(), String> {
    let mut active = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
    if !active.as_ref().is_some_and(|v| v.token == token && owner.is_none_or(|owner| v.owns(owner, token))) {
        return Ok(());
    }
    if let Some(running) = active.take() {
        running.cancel.store(true, Ordering::Release);
        if !running.view_only {
            crate::remote::end();
        }
    }
    Ok(())
}

pub fn quality(owner: &str, token: u64, height: u32, fps: Option<u32>) -> Result<(), String> {
    let active = RUNNING.lock().map_err(|_| "Screen capture state is unavailable.")?;
    let running = active
        .as_ref()
        .filter(|v| v.owns(owner, token) && v.purpose == CapturePurpose::Sharing)
        .ok_or("Screen sharing has stopped.")?;
    running.height.store(height, Ordering::Release);
    if let Some(rate) = fps {
        running.fps.store(rate, Ordering::Release);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn monitor_titles_distinguish_displays_with_equal_dimensions() {
        assert_eq!(display_title(r"\\.\DISPLAY1", true, 1920, 1080), "Display 1 (main) · 1920 × 1080");
        assert_eq!(display_title(r"\\.\DISPLAY2", false, 1920, 1080), "Display 2 · 1920 × 1080");
    }

    #[test]
    #[ignore = "opens a temporary test-owned window on the interactive Windows desktop"]
    fn native_preview_captures_only_the_test_window() {
        use std::os::windows::process::CommandExt;
        use std::process::{Child, Command, Stdio};
        struct Fixture(Child);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let title = format!("CoRuby preview test {}", std::process::id());
        let temp = tempfile::tempdir().unwrap();
        let mut command = if let Some(browser) = std::env::var_os("CORUBY_PREVIEW_TEST_BROWSER") {
            let path = temp.path().join("fixture.html");
            let page = r#"<title>__TITLE__</title><style>*{margin:0} canvas{width:100vw;height:100vh;display:block}</style>
                <canvas width="640" height="360"></canvas><script>
                const ctx=document.querySelector('canvas').getContext('2d');
                ctx.fillStyle='red';ctx.fillRect(0,0,320,360);ctx.fillStyle='blue';ctx.fillRect(320,0,320,360);
                </script>"#.replace("__TITLE__", &title);
            std::fs::write(&path, page).unwrap();
            let mut command = Command::new(browser);
            command
                .arg(format!("--user-data-dir={}", temp.path().join("profile").display()))
                .args([
                    "--no-first-run",
                    "--disable-features=msEdgeFirstRunExperience,CalculateNativeWinOcclusion",
                    "--disable-backgrounding-occluded-windows",
                    "--disable-renderer-backgrounding",
                    "--no-default-browser-check",
                    "--disable-sync",
                    "--disable-background-mode",
                    "--window-size=680,420",
                ])
                .arg(format!("--app={}", tauri::Url::from_file_path(path).unwrap()));
            command
        } else {
            let script = r#"
                Add-Type -AssemblyName System.Windows.Forms
                $form = New-Object System.Windows.Forms.Form
                $form.Text = $env:CORUBY_PREVIEW_FIXTURE
                $form.ClientSize = New-Object System.Drawing.Size(640,360)
                $form.BackColor = [System.Drawing.Color]::Red
                $right = New-Object System.Windows.Forms.Panel
                $right.Width = 320
                $right.Dock = 'Right'
                $right.BackColor = [System.Drawing.Color]::Blue
                $form.Controls.Add($right)
                [System.Windows.Forms.Application]::Run($form)
            "#;
            let mut command = Command::new("powershell.exe");
            command
                .args(["-NoProfile", "-STA", "-Command", script])
                .env("CORUBY_PREVIEW_FIXTURE", &title)
                .creation_flags(0x08000000);
            command
        };
        let fixture = Fixture(command.stdin(Stdio::null()).stdout(Stdio::null()).spawn().unwrap());
        let deadline = Instant::now() + Duration::from_secs(12);
        let id = loop {
            if let Some(source) =
                sources().unwrap().into_iter().find(|s| s.kind == "window" && s.title.contains(&title))
            {
                break source.id;
            }
            assert!(Instant::now() < deadline, "The test window did not open.");
            std::thread::sleep(Duration::from_millis(80));
        };

        let Capture::Window(window, _) = Capture::find(id, "window").unwrap() else { unreachable!() };
        assert_eq!(window.pid().unwrap(), fixture.0.id());
        let painted = Instant::now() + Duration::from_secs(6);
        loop {
            let jpeg = source_preview("window", id).unwrap();
            let pixels = image::load_from_memory(&jpeg).unwrap().to_rgb8();
            let (width, height) = pixels.dimensions();
            assert!(width <= 320 && height <= 180 && width > height && height > 100);
            let left = pixels.get_pixel(width / 4, height / 2);
            let right = pixels.get_pixel(width * 3 / 4, height / 2);
            if left[0] > 180 && left[2] < 70 && right[2] > 180 && right[0] < 70 {
                break;
            }
            assert!(Instant::now() < painted, "The test window never returned its red and blue panels.");
            std::thread::sleep(Duration::from_millis(200));
        }
        let image = Capture::find(id, "window").unwrap().image(false).unwrap();
        let (width, height) = image.dimensions();
        let left = image.get_pixel(width / 4, height / 2);
        let right = image.get_pixel(width * 3 / 4, height / 2);
        assert!(left[0] > 180 && left[2] < 70 && right[2] > 180 && right[0] < 70);

        let token = start("overlay".into(), id, "window".into(), CapturePurpose::Recording).unwrap();
        let until = Instant::now() + Duration::from_secs(6);
        let packet = loop {
            let packet = recording_frame("overlay", token, 0).unwrap();
            if !packet.is_empty() {
                break packet;
            }
            assert!(Instant::now() < until, "No recording frame from the fixture's HWND.");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(recording_frame("main", token, 0).is_err());
        assert!(frame("overlay", token, 0).is_err());
        assert!(quality("overlay", token, 720).is_err());
        stop(Some("overlay"), token).unwrap();
        let decoded = image::load_from_memory(&packet[16..]).unwrap().into_rgb8();
        assert_eq!(decoded.dimensions(), (width & !1, height & !1));
        let left = decoded.get_pixel(width / 4, height / 2);
        let right = decoded.get_pixel(width * 3 / 4, height / 2);
        assert!(left[0] > 180 && left[2] < 70 && right[2] > 180 && right[0] < 70);
    }

    #[test]
    fn capture_lease_is_bound_to_the_window_and_generation() {
        let now = Instant::now();
        let active = Running {
            fps: Arc::new(AtomicU32::new(30)),
            view_only: false,
            token: 8,
            owner: "overlay".into(),
            last_read: now,
            last_frame: Arc::new(Mutex::new(now)),
            cancel: Arc::new(AtomicBool::new(false)),
            latest: Arc::new(Mutex::new(Latest::default())),
            height: Arc::new(AtomicU32::new(1080)),
            purpose: CapturePurpose::Sharing,
        };
        assert!(active.owns("overlay", 8));
        assert!(!active.owns("main", 8));
        assert!(!active.owns("overlay", 7));
        assert!(!active.expired(now + LEASE));
        assert!(active.expired(now + LEASE + Duration::from_millis(1)));
    }
    #[test]
    fn expired_lease_releases_the_slot_without_waiting_for_the_frame_worker() {
        let now = Instant::now();
        let cancel = Arc::new(AtomicBool::new(false));
        let latest = Arc::new(Mutex::new(Latest::default()));
        let mut active = Some(Running {
            fps: Arc::new(AtomicU32::new(30)),
            view_only: false,
            token: 8,
            owner: "overlay".into(),
            last_read: now,
            last_frame: Arc::new(Mutex::new(now)),
            cancel: cancel.clone(),
            latest: latest.clone(),
            height: Arc::new(AtomicU32::new(1080)),
            purpose: CapturePurpose::Sharing,
        });
        // A blocked capture/publisher must not prevent the independent lease from
        // freeing the slot. In particular, expiry must not wait for this mutex.
        let _frame = latest.lock().unwrap();
        assert!(expire_current(&mut active, 8, now + LEASE + Duration::from_millis(1)));
        assert!(active.is_none());
        assert!(cancel.load(Ordering::Acquire));
    }
    #[test]
    fn old_watchdog_cannot_cancel_a_new_share_or_a_renewed_lease() {
        let now = Instant::now();
        let cancel = Arc::new(AtomicBool::new(false));
        let mut active = Some(Running {
            fps: Arc::new(AtomicU32::new(30)),
            view_only: false,
            token: 9,
            owner: "main".into(),
            last_read: now,
            last_frame: Arc::new(Mutex::new(now)),
            cancel: cancel.clone(),
            latest: Arc::new(Mutex::new(Latest::default())),
            height: Arc::new(AtomicU32::new(1080)),
            purpose: CapturePurpose::Sharing,
        });
        assert!(!expire_current(&mut active, 8, now + LEASE + Duration::from_secs(2)));
        assert!(!cancel.load(Ordering::Acquire));
        active.as_mut().unwrap().last_read = now + LEASE;
        *active.as_ref().unwrap().last_frame.lock().unwrap() = now + LEASE;
        assert!(!expire_current(&mut active, 9, now + LEASE + Duration::from_secs(2)));
        assert!(active.as_ref().is_some_and(|running| running.token == 9));
        assert!(!cancel.load(Ordering::Acquire));
    }
    #[test]
    fn polling_cannot_keep_a_stalled_capture_or_its_control_lease_alive() {
        let now = Instant::now();
        let cancel = Arc::new(AtomicBool::new(false));
        let mut active = Some(Running {
            fps: Arc::new(AtomicU32::new(30)),
            view_only: false,
            token: 10,
            owner: "overlay".into(),
            last_read: now + LEASE,
            last_frame: Arc::new(Mutex::new(now)),
            cancel: cancel.clone(),
            latest: Arc::new(Mutex::new(Latest::default())),
            height: Arc::new(AtomicU32::new(1080)),
            purpose: CapturePurpose::Sharing,
        });
        assert!(expire_current(&mut active, 10, now + LEASE + Duration::from_millis(1)));
        assert!(active.is_none());
        assert!(cancel.load(Ordering::Acquire));
    }
    #[test]
    fn frames_are_valid_bounded_jpegs_with_the_original_aspect_ratio() {
        let pixels = image::RgbaImage::from_pixel(3840, 2160, image::Rgba([20, 40, 60, 255]));
        let (bytes, width, height) = encode(pixels, 2160).unwrap();
        assert_eq!((width, height), (3840, 2160));
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (width, height));
    }
}
