//! Keep the call banner clear of other compact floating windows on its monitor.
use windows::Win32::{
    Foundation::{HWND, LPARAM, RECT},
    Graphics::{
        Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute},
        Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow},
    },
    UI::{
        HiDpi::GetDpiForWindow,
        WindowsAndMessaging::{
            EnumWindows, GWL_EXSTYLE, GWL_STYLE, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId,
            IsIconic, IsWindowVisible, KillTimer, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SetTimer,
            SetWindowPos, WS_CAPTION, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
        },
    },
};
use windows_core::BOOL;

const GAP_DIP: f64 = 8.0;
// Zoom and browser extensions can draw a notice inside the call app with no separate HWND.
const CALL_APP_TOP_DIP: f64 = 104.0;
const STACK_TIMER_ID: usize = 0x4352_4259;

#[derive(Clone, Copy)]
struct Bounds {
    left: i64,
    top: i64,
    right: i64,
    bottom: i64,
}

impl From<RECT> for Bounds {
    fn from(rect: RECT) -> Self {
        Self {
            left: rect.left.into(),
            top: rect.top.into(),
            right: rect.right.into(),
            bottom: rect.bottom.into(),
        }
    }
}

impl Bounds {
    fn sized(x: i64, y: i64, w: i64, h: i64) -> Self {
        Self { left: x, top: y, right: x + w, bottom: y + h }
    }
    fn intersects(self, other: Self) -> bool {
        self.left < other.right
            && self.right > other.left
            && self.top < other.bottom
            && self.bottom > other.top
    }
    fn compact_notice(self, scale: f64) -> bool {
        let w = (self.right - self.left) as f64 / scale;
        let h = (self.bottom - self.top) as f64 / scale;
        (96.0..=720.0).contains(&w) && (24.0..=220.0).contains(&h) && w >= h * 1.4
    }
}

struct Nearby {
    area: Bounds,
    scale: f64,
    notices: Vec<Bounds>,
}

unsafe extern "system" fn collect_window(hwnd: HWND, data: LPARAM) -> BOOL {
    let nearby = unsafe { &mut *(data.0 as *mut Nearby) };
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0
            || pid == std::process::id()
            || !IsWindowVisible(hwnd).as_bool()
            || IsIconic(hwnd).as_bool()
        {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return BOOL(1);
        }
        let bounds = Bounds::from(rect);
        if !bounds.intersects(nearby.area) || !bounds.compact_notice(nearby.scale) {
            return BOOL(1);
        }
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let floating = ex & (WS_EX_TOPMOST.0 | WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) != 0
            || (style & WS_POPUP.0 != 0 && style & WS_CAPTION.0 == 0);
        if !floating {
            return BOOL(1);
        }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&raw mut cloaked).cast(), size_of::<u32>() as u32)
            .is_ok()
            && cloaked != 0
        {
            return BOOL(1);
        }
        nearby.notices.push(bounds);
    }
    BOOL(1)
}

fn find_slot(work: Bounds, banner: Bounds, mut notices: Vec<Bounds>, gap: i64) -> (i32, i32) {
    let w = banner.right - banner.left;
    let h = banner.bottom - banner.top;
    let original = (banner.left as i32, banner.top as i32);
    // Inflate blockers once so that a neighboring slot includes the visual gap in either direction.
    for rect in &mut notices {
        rect.left -= gap;
        rect.top -= gap;
        rect.right += gap;
        rect.bottom += gap;
    }
    if !notices.iter().any(|notice| notice.intersects(banner)) {
        return original;
    }

    // Keep the right edge aligned while there is space below a stack. A short work area
    // can fit a neighboring column instead. Check it before sacrificing vertical clearance.
    let mut columns: Vec<i64> =
        notices.iter().map(|r| r.left - w).filter(|&x| x >= work.left && x < banner.left).collect();
    columns.push(banner.left);
    columns.sort_unstable_by(|a, b| b.cmp(a));
    columns.dedup();
    notices.sort_unstable_by_key(|r| r.top);
    for start_y in [banner.top, work.top] {
        for &x in &columns {
            let mut y = start_y;
            for other in &notices {
                if other.intersects(Bounds::sized(x, y, w, h)) {
                    y = other.bottom;
                }
            }
            if y + h <= work.bottom && x + w <= work.right {
                return (x as i32, y as i32);
            }
        }
    }
    original
}

