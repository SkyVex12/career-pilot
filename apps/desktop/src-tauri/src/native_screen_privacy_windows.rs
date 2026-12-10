//! Exclude the private viewer from CoRuby's captured pixels independently of OS display affinity.
//! Install the geometry observer before first paint and never release a frame across a layout change.
use std::sync::Mutex;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::{
            Dwm::{
                DWMWA_DISALLOW_PEEK, DWMWA_EXCLUDED_FROM_PEEK, DWMWA_FORCE_ICONIC_REPRESENTATION,
                DWMWA_HAS_ICONIC_BITMAP, DWMWA_TRANSITIONS_FORCEDISABLED, DwmFlush,
                DwmSetIconicLivePreviewBitmap, DwmSetIconicThumbnail, DwmSetWindowAttribute,
            },
            Gdi::{
                BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateDIBSection, DIB_RGB_COLORS, DeleteObject, HBITMAP,
            },
        },
        UI::{
            HiDpi::{
                DPI_AWARENESS_PER_MONITOR_AWARE, GetAwarenessFromDpiAwarenessContext,
                GetThreadDpiAwarenessContext,
            },
            Shell::{DefSubclassProc, SetWindowSubclass},
            WindowsAndMessaging::{
                EnumWindows, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
                KillTimer, SetTimer, WM_DISPLAYCHANGE, WM_DPICHANGED, WM_DWMSENDICONICLIVEPREVIEWBITMAP,
                WM_DWMSENDICONICTHUMBNAIL, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_NCDESTROY, WM_SHOWWINDOW,
                WM_TIMER, WM_WINDOWPOSCHANGED, WM_WINDOWPOSCHANGING,
            },
        },
    },
    core::BOOL,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

fn window_bounds(hwnd: HWND) -> Option<Bounds> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    Some(Bounds {
        x: rect.left,
        y: rect.top,
        width: rect.right.checked_sub(rect.left)?.try_into().ok()?,
        height: rect.bottom.checked_sub(rect.top)?.try_into().ok()?,
    })
}

fn physical_coordinates() -> bool {
    unsafe {
        GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()) == DPI_AWARENESS_PER_MONITOR_AWARE
    }
}

struct Reservation {
    hwnd: usize,
    bounds: Option<Bounds>,
    handling: u32,
    dragging: bool,
    needs_flush: bool,
    pending_previews: [bool; 2],
    closing: bool,
}

struct Viewer {
    revision: u64,
    reservation: Option<Reservation>,
}
static VIEWER: Mutex<Viewer> = Mutex::new(Viewer { revision: 0, reservation: None });

/// A shell thumbnail can appear anywhere on the desktop. Supply the same opaque,
/// synthetic pixel for both preview requests without reading any viewer pixels.
fn preview_bitmap() -> Result<HBITMAP, String> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: 1,
            biHeight: 1,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }
        .map_err(|e| format!("Could not create the private preview: {e}"))?;
    if bits.is_null() {
        let _ = unsafe { DeleteObject(bitmap.into()) };
        return Err("Could not initialize the private preview.".into());
    }
    unsafe { bits.cast::<u32>().write(0xff20_2020) };
    Ok(bitmap)
}

const PREVIEW_MESSAGES: [u32; 2] = [WM_DWMSENDICONICTHUMBNAIL, WM_DWMSENDICONICLIVEPREVIEWBITMAP];

fn preview_result(hwnd: HWND, index: usize, failed: bool) {
    let Ok(mut viewer) = VIEWER.lock() else { return };
    let Some(r) = viewer.reservation.as_mut().filter(|r| r.hwnd == hwnd.0 as usize && !r.closing) else {
        return;
    };
    if r.pending_previews[index] == failed {
        return;
    }
    r.pending_previews[index] = failed;
    let retry = r.pending_previews.contains(&true);
    r.needs_flush = true;
    viewer.revision += 1;
    drop(viewer);
    // Use a window-local timer ID distinct from the framework's timers.
    let timer = preview_result as *const () as usize;
    if retry {
        unsafe { SetTimer(Some(hwnd), timer, 500, None) };
    } else {
        let _ = unsafe { KillTimer(Some(hwnd), timer) };
    }
}

