//! Windows captures the complete display containing the foreground problem window, or the
//! display under the cursor. The explicit window command captures only its selected window.
//! macOS captures the selected window through ScreenCaptureKit.
//!
//! Shots are shrunk to at most 1568 px on the long side (the models shrink anything bigger
//! themselves, so more pixels only cost upload) and encoded losslessly: JPEG blurs small text.
//! A shot over the protocol's 500,000 base64 characters is shrunk further until it fits.

#![cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code, unused_imports))]

use base64::Engine as _;
use image::codecs::{jpeg::JpegEncoder, webp::WebPEncoder};
use image::{ExtendedColorType, ImageEncoder, RgbaImage, imageops::FilterType};
use serde::Serialize;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Instant;

/// The long side a shot is shrunk to.
pub const MAX_SIDE: u32 = 1568;
/// The protocol's limit for one image's base64 (`ScreenImage.data`).
pub const MAX_BASE64: usize = 500_000;
/// Shots in one `screenshot` message.
pub const MAX_SHOTS: usize = 6;
/// A window smaller than this is a toolbar, a notification or a floating video, not a problem.
const MIN_WIDTH: u32 = 400;
const MIN_HEIGHT: u32 = 300;

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// Where a shot came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Window,
    Monitor,
    Attachment,
}

/// One encoded shot, waiting in the tray until Solve sends it.
#[derive(Debug, Clone)]
pub struct Shot {
    pub id: u32,
    /// Base64 of the encoded image.
    pub data: String,
    pub media_type: &'static str,
    pub width: u32,
    pub height: u32,
    pub title: Option<String>,
    pub source: Source,
    pub attachment_session: Option<uuid::Uuid>,
    pub capture_ms: u32,
    pub encode_ms: u32,
}

impl Shot {
    /// Images captured before a session may be staged for the next one.
    pub fn belongs_to_session(&self, active: Option<uuid::Uuid>) -> bool {
        self.attachment_session.is_none() || self.attachment_session == active
    }

    pub fn bytes(&self) -> usize {
        self.data.len() * 3 / 4
    }