fn available_slot(work: Bounds, banner: Bounds, scale: f64) -> (i32, i32) {
    let mut nearby = Nearby { area: work, scale, notices: Vec::new() };
    // EnumWindows calls the callback synchronously; the borrow ends when it returns.
    let _ = unsafe { EnumWindows(Some(collect_window), LPARAM((&raw mut nearby) as isize)) };
    find_slot(work, banner, nearby.notices, (GAP_DIP * scale).round() as i64)
}

fn reserved_top(origin: i32, work_height: u32, banner_height: u32, scale: f64) -> i32 {
    let inset = ((CALL_APP_TOP_DIP * scale).round() as u32).min(work_height.saturating_sub(banner_height));
    origin.saturating_add_unsigned(inset)
}

pub(super) fn initial_slot(
    origin: (i32, i32),
    area: (u32, u32),
    size: (u32, u32),
    anchor: (i32, i32),
    scale: f64,
    reserve_top_row: bool,
) -> (i32, i32) {
    let work = Bounds::sized(origin.0.into(), origin.1.into(), area.0.into(), area.1.into());
    let y = if reserve_top_row { reserved_top(origin.1, area.1, size.1, scale) } else { anchor.1 };
    let banner = Bounds::sized(anchor.0.into(), y.into(), size.0.into(), size.1.into());
    available_slot(work, banner, scale)
}

// This window-owned timer runs on the UI thread only while the banner is visible. A later notice
// can move it, but removing an unrelated notice never moves the button away from the pointer.
pub(super) fn watch(window: &tauri::WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            SetTimer(Some(HWND(hwnd.0)), STACK_TIMER_ID, 200, Some(check_visible));
        }
    }
}

unsafe extern "system" fn check_visible(hwnd: HWND, _message: u32, timer: usize, _time: u32) {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            let _ = KillTimer(Some(hwnd), timer);
            return;
        }
        let mut rect = RECT::default();
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetWindowRect(hwnd, &mut rect).is_err()
            || !GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &raw mut info).as_bool()
        {
            return;
        }
        let dpi = GetDpiForWindow(hwnd);
        if dpi == 0 {
            return;
        }
        let (x, y) = available_slot(info.rcWork.into(), rect.into(), f64::from(dpi) / 96.0);
        if (x, y) != (rect.left, rect.top) {
            let _ = SetWindowPos(hwnd, None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_below_a_late_notice_and_an_unordered_stack_without_jumping_back() {
        let work = Bounds::sized(0, 0, 1920, 1032);
        let banner = Bounds::sized(1604, 84, 300, 60);
        let first = Bounds::sized(1540, 16, 364, 84);
        let second = Bounds::sized(1530, 104, 374, 96);
        assert_eq!(find_slot(work, banner, vec![second, first], 8), (1604, 208));
        let moved = Bounds::sized(1604, 208, 300, 60);
        assert_eq!(find_slot(work, moved, vec![], 8), (1604, 208));
        assert_eq!(find_slot(work, moved, vec![first, second], 8), (1604, 208));
    }

    #[test]
    fn reserved_row_clears_a_composited_notice_and_scales_on_secondary_monitors() {
        assert_eq!(reserved_top(0, 1032, 60, 1.0), 104);
        assert_eq!(reserved_top(-200, 1440, 90, 1.5), -44);
        assert_eq!(reserved_top(30, 100, 60, 1.0), 70);
        let work = Bounds::sized(0, 0, 1920, 1032);
        let banner = Bounds::sized(1604, 104, 300, 60);
        assert_eq!(find_slot(work, banner, vec![Bounds::sized(1536, 28, 360, 68)], 8), (1604, 104));
    }

    #[test]
    fn ignores_disjoint_notices_and_normal_app_or_taskbar_sizes() {
        let work = Bounds::sized(-1920, -100, 1920, 1080);
        let banner = Bounds::sized(-400, 16, 376, 75);
        assert_eq!(find_slot(work, banner, vec![Bounds::sized(-1700, 16, 480, 72)], 10), (-400, 16));
        assert!(!work.compact_notice(1.25));
        assert!(!Bounds::sized(-1920, 980, 1920, 50).compact_notice(1.25));
        assert!(Bounds::sized(-480, -80, 450, 74).compact_notice(1.25));
    }

    #[test]
    fn moves_to_the_left_on_short_work_areas() {
        let work = Bounds::sized(0, 0, 900, 152);
        let banner = Bounds::sized(584, 84, 300, 60);
        assert_eq!(find_slot(work, banner, vec![Bounds::sized(520, 12, 360, 132)], 8), (212, 84));
    }
}