fn send_preview(hwnd: HWND, bitmap: HBITMAP, index: usize) -> bool {
    let accepted = if PREVIEW_MESSAGES[index] == WM_DWMSENDICONICTHUMBNAIL {
        unsafe { DwmSetIconicThumbnail(hwnd, bitmap, 0) }
    } else {
        unsafe { DwmSetIconicLivePreviewBitmap(hwnd, bitmap, None, 0) }
    }
    .is_ok();
    preview_result(hwnd, index, !accepted);
    accepted
}

unsafe extern "system" fn observe(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    _: usize,
    preview: usize,
) -> LRESULT {
    let bitmap = HBITMAP(preview as *mut _);
    if let Some(index) = PREVIEW_MESSAGES.iter().position(|message| *message == msg) {
        send_preview(hwnd, bitmap, index);
        return LRESULT(0);
    }
    if msg == WM_TIMER && w.0 == preview_result as *const () as usize {
        let pending = VIEWER.lock().ok().and_then(|viewer| {
            viewer
                .reservation
                .as_ref()
                .filter(|r| r.hwnd == hwnd.0 as usize && !r.closing)
                .map(|r| r.pending_previews)
        });
        for (index, failed) in pending.unwrap_or_default().into_iter().enumerate() {
            if failed {
                send_preview(hwnd, bitmap, index);
            }
        }
        return LRESULT(0);
    }
    if !matches!(
        msg,
        WM_WINDOWPOSCHANGING
            | WM_WINDOWPOSCHANGED
            | WM_ENTERSIZEMOVE
            | WM_EXITSIZEMOVE
            | WM_DPICHANGED
            | WM_DISPLAYCHANGE
            | WM_SHOWWINDOW
            | WM_NCDESTROY
    ) {
        return unsafe { DefSubclassProc(hwnd, msg, w, l) };
    }
    // Nonclient drag, keyboard snap, programmatic layout, minimize/restore, DPI and
    // Z-order changes all reach this observer. DefSubclassProc can reenter on nested messages.
    if let Ok(mut viewer) = VIEWER.lock()
        && let Some(r) = viewer.reservation.as_mut().filter(|r| r.hwnd == hwnd.0 as usize)
    {
        r.handling += 1;
        r.dragging |= msg == WM_ENTERSIZEMOVE;
        r.closing |= msg == WM_NCDESTROY;
        r.needs_flush = true;
        viewer.revision += 1;
    }
    let result = unsafe { DefSubclassProc(hwnd, msg, w, l) };
    if msg == WM_NCDESTROY {
        let _ = unsafe { DeleteObject(bitmap.into()) };
    }
    let actual = window_bounds(hwnd);
    if let Ok(mut viewer) = VIEWER.lock()
        && let Some(r) = viewer.reservation.as_mut().filter(|r| r.hwnd == hwnd.0 as usize)
    {
        r.handling -= 1;
        r.dragging &= msg != WM_EXITSIZEMOVE;
        r.bounds = actual;
        viewer.revision += 1;
    }
    result
}

pub(super) fn protect(window: &tauri::WebviewWindow) -> Result<(), String> {
    protect_window(window.hwnd().map_err(|e| e.to_string())?)
}

fn protect_window(hwnd: HWND) -> Result<(), String> {
    if !physical_coordinates() {
        return Err("Physical private viewer coordinates are unavailable.".into());
    }
    if VIEWER
        .lock()
        .map_err(|_| "Private screen protection is unavailable.")?
        .reservation
        .as_ref()
        .is_some_and(|r| r.hwnd == hwnd.0 as usize && !r.closing)
    {
        return Ok(()); // Reopening or renewing the token during a drag keeps the same guard.
    }
    let bounds = window_bounds(hwnd)
        .filter(|b| b.width > 0 && b.height > 0)
        .ok_or("Could not reserve the private viewer rectangle.")?;
    // Prevent Shell thumbnails, Peek and compositor show/close animations from
    // painting extra copies of the video outside the tracked rectangle. The visible
    // window participates normally in third-party capture when Stealth is off.
    let enabled = 1_i32;
    for attr in [
        DWMWA_DISALLOW_PEEK,
        DWMWA_EXCLUDED_FROM_PEEK,
        DWMWA_FORCE_ICONIC_REPRESENTATION,
        DWMWA_HAS_ICONIC_BITMAP,
        DWMWA_TRANSITIONS_FORCEDISABLED,
    ] {
        unsafe { DwmSetWindowAttribute(hwnd, attr, (&enabled as *const i32).cast(), 4) }
            .map_err(|e| format!("Could not protect the private viewer preview: {e}"))?;
    }
    let _ = private_snapshot()?; // Retire the previous window after DWM has processed its destruction.
    let mut viewer = VIEWER.lock().map_err(|_| "Private screen protection is unavailable.")?;
    if viewer.reservation.is_some() {
        return Err("Close the previous private viewer before opening another.".into());
    }
    let bitmap = preview_bitmap()?;
    // Seed the taskbar cache while the hidden viewer contains no private video.
    if let Err(error) = unsafe { DwmSetIconicThumbnail(hwnd, bitmap, 0) } {
        let _ = unsafe { DeleteObject(bitmap.into()) };
        return Err(format!("Could not protect the private viewer thumbnail: {error}"));
    }
    if !unsafe { SetWindowSubclass(hwnd, Some(observe), 1, bitmap.0 as usize) }.as_bool() {
        let _ = unsafe { DeleteObject(bitmap.into()) };
        return Err("Could not track the private viewer on its window thread.".into());
    }
    viewer.revision += 1;
    viewer.reservation = Some(Reservation {
        hwnd: hwnd.0 as usize,
        bounds: Some(bounds),
        handling: 0,
        dragging: false,
        needs_flush: true,
        pending_previews: [false; 2],
        closing: false,
    });
    Ok(())
}

