//! GDI desktop pixels omit the hardware cursor. Composite the visible cursor over
//! existing pixels from the selected display, including alpha and monochrome masks.
use image::RgbaImage;
use std::{mem::size_of, ptr::null_mut};
use windows::Win32::{
    Graphics::Gdi::{
        BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, GdiFlush, GetMonitorInfoW, GetObjectW, HBITMAP, HDC, HGDIOBJ,
        MONITOR_DEFAULTTONULL, MONITORINFO, MonitorFromPoint, SelectObject,
    },
    UI::WindowsAndMessaging::{
        CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GA_ROOT, GetAncestor, GetCursorInfo, GetIconInfo,
        GetWindowDisplayAffinity, HCURSOR, ICONINFO, WindowFromPoint,
    },
};

struct CursorInfo(ICONINFO);
impl Drop for CursorInfo {
    fn drop(&mut self) {
        for bitmap in [self.0.hbmMask, self.0.hbmColor] {
            if !bitmap.is_invalid() {
                unsafe {
                    let _ = DeleteObject(bitmap.into());
                }
            }
        }
    }
}

struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}
impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            let _ = SelectObject(self.dc, self.previous);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

pub(super) fn draw(image: &mut RgbaImage, selected_monitor_id: u32) {
    unsafe {
        let mut cursor = CURSORINFO { cbSize: size_of::<CURSORINFO>() as u32, ..Default::default() };
        if GetCursorInfo(&mut cursor).is_err()
            || cursor.flags != CURSOR_SHOWING
            || cursor.hCursor.is_invalid()
        {
            return;
        }
        let monitor = MonitorFromPoint(cursor.ptScreenPos, MONITOR_DEFAULTTONULL);
        // xcap's Windows monitor id is the HMONITOR value truncated to u32.
        if monitor.is_invalid() || monitor.0 as u32 != selected_monitor_id {
            return;
        }
        let mut geometry = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(monitor, &mut geometry).as_bool() {
            return;
        }
        let x = cursor.ptScreenPos.x - geometry.rcMonitor.left;
        let y = cursor.ptScreenPos.y - geometry.rcMonitor.top;
        if x < 0 || y < 0 || x >= image.width() as i32 || y >= image.height() as i32 {
            return;
        }
        let root = GetAncestor(WindowFromPoint(cursor.ptScreenPos), GA_ROOT);
        let mut affinity = 0;
        if !root.is_invalid() && GetWindowDisplayAffinity(root, &mut affinity).is_ok() && affinity != 0 {
            return;
        }
        composite(image, (x, y), cursor.hCursor);
    }
}

fn composite(image: &mut RgbaImage, (x, y): (i32, i32), cursor: HCURSOR) {
    unsafe {
        let mut info = CursorInfo(ICONINFO::default());
        if GetIconInfo(cursor.into(), &mut info.0).is_err() {
            return;
        }
        let mono = info.0.hbmColor.is_invalid();
        let shape = if mono { info.0.hbmMask } else { info.0.hbmColor };
        let mut bitmap = BITMAP::default();
        if GetObjectW(shape.into(), size_of::<BITMAP>() as i32, Some((&raw mut bitmap).cast())) == 0 {
            return;
        }
        let width = bitmap.bmWidth;
        let height = if mono { bitmap.bmHeight / 2 } else { bitmap.bmHeight };
        if !(1..=512).contains(&width) || !(1..=512).contains(&height) {
            return;
        }
        let left = x - info.0.xHotspot as i32;
        let top = y - info.0.yHotspot as i32;
        let dib = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let dc = CreateCompatibleDC(None);
        if dc.is_invalid() {
            return;
        }
        let mut bits = null_mut();
        let Ok(bitmap) = CreateDIBSection(Some(dc), &dib, DIB_RGB_COLORS, &mut bits, None, 0) else {
            let _ = DeleteDC(dc);
            return;
        };
        let _surface = Surface { dc, bitmap, previous: SelectObject(dc, bitmap.into()) };
        if bits.is_null() {
            return;
        }
        let pixels = std::slice::from_raw_parts_mut(bits.cast::<[u8; 4]>(), (width * height) as usize);
        let clip_x = (-left).max(0)..width.min(image.width() as i32 - left);
        let clip_y = (-top).max(0)..height.min(image.height() as i32 - top);
        for row in clip_y.clone() {
            for col in clip_x.clone() {
                let [r, g, b, _] = image.get_pixel((left + col) as u32, (top + row) as u32).0;
                pixels[(row * width + col) as usize] = [b, g, r, 255];
            }
        }
        if DrawIconEx(dc, 0, 0, cursor.into(), width, height, 0, None, DI_NORMAL).is_err() {
            return;
        }
        if !GdiFlush().as_bool() {
            return;
        }
        for row in clip_y {
            for col in clip_x.clone() {
                let [b, g, r, _] = pixels[(row * width + col) as usize];
                image.put_pixel((left + col) as u32, (top + row) as u32, image::Rgba([r, g, b, 255]));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::{IDC_ARROW, LoadCursorW};

    #[test]
    fn draws_cursor_over_synthetic_selected_display_and_clips_at_its_edges() {
        let cursor = unsafe { LoadCursorW(None, IDC_ARROW).unwrap() };
        let background = image::Rgba([81, 94, 108, 255]);
        let mut frame = RgbaImage::from_pixel(320, 240, background);
        composite(&mut frame, (100, 80), cursor);
        let changed = frame.enumerate_pixels().filter(|(_, _, pixel)| **pixel != background).count();
        assert!(changed > 10);
        assert_eq!(frame.get_pixel(0, 0), &background);
        composite(&mut frame, (319, 239), cursor);
        assert_eq!(frame.dimensions(), (320, 240));
    }
}