    /// What the overlay's tray shows: the image itself as a data URL, its size and timings.
    pub fn view(&self) -> ShotView {
        ShotView {
            id: self.id,
            url: format!("data:{};base64,{}", self.media_type, self.data),
            width: self.width,
            height: self.height,
            title: self.title.clone(),
            bytes: self.bytes(),
            source: self.source,
            attachment_session: self.attachment_session,
            capture_ms: self.capture_ms,
            encode_ms: self.encode_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ShotView {
    pub id: u32,
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub title: Option<String>,
    pub bytes: usize,
    pub source: Source,
    pub attachment_session: Option<uuid::Uuid>,
    pub capture_ms: u32,
    pub encode_ms: u32,
}

/// A top-level window, as the picker sees it.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub pid: u32,
    pub width: u32,
    pub height: u32,
    pub minimized: bool,
    pub focused: bool,
}

/// The window to capture, from the windows in z-order (topmost first): the focused one if it
/// is not ours and large enough, else the topmost that is.
pub fn pick(windows: &[Candidate], own_pid: u32) -> Option<usize> {
    let ok =
        |c: &Candidate| c.pid != own_pid && !c.minimized && c.width >= MIN_WIDTH && c.height >= MIN_HEIGHT;
    windows.iter().position(|c| c.focused && ok(c)).or_else(|| windows.iter().position(ok))
}

/// A size that fits `max` on the long side, keeping the aspect ratio.
pub fn fit(width: u32, height: u32, max: u32) -> (u32, u32) {
    let long = width.max(height);
    if long <= max {
        return (width, height);
    }
    let scale = f64::from(max) / f64::from(long);
    let w = (f64::from(width) * scale).round().max(1.0) as u32;
    let h = (f64::from(height) * scale).round().max(1.0) as u32;
    (w, h)
}

/// Nearly every sampled pixel black: what `PrintWindow` returns for a window it cannot draw.
pub fn mostly_black(img: &RgbaImage) -> bool {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return true;
    }
    let (mut dark, mut total) = (0u32, 0u32);
    for y in (0..h).step_by((h / 48).max(1) as usize) {
        for x in (0..w).step_by((w / 48).max(1) as usize) {
            let p = img.get_pixel(x, y).0;
            total += 1;
            if p[0] < 8 && p[1] < 8 && p[2] < 8 {
                dark += 1;
            }
        }
    }
    dark * 100 >= total * 98
}

/// An encoded shot: base64, its size, and its media type.
pub struct Encoded {
    pub data: String,
    pub width: u32,
    pub height: u32,
    pub media_type: &'static str,
}

/// Lossless WebP of the image, shrunk to `MAX_SIDE`; if its base64 is over the limit, lossless
/// once more at 80%, then JPEG at quality 85, shrinking until it fits. Text pages are 30 to
/// 150 KB lossless; only photo-like screens (a video, an image) need the JPEG.
pub fn encode(img: &RgbaImage) -> Result<Encoded, String> {
    let (mut w, mut h) = fit(img.width(), img.height(), MAX_SIDE);
    for attempt in 0..8 {
        let scaled = if (w, h) == img.dimensions() {
            img.clone()
        } else {
            image::imageops::resize(img, w, h, FilterType::CatmullRom)
        };
        let rgb: Vec<u8> = scaled.pixels().flat_map(|p| [p.0[0], p.0[1], p.0[2]]).collect();
        let mut out = Vec::new();
        let media_type = if attempt < 2 {
            WebPEncoder::new_lossless(&mut out)
                .write_image(&rgb, w, h, ExtendedColorType::Rgb8)
                .map_err(|e| format!("could not encode the shot: {e}"))?;
            "image/webp"
        } else {
            JpegEncoder::new_with_quality(&mut out, 85)
                .write_image(&rgb, w, h, ExtendedColorType::Rgb8)
                .map_err(|e| format!("could not encode the shot: {e}"))?;
            "image/jpeg"
        };
        let data = base64::engine::general_purpose::STANDARD.encode(&out);
        if data.len() <= MAX_BASE64 {
            return Ok(Encoded { data, width: w, height: h, media_type });
        }
        if attempt != 1 {
            (w, h) = fit(w, h, (w.max(h) as f64 * 0.8) as u32);
        }
    }
    Err("the shot is too detailed to send, even shrunk".into())
}

fn finish(img: RgbaImage, title: Option<String>, source: Source, started: Instant) -> Result<Shot, String> {
    let captured = Instant::now();
    let Encoded { data, width, height, media_type } = encode(&img)?;
    Ok(Shot {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        data,
        media_type,
        width,
        height,
        title: title.filter(|t| !t.trim().is_empty()),
        source,
        attachment_session: None,
        capture_ms: captured.duration_since(started).as_millis() as u32,
        encode_ms: captured.elapsed().as_millis() as u32,
    })
}

/// Imported images share the encoder and wire limits used for captured windows.
pub fn attachment(bytes: &[u8], title: String, session_id: uuid::Uuid) -> Result<Shot, String> {
    const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
    const MAX_PIXELS: u64 = 24_000_000;
    let started = Instant::now();
    if bytes.len() > MAX_FILE_BYTES {
        return Err("Choose an image of 16 MB or less.".into());
    }
    let format = image::guess_format(bytes).map_err(|_| "Choose a PNG, JPEG or WebP image.")?;
    if !matches!(format, image::ImageFormat::Png | image::ImageFormat::Jpeg | image::ImageFormat::WebP) {
        return Err("Choose a PNG, JPEG or WebP image.".into());
    }
    let reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let (width, height) = reader.into_dimensions().map_err(|_| "Could not read the image dimensions.")?;
    let pixels = u64::from(width) * u64::from(height);
    if pixels == 0 || pixels > MAX_PIXELS {
        return Err("Choose an image of 24 megapixels or less.".into());
    }
    let image =
        image::load_from_memory_with_format(bytes, format).map_err(|_| "Could not decode the image.")?;
    let mut shot =
        finish(image.into_rgba8(), Some(title.chars().take(300).collect()), Source::Attachment, started)?;
    shot.attachment_session = Some(session_id);
    Ok(shot)
}

#[cfg(any(windows, target_os = "macos"))]
fn problem_window(own_pid: u32) -> Result<Option<xcap::Window>, String> {
    let windows = xcap::Window::all().map_err(|e| format!("Could not list windows: {e}"))?;
    let candidates: Vec<_> = windows
        .iter()
        .map(|window| Candidate {
            pid: window.pid().unwrap_or(0),
            width: window.width().unwrap_or(0),
            height: window.height().unwrap_or(0),
            minimized: window.is_minimized().unwrap_or(true),
            focused: window.is_focused().unwrap_or(false),
        })
        .collect();
    Ok(pick(&candidates, own_pid).map(|index| windows[index].clone()))
}

#[cfg(any(windows, test))]
trait FullDisplay {
    fn extent(&self) -> Result<(u32, u32), String>;
    fn label(&self) -> Option<String>;
    fn full_image(&self) -> Result<RgbaImage, String>;
}

#[cfg(windows)]
impl FullDisplay for xcap::Monitor {
    fn extent(&self) -> Result<(u32, u32), String> {
        let width = self.width().map_err(|e| e.to_string())?;
        let height = self.height().map_err(|e| e.to_string())?;
        Ok((width, height))
    }
    fn label(&self) -> Option<String> {
        self.friendly_name().or_else(|_| self.name()).ok()
    }
    fn full_image(&self) -> Result<RgbaImage, String> {
        crate::native_screen::capture_shot_monitor(self)
            .map_err(|e| format!("Could not capture the display: {e}"))
    }
}

/// Ask the monitor for its complete native image. The window's bounds never enter this path.
#[cfg(any(windows, test))]
fn capture_display<M: FullDisplay>(
    window_monitor: Option<M>,
    cursor_monitor: impl FnOnce() -> Result<M, String>,
    keep_out: &dyn Fn(bool),
    started: Instant,
) -> Result<Shot, String> {
    let monitor = match window_monitor {
        Some(monitor) => monitor,
        None => cursor_monitor()?,
    };
    let expected = monitor.extent()?;
    keep_out(true);
    let image = monitor.full_image();
    keep_out(false);
    let image = image?;
    if expected.0 == 0 || expected.1 == 0 || image.dimensions() != expected {
        return Err("The display dimensions changed during capture. Try the screenshot again.".into());
    }
    finish(image, monitor.label(), Source::Monitor, started)
}

#[cfg(windows)]
fn window_monitor(own_pid: u32) -> Option<xcap::Monitor> {
    problem_window(own_pid).ok().flatten().and_then(|window| window.current_monitor().ok())
}

#[cfg(windows)]
fn cursor_monitor() -> Result<xcap::Monitor, String> {
    use windows::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
    let mut point = POINT::default();
    // SAFETY: GetCursorPos writes into the provided POINT.
    unsafe { GetCursorPos(&mut point) }.map_err(|e| format!("Could not locate the cursor: {e}"))?;
    xcap::Monitor::from_point(point.x, point.y)
        .map_err(|e| format!("Could not find the display under the cursor: {e}"))
}

#[cfg(windows)]
pub fn grab(own_pid: u32, keep_out: &dyn Fn(bool)) -> Result<Shot, String> {
    let started = Instant::now();
    capture_display(window_monitor(own_pid), cursor_monitor, keep_out, started)
}

#[cfg(any(windows, test))]
fn complete_window(expected: (u32, u32), actual: (u32, u32)) -> bool {
    // GDI's window image can trim an invisible DWM resize frame from its physical bounds.
    const FRAME_TRIM: u32 = 32;
    let fits = |want: u32, got: u32| got > 0 && got <= want && want - got <= FRAME_TRIM;
    fits(expected.0, actual.0) && fits(expected.1, actual.1)
}

/// Explicit window capture only uses the chosen window's own pixels.
#[cfg(windows)]
pub fn grab_window(own_pid: u32, _keep_out: &dyn Fn(bool)) -> Result<Shot, String> {
    let started = Instant::now();
    let window = problem_window(own_pid)?.ok_or("Open the window you want to capture first.")?;
    let width = window.width().map_err(|e| format!("Could not read the window width: {e}"))?;
    let height = window.height().map_err(|e| format!("Could not read the window height: {e}"))?;
    let image = crate::native_screen::capture_shot_window(&window)
        .map_err(|e| format!("Could not capture the window: {e}"))?;
    if !complete_window((width, height), image.dimensions()) || mostly_black(&image) {
        return Err("The window did not provide a complete image.".into());
    }
    finish(image, window.title().ok(), Source::Window, started)
}

/// Capture only the selected window on macOS; never fall back to unrelated screen content.
#[cfg(target_os = "macos")]
pub fn grab(own_pid: u32, _keep_out: &dyn Fn(bool)) -> Result<Shot, String> {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    // SAFETY: these system functions take no pointers and query/request TCC permission.
    if !unsafe { CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() } {
        return Err("Allow CoRuby in System Settings > Privacy & Security > Screen Recording, then reopen the app and try again.".into());
    }
    let started = Instant::now();
    let window = problem_window(own_pid)?.ok_or("Open the problem window before taking a screenshot.")?;
    let img = crate::native_screen::capture_window(window.id().map_err(|e| e.to_string())?)?;
    finish(img, window.title().ok(), Source::Window, started)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn grab(_own_pid: u32, _keep_out: &dyn Fn(bool)) -> Result<Shot, String> {
    Err("Screen capture is supported on Windows and macOS.".into())
}

#[cfg(not(windows))]
pub fn grab_window(own_pid: u32, keep_out: &dyn Fn(bool)) -> Result<Shot, String> {
    grab(own_pid, keep_out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn window(pid: u32, w: u32, h: u32, focused: bool) -> Candidate {
        Candidate { pid, width: w, height: h, minimized: false, focused }
    }

    #[test]
    fn the_focused_window_unless_it_is_ours() {
        let ws = [window(1, 800, 600, false), window(9, 1600, 900, true), window(7, 1600, 900, false)];
        assert_eq!(pick(&ws, 1), Some(1));
        // The overlay's button took the focus: the topmost window that is not ours.
        let ws = [window(1, 800, 600, true), window(1, 1200, 800, false), window(7, 1600, 900, false)];
        assert_eq!(pick(&ws, 1), Some(2));
    }

    #[test]
    fn small_and_minimized_windows_are_skipped() {
        let mut min = window(7, 1600, 900, false);
        min.minimized = true;
        let ws = [window(5, 320, 180, false), min, window(8, 1280, 720, false)];
        assert_eq!(pick(&ws, 1), Some(2));
        assert_eq!(pick(&[window(1, 800, 600, true)], 1), None);
    }

    struct TestDisplay {
        origin: (i32, i32),
        extent: (u32, u32),
        image_size: (u32, u32),
        label: &'static str,
    }

    impl TestDisplay {
        fn pixel_at(&self, x: i32, y: i32) -> Rgba<u8> {
            Rgba([x.rem_euclid(251) as u8, y.rem_euclid(251) as u8, 99, 255])
        }
    }

    impl FullDisplay for TestDisplay {
        fn extent(&self) -> Result<(u32, u32), String> {
            Ok(self.extent)
        }
        fn label(&self) -> Option<String> {
            Some(self.label.into())
        }
        fn full_image(&self) -> Result<RgbaImage, String> {
            Ok(RgbaImage::from_fn(self.image_size.0, self.image_size.1, |x, y| {
                self.pixel_at(self.origin.0 + x as i32, self.origin.1 + y as i32)
            }))
        }
    }

    #[test]
    fn window_monitor_keeps_all_four_display_corners_at_a_negative_origin() {
        let display = TestDisplay {
            origin: (-860, -32),
            extent: (320, 180),
            image_size: (320, 180),
            label: "Left display",
        };
        let corners = [(0, 0), (319, 0), (0, 179), (319, 179)].map(|(x, y)| {
            ((x, y), display.pixel_at(display.origin.0 + x as i32, display.origin.1 + y as i32))
        });
        let shot = capture_display(
            Some(display),
            || panic!("the cursor is on another display"),
            &|_| {},
            Instant::now(),
        )
        .unwrap();
        assert_eq!(shot.source, Source::Monitor);
        assert_eq!(shot.title.as_deref(), Some("Left display"));
        assert_eq!((shot.width, shot.height), (320, 180));
        let bytes = base64::engine::general_purpose::STANDARD.decode(shot.data).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap().into_rgba8();
        for ((x, y), expected) in corners {
            assert_eq!(*decoded.get_pixel(x, y), expected);
        }
    }

    #[test]
    fn cursor_monitor_is_used_only_without_a_window_monitor_and_partial_frames_fail() {
        let display = || TestDisplay {
            origin: (1920, 0),
            extent: (200, 150),
            image_size: (200, 150),
            label: "Cursor display",
        };
        let shot = capture_display(None, || Ok(display()), &|_| {}, Instant::now()).unwrap();
        assert_eq!(shot.title.as_deref(), Some("Cursor display"));
        let partial = TestDisplay { image_size: (100, 90), ..display() };
        let events = std::cell::RefCell::new(Vec::new());
        assert!(
            capture_display(
                Some(partial),
                || panic!("must not select another monitor"),
                &|value| events.borrow_mut().push(value),
                Instant::now()
            )
            .is_err()
        );
        assert_eq!(events.into_inner(), vec![true, false]);
    }

    #[test]
    fn explicit_window_rejects_partial_or_oversized_frames_but_accepts_a_resize_border() {
        let expected = (1200, 900);
        assert!(complete_window(expected, expected));
        assert!(complete_window(expected, (1192, 892)));
        assert!(!complete_window(expected, (800, 600)));
        assert!(!complete_window(expected, (1280, 960)));
    }

    #[test]
    fn attachments_are_encoded_and_scoped_to_the_selected_session() {
        let image = encode(&RgbaImage::new(36, 24)).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(image.data).unwrap();
        let session = uuid::Uuid::now_v7();
        let shot = attachment(&bytes, "diagram.webp".into(), session).unwrap();
        assert_eq!(shot.attachment_session, Some(session));
        assert!(shot.belongs_to_session(Some(session)));
        assert!(!shot.belongs_to_session(None));
        assert!(!shot.belongs_to_session(Some(uuid::Uuid::now_v7())));
        let mut capture = shot.clone();
        capture.source = Source::Monitor;
        assert!(!capture.belongs_to_session(Some(uuid::Uuid::now_v7())));
        capture.attachment_session = None;
        assert!(capture.belongs_to_session(None));
        assert!(capture.belongs_to_session(Some(session)));
        assert_eq!(shot.source, Source::Attachment);
        assert_eq!((shot.width, shot.height), (36, 24));
        assert!(shot.data.len() <= MAX_BASE64);
        assert!(attachment(b"not an image", String::new(), session).is_err());
    }

    #[test]
    fn shots_fit_the_long_side() {
        assert_eq!(fit(2560, 1440, 1568), (1568, 882));
        assert_eq!(fit(1080, 1920, 1568), (882, 1568));
        assert_eq!(fit(1200, 800, 1568), (1200, 800));
    }

    #[test]
    fn a_black_window_is_noticed() {
        let black = RgbaImage::from_pixel(200, 100, Rgba([0, 0, 0, 255]));
        assert!(mostly_black(&black));
        let mut page = black.clone();
        for x in 0..200 {
            for y in 0..50 {
                page.put_pixel(x, y, Rgba([250, 250, 250, 255]));
            }
        }
        assert!(!mostly_black(&page));
    }

    #[test]
    fn a_page_encodes_small_and_lossless() {
        // A light page with dark "text" stripes, at 2560 x 1440.
        let img = RgbaImage::from_fn(2560, 1440, |x, y| {
            if y % 24 < 14 && x % 9 < 6 && (x / 300) % 3 != 2 {
                Rgba([30, 30, 30, 255])
            } else {
                Rgba([255, 255, 255, 255])
            }
        });
        let e = encode(&img).unwrap();
        assert_eq!((e.width, e.height), (1568, 882));
        assert_eq!(e.media_type, "image/webp");
        assert!(e.data.len() <= MAX_BASE64);
        let bytes = base64::engine::general_purpose::STANDARD.decode(&e.data).unwrap();
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
        let back = image::load_from_memory(&bytes).unwrap();
        assert_eq!((back.width(), back.height()), (1568, 882));
    }

    #[test]
    fn noise_too_big_for_lossless_goes_as_jpeg() {
        let mut seed = 7u32;
        let img = RgbaImage::from_fn(1568, 1568, |_, _| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            let v = (seed >> 16) as u8;
            Rgba([v, v.wrapping_mul(3), v.wrapping_mul(7), 255])
        });
        let e = encode(&img).unwrap();
        assert!(e.data.len() <= MAX_BASE64);
        assert_eq!(e.media_type, "image/jpeg");
    }
}

/// A real full-display grab reporting dimensions only.
/// `cargo test -p copilot-desktop --release shots::real -- --ignored --nocapture`.
#[cfg(all(test, windows))]
mod real {
    #[test]
    #[ignore = "captures the real screen"]
    fn grab_the_full_display_for_the_window_in_front() {
        use super::FullDisplay;
        let monitor =
            super::window_monitor(std::process::id()).map_or_else(super::cursor_monitor, Ok).unwrap();
        let (w, h) = monitor.extent().unwrap();
        let shot =
            super::capture_display(Some(monitor), super::cursor_monitor, &|_| {}, std::time::Instant::now())
                .unwrap();
        println!("Full display {w}x{h} physical pixels, {}x{} encoded pixels.", shot.width, shot.height);
        assert_eq!(shot.source, super::Source::Monitor);
        let aspect_error =
            (f64::from(shot.width) * f64::from(h) / f64::from(w) - f64::from(shot.height)).abs();
        assert!(aspect_error <= 1.0);
        assert!(shot.data.len() <= super::MAX_BASE64);
    }
}