fn private_snapshot() -> Result<(u64, Option<Bounds>), String> {
    const CHANGING: &str = "The private viewer layout is changing.";
    let lock = || VIEWER.lock().map_err(|_| "Private screen protection is unavailable.");
    let mut viewer = lock()?;
    let revision = viewer.revision;
    let Some(r) = &viewer.reservation else {
        return Ok((revision, None));
    };
    if r.handling > 0
        || (!r.closing && (r.dragging || r.pending_previews.contains(&true)))
        || !physical_coordinates()
    {
        return Err(CHANGING.into());
    }
    let hwnd = HWND(r.hwnd as *mut _);
    if r.closing && unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(CHANGING.into());
    }
    if r.needs_flush {
        // GDI can still see the last composited desktop after GetWindowRect changes.
        // Wait outside the mutex so the GUI thread can deliver the next layout message.
        drop(viewer);
        unsafe { DwmFlush() }.map_err(|e| e.to_string())?;
        viewer = lock()?;
        if viewer.revision != revision {
            return Err(CHANGING.into());
        }
        if let Some(r) = viewer.reservation.as_mut() {
            if r.closing {
                viewer.reservation = None;
                viewer.revision += 1;
                return Ok((viewer.revision, None));
            }
            r.needs_flush = false;
        }
    }
    let actual = window_bounds(hwnd).filter(|b| b.width > 0 && b.height > 0).ok_or(CHANGING)?;
    if viewer.reservation.as_ref().and_then(|r| r.bounds) != Some(actual) {
        return Err(CHANGING.into());
    }
    Ok((revision, (!unsafe { IsIconic(hwnd) }.as_bool()).then_some(actual)))
}

#[derive(PartialEq)]
pub(super) struct Masks {
    revision: u64,
    rects: Vec<Bounds>,
}

pub(super) fn snapshot(hide_app: bool) -> Result<Masks, String> {
    let (revision, private) = private_snapshot()?;
    let mut rects: Vec<Bounds> = private.into_iter().collect();
    if hide_app {
        if !physical_coordinates() {
            return Err("Cannot map the viewer to display pixels.".into());
        }
        // The helper can keep watching the host in either normal app window.
        // A layout change during capture invalidates the frame.
        unsafe extern "system" fn own_window(hwnd: HWND, arg: LPARAM) -> BOOL {
            let mut pid = 0;
            unsafe {
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
            }
            if pid == std::process::id()
                && unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() }
            {
                let Some(bounds) = window_bounds(hwnd) else { return false.into() };
                unsafe { &mut *(arg.0 as *mut Vec<Bounds>) }.push(bounds);
            }
            true.into()
        }
        unsafe { EnumWindows(Some(own_window), LPARAM((&mut rects as *mut Vec<Bounds>) as isize)) }
            .map_err(|e| format!("Cannot map CoRuby viewer windows: {e}"))?;
    }
    Ok(Masks { revision, rects })
}

impl Masks {
    pub fn is_empty(&self) -> bool {
        self.rects.is_empty()
    }

