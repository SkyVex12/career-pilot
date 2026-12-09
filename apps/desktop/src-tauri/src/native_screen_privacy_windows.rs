//! The private viewer owns a fixed physical rectangle. Mask it even when GDI ignores
//! display affinity. Only native code can install the reservation, before the first paint.
use std::sync::Mutex;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::Dwm::{
            DWMWA_DISALLOW_PEEK, DWMWA_EXCLUDED_FROM_PEEK, DWMWA_FORCE_ICONIC_REPRESENTATION,
            DWMWA_HAS_ICONIC_BITMAP, DWMWA_TRANSITIONS_FORCEDISABLED, DwmFlush, DwmSetWindowAttribute,
        },
        UI::{
            HiDpi::{
                DPI_AWARENESS_PER_MONITOR_AWARE, GetAwarenessFromDpiAwarenessContext,
                GetThreadDpiAwarenessContext,
            },
            Shell::{DefSubclassProc, SetWindowSubclass},
            WindowsAndMessaging::{
                EnumWindows, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
                SWP_NOMOVE, SWP_NOSIZE, WINDOWPOS, WM_NCDESTROY, WM_WINDOWPOSCHANGED, WM_WINDOWPOSCHANGING,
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
    bounds: Bounds,
    valid: bool,
    closing: bool,
}

struct Viewer {
    revision: u64,
    reservation: Option<Reservation>,
}
static VIEWER: Mutex<Viewer> = Mutex::new(Viewer { revision: 0, reservation: None });

/// Pin the rectangle before Windows composites a move (including keyboard snapping).
/// If Windows forces a different layout, suppress every affected frame until the window closes.
unsafe extern "system" fn pin(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM, _: usize, _: usize) -> LRESULT {
    if msg == WM_WINDOWPOSCHANGING && l.0 != 0 {
        unsafe {
            (*(l.0 as *mut WINDOWPOS)).flags |= SWP_NOMOVE | SWP_NOSIZE;
        }
    }
    let result = unsafe { DefSubclassProc(hwnd, msg, w, l) };
    if matches!(msg, WM_WINDOWPOSCHANGED | WM_NCDESTROY) {
        let actual = window_bounds(hwnd);
        if let Ok(mut viewer) = VIEWER.lock()
            && let Some(r) = viewer.reservation.as_mut().filter(|r| r.hwnd == hwnd.0 as usize)
        {
            if msg == WM_NCDESTROY {
                r.closing = true;
            } else if Some(r.bounds) != actual {
                r.valid = false;
            } else {
                return result;
            }
            viewer.revision += 1;
        }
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
    let bounds = window_bounds(hwnd)
        .filter(|b| b.width > 0 && b.height > 0)
        .ok_or("Could not reserve the private viewer rectangle.")?;
    // Prevent Shell thumbnails, Peek and compositor show/close animations from
    // painting the private video outside the fixed rectangle.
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
    if let Some(r) = &viewer.reservation {
        return if r.hwnd == hwnd.0 as usize && r.valid && !r.closing && r.bounds == bounds {
            Ok(())
        } else {
            Err("Close the previous private viewer before opening another.".into())
        };
    }
    if !unsafe { SetWindowSubclass(hwnd, Some(pin), 1, 0) }.as_bool() {
        return Err("Could not pin the private viewer on its window thread.".into());
    }
    viewer.revision += 1;
    viewer.reservation = Some(Reservation { hwnd: hwnd.0 as usize, bounds, valid: true, closing: false });
    Ok(())
}

fn private_snapshot() -> Result<(u64, Option<Bounds>), String> {
    let mut viewer = VIEWER.lock().map_err(|_| "Private screen protection is unavailable.")?;
    if let Some(r) = &viewer.reservation {
        let hwnd = HWND(r.hwnd as *mut _);
        if r.closing && !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            // Capture frames spanning destruction drop on the revision check below.
            unsafe { DwmFlush() }.map_err(|e| e.to_string())?;
            viewer.revision += 1;
            viewer.reservation = None;
        } else if !r.valid || !physical_coordinates() || (!r.closing && window_bounds(hwnd) != Some(r.bounds))
        {
            return Err(
                "The private viewer moved outside its reserved pixels. Reopen it before sharing.".into()
            );
        }
    }
    Ok((viewer.revision, viewer.reservation.as_ref().map(|r| r.bounds)))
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
    fn viewer_reservation_pins_its_pixels_before_show_and_retires_after_close() {
        use windows::{
            Win32::UI::{
                HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext},
                WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, SWP_NOACTIVATE, SWP_NOSENDCHANGING, SWP_NOZORDER,
                    SetWindowPos, WS_EX_TOOLWINDOW, WS_POPUP,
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
            SetWindowPos(hwnd, None, 120, 160, 200, 190, SWP_NOACTIVATE | SWP_NOZORDER).unwrap();
            assert_eq!(window_bounds(hwnd), original);
            assert_eq!(private_snapshot().unwrap().1, original);
            // Use the same reader as a coding display/window shot with a deterministic
            // source. The reserved HWND is hidden, so no real screen pixels are needed.
            let viewer = original.unwrap();
            let surface = Bounds {
                x: viewer.x - 1,
                y: viewer.y - 1,
                width: viewer.width + 2,
                height: viewer.height + 2,
            };
            let screenshot = || {
                read_pixels(
                    false,
                    || Some(surface),
                    || {
                        Ok(image::RgbaImage::from_pixel(
                            surface.width,
                            surface.height,
                            image::Rgba([175, 25, 60, 255]),
                        ))
                    },
                )
                .unwrap()
            };
            let shot = screenshot();
            assert_eq!(shot.get_pixel(1, 1).0, [0; 4]);
            assert_eq!(shot.get_pixel(viewer.width, viewer.height).0, [0; 4]);
            assert_eq!(shot.get_pixel(0, 0).0, [175, 25, 60, 255]);
            // Simulate a forced window-manager layout which skips WM_WINDOWPOSCHANGING.
            SetWindowPos(hwnd, None, 96, 96, 98, 70, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSENDCHANGING)
                .unwrap();
            assert!(private_snapshot().is_err());
            assert!(screenshot().as_raw().iter().all(|byte| *byte == 0));
            DestroyWindow(hwnd).unwrap();
            let (retired_revision, rect) = private_snapshot().unwrap();
            assert_eq!(rect, None);
            assert_ne!(initial_revision, retired_revision);
            SetThreadDpiAwarenessContext(prior);
        }
    }
}
