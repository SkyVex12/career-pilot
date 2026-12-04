//! Select microphone-using meeting windows before querying their accessibility providers.
use std::collections::{BTreeMap, BTreeSet};
use windows::Win32::{
    Foundation::{CloseHandle, HWND, LPARAM},
    System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW},
    UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    },
};
use windows_core::{BOOL, PWSTR};

pub(super) fn executable(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 32768];
        let mut length = buf.len() as u32;
        let result =
            QueryFullProcessImageNameW(handle, Default::default(), PWSTR(buf.as_mut_ptr()), &mut length);
        let _ = CloseHandle(handle);
        result.ok()?;
        Some(String::from_utf16_lossy(&buf[..length as usize]).rsplit('\\').next()?.to_lowercase())
    }
}

/// Keep z-order, putting the foreground window and active capture process first.
pub(super) fn microphone_windows(exe: &str, input_pids: &BTreeSet<u32>) -> windows_core::Result<Vec<HWND>> {
    unsafe extern "system" fn collect(window: HWND, context: LPARAM) -> BOOL {
        if unsafe { IsWindowVisible(window).as_bool() && !IsIconic(window).as_bool() } {
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
            if pid != 0 && pid != std::process::id() {
                let windows = unsafe { &mut *(context.0 as *mut Vec<(HWND, u32)>) };
                windows.push((window, pid));
            }
        }
        BOOL(1)
    }
    let mut windows: Vec<(HWND, u32)> = Vec::new();
    unsafe { EnumWindows(Some(collect), LPARAM((&raw mut windows) as isize))? };
    let foreground = unsafe { GetForegroundWindow() };
    let mut executables = BTreeMap::new();
    windows.retain(|(_, pid)| {
        executables.entry(*pid).or_insert_with(|| executable(*pid)).as_deref() == Some(exe)
    });
    windows.sort_by_key(|(window, pid)| (*window != foreground, !input_pids.contains(pid)));
    Ok(windows.into_iter().map(|(window, _)| window).collect())
}