    pub fn apply(&self, surface: Bounds, image: &mut image::RgbaImage) {
        for rect in &self.rects {
            let x = i64::from(rect.x) - i64::from(surface.x);
            let y = i64::from(rect.y) - i64::from(surface.y);
            let clip = |value: i64, max: u32| value.clamp(0, i64::from(max)) as usize;
            let left = clip(x, surface.width);
            let right = clip(x + i64::from(rect.width), surface.width);
            let top = clip(y, surface.height);
            let bottom = clip(y + i64::from(rect.height), surface.height);
            if left < right && top < bottom {
                let stride = image.width() as usize * 4;
                for row in image.chunks_exact_mut(stride).take(bottom).skip(top) {
                    row[left * 4..right * 4].fill(0);
                }
            }
        }
    }
}

/// Apply the same physical-pixel guard to local coding screenshots, recordings,
/// picker previews and live video before any image data leaves its capture thread.
pub(super) fn read_pixels(
    hide_app: bool,
    bounds: impl Fn() -> Option<Bounds>,
    read: impl FnOnce() -> Result<image::RgbaImage, String>,
) -> Result<image::RgbaImage, String> {
    let before = snapshot(hide_app);
    let geometry = before.as_ref().ok().filter(|m| !m.is_empty()).and_then(|_| bounds());
    let mut pixels = read()?;
    // Query again after the read. Never emit raw pixels across a protection or
    // monitor-layout transition, even when the image was already in flight.
    if let (Ok(before), Ok(after)) = (before, snapshot(hide_app))
        && before == after
    {
        if before.is_empty() {
            return Ok(pixels);
        }
        if let Some(surface) = geometry
            && geometry == bounds()
            && (surface.width, surface.height) == pixels.dimensions()
        {
            before.apply(surface, &mut pixels);
            return Ok(pixels);
        }
    }
    pixels.fill(0);
    Ok(pixels)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn masks_overlap_in_physical_pixels_before_downscaling() {
        let mut pixels = image::RgbaImage::from_pixel(20, 10, image::Rgba([230, 105, 95, 255]));
        let surface = Bounds { x: -20, y: 8, width: 20, height: 10 };
        let masks = Masks { revision: 1, rects: vec![Bounds { x: -30, y: 10, width: 15, height: 4 }] };
        masks.apply(surface, &mut pixels);
        for (x, y, pixel) in pixels.enumerate_pixels() {
            assert_eq!(pixel[0] == 0, x < 5 && (2..6).contains(&y));
        }
    }

    #[test]
    fn shell_preview_contains_one_opaque_synthetic_pixel() {
        use windows::Win32::Graphics::Gdi::{BITMAP, GetObjectW};
        let bitmap = preview_bitmap().unwrap();
        let mut info = BITMAP::default();
        unsafe {
            assert!(
                GetObjectW(
                    bitmap.into(),
                    size_of::<BITMAP>() as i32,
                    Some(std::ptr::from_mut(&mut info).cast())
                ) > 0
            );
            assert_eq!((info.bmWidth, info.bmHeight, info.bmBitsPixel), (1, 1, 32));
            assert_eq!(info.bmBits.cast::<u32>().read(), 0xff20_2020);
            assert!(DeleteObject(bitmap.into()).as_bool());
        }
    }

    #[test]
    fn moving_viewer_masks_settled_bounds_and_blacks_out_in_flight_captures() {
        use windows::{
            Win32::UI::{
                HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext},
                WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, GetWindowDisplayAffinity, SW_MINIMIZE, SW_RESTORE,
                    SWP_NOACTIVATE, SWP_NOSENDCHANGING, SWP_NOZORDER, SendMessageW, SetWindowPos, ShowWindow,
                    WS_EX_TOOLWINDOW, WS_POPUP,
                },
            },
            core::w,
        };
        unsafe {
            let prior = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!(""),
                WS_POPUP,
                20,
                20,
                96,
                72,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let original = window_bounds(hwnd);
            let initial_revision = private_snapshot().unwrap().0;
            protect_window(hwnd).unwrap();
            assert_eq!(private_snapshot().unwrap().1, original);
            preview_result(hwnd, 0, true);
            preview_result(hwnd, 1, true);
            // This hidden HWND is not a Shell preview request. DWM may accept or reject
            // either synthetic submission; acceptance does not imply a bitmap was displayed.
            let bitmap = preview_bitmap().unwrap();
            let accepted = [send_preview(hwnd, bitmap, 0), send_preview(hwnd, bitmap, 1)];
            assert!(DeleteObject(bitmap.into()).as_bool());
            let pending = || VIEWER.lock().unwrap().reservation.as_ref().unwrap().pending_previews;
            assert_eq!(pending(), accepted.map(|ok| !ok));
            assert_eq!(private_snapshot().is_ok(), accepted == [true, true]);
            preview_result(hwnd, 0, true);
            preview_result(hwnd, 1, true);
            SendMessageW(hwnd, WM_DWMSENDICONICTHUMBNAIL, None, Some(LPARAM((160 << 16) | 90)));
            assert!(private_snapshot().is_err(), "The outstanding Peek preview still blocks capture");
            SendMessageW(hwnd, WM_TIMER, Some(WPARAM(preview_result as *const () as usize)), None);
            assert_eq!(private_snapshot().is_ok(), pending() == [false, false]);
            // Exercise both recovery orders independently of the desktop compositor.
            for (first, second) in [(0, 1), (1, 0)] {
                preview_result(hwnd, 0, true);
                preview_result(hwnd, 1, true);
                preview_result(hwnd, first, false);
                assert!(private_snapshot().is_err(), "A single successful response cannot release capture");
                preview_result(hwnd, second, false);
                assert_eq!(private_snapshot().unwrap().1, original);
            }
            let mut affinity = u32::MAX;
            GetWindowDisplayAffinity(hwnd, &mut affinity).unwrap();
            assert_eq!(affinity, 0, "CoRuby pixel masking must not exclude the window from external capture");
            SetWindowPos(hwnd, None, 120, 160, 200, 190, SWP_NOACTIVATE | SWP_NOZORDER).unwrap();
            let viewer = Bounds { x: 120, y: 160, width: 200, height: 190 };
            assert_eq!(window_bounds(hwnd), Some(viewer));
            assert_eq!(private_snapshot().unwrap().1, Some(viewer));
            // Use the same reader as a coding display/window shot with a deterministic
            // source. The reserved HWND is hidden, so no real screen pixels are needed.
            let surface = Bounds {
                x: viewer.x - 1,
                y: viewer.y - 1,
                width: viewer.width + 2,
                height: viewer.height + 2,
            };
            let pixels = || {
                Ok(image::RgbaImage::from_pixel(
                    surface.width,
                    surface.height,
                    image::Rgba([175, 25, 60, 255]),
                ))
            };
            let shot = read_pixels(false, || Some(surface), pixels).unwrap();
            assert_eq!(shot.get_pixel(1, 1).0, [0; 4]);
            assert_eq!(shot.get_pixel(viewer.width, viewer.height).0, [0; 4]);
            assert_eq!(shot.get_pixel(0, 0).0, [175, 25, 60, 255]);
            SendMessageW(hwnd, WM_ENTERSIZEMOVE, None, None);
            assert!(private_snapshot().is_err());
            protect_window(hwnd).unwrap(); // Reauthorization during a drag keeps the same viewer.
            assert!(read_pixels(false, || Some(surface), pixels).unwrap().as_raw().iter().all(|v| *v == 0));
            SendMessageW(hwnd, WM_EXITSIZEMOVE, None, None);
            // A round trip during a read ends at the same bounds; the epoch must still invalidate it.
            let flags = SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSENDCHANGING;
            let stale = read_pixels(
                false,
                || Some(surface),
                || {
                    SetWindowPos(hwnd, None, 96, 96, 98, 70, flags).unwrap();
                    SetWindowPos(
                        hwnd,
                        None,
                        viewer.x,
                        viewer.y,
                        viewer.width as i32,
                        viewer.height as i32,
                        flags,
                    )
                    .unwrap();
                    pixels()
                },
            )
            .unwrap();
            assert!(stale.as_raw().iter().all(|v| *v == 0));
            assert_eq!(private_snapshot().unwrap().1, Some(viewer));
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
            assert_eq!(private_snapshot().unwrap().1, None);
            let _ = ShowWindow(hwnd, SW_RESTORE);
            assert_eq!(private_snapshot().unwrap().1, window_bounds(hwnd));
            SendMessageW(hwnd, WM_ENTERSIZEMOVE, None, None);
            preview_result(hwnd, 0, true);
            DestroyWindow(hwnd).unwrap();
            let (retired_revision, rect) = private_snapshot().unwrap();
            assert_eq!(rect, None);
            assert_ne!(initial_revision, retired_revision);
            SetThreadDpiAwarenessContext(prior);
        }
    }
}
