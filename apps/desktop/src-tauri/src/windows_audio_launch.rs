//! Keep the updater's short lifetime from breaking Windows process audio isolation.
use std::{
    ffi::OsString,
    os::windows::ffi::OsStrExt,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use windows::Win32::{
    System::{
        Com::{
            CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
            IDispatch, IServiceProvider,
        },
        Variant::VARIANT,
    },
    UI::{
        Shell::{
            IShellBrowser, IShellDispatch2, IShellFolderViewDual, IShellWindows, IsUserAnAdmin,
            SID_STopLevelBrowser, SVGIO_BACKGROUND, SWC_DESKTOP, SWFO_NEEDDISPATCH, ShellWindows,
        },
        WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId},
    },
};
use windows::core::{BSTR, Interface, Result};

const SHELL_LAUNCH: &str = "--coruby-desktop-launch=";

// The updater may forward the previous instance's arguments. A fresh marker
// prevents recursion while an old marker still permits repair after an update.
fn desktop_arguments(args: impl Iterator<Item = OsString>, now: u64) -> Option<String> {
    let mut background = false;
    for arg in args {
        let arg = arg.to_str()?;
        if arg == "--background" {
            background = true;
        } else {
            let started: u64 = arg.strip_prefix(SHELL_LAUNCH)?.parse().ok()?;
            if now.abs_diff(started) <= 60 {
                return None;
            }
        }
    }
    let prefix = if background { "--background " } else { "" };
    Some(format!("{prefix}{SHELL_LAUNCH}{now}"))
}

pub(super) fn prepare() -> bool {
    copilot_client::audio::remember_windows_launch_ancestry();
    // Connector commands, notification activations and development hosts retain their launch context.
    if tauri::is_dev() || unsafe { IsUserAnAdmin().as_bool() } {
        return false;
    }
    let mut shell_pid = 0;
    unsafe { GetWindowThreadProcessId(GetShellWindow(), Some(&mut shell_pid)) };
    if shell_pid == 0 || copilot_client::audio::windows_launch_predates_or_includes(shell_pid) != Some(false)
    {
        return false;
    }
    let Ok(executable) = std::env::current_exe() else { return false };
    let Ok(directory) = std::env::current_dir() else { return false };
    let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else { return false };
    let Some(arguments) = desktop_arguments(std::env::args_os().skip(1), now.as_secs()) else { return false };
    open_from_desktop(&executable, &directory, &arguments).is_ok()
}

fn wide(path: &Path) -> BSTR {
    BSTR::from_wide(&path.as_os_str().encode_wide().collect::<Vec<_>>())
}

// Microsoft's Execute In Explorer sample obtains the desktop view's automation object.
// This gives the new instance a verifiable desktop parent before any call or window opens.
fn open_from_desktop(executable: &Path, directory: &Path, arguments: &str) -> Result<()> {
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = (|| {
            let windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)?;
            let empty = VARIANT::default();
            let mut hwnd = 0;
            let desktop = windows.FindWindowSW(&empty, &empty, SWC_DESKTOP, &mut hwnd, SWFO_NEEDDISPATCH)?;
            let services: IServiceProvider = desktop.cast()?;
            let browser: IShellBrowser = services.QueryService(&SID_STopLevelBrowser)?;
            let background: IDispatch = browser.QueryActiveShellView()?.GetItemObject(SVGIO_BACKGROUND)?;
            let view: IShellFolderViewDual = background.cast()?;
            let shell: IShellDispatch2 = view.Application()?.cast()?;
            shell.ShellExecute(
                &wide(executable),
                &BSTR::from(arguments).into(),
                &wide(directory).into(),
                &empty,
                &empty,
            )
        })();
        CoUninitialize();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirects_normal_and_background_starts_once_and_preserves_other_activations() {
        let args = |values: &[&str]| desktop_arguments(values.iter().map(OsString::from), 100);
        assert_eq!(args(&[]).as_deref(), Some("--coruby-desktop-launch=100"));
        assert_eq!(
            args(&["--background", "--coruby-desktop-launch=1"]).as_deref(),
            Some("--background --coruby-desktop-launch=100")
        );
        assert_eq!(args(&["--coruby-desktop-launch=99"]), None);
        assert_eq!(args(&["--calendar-reminder", "coruby-calendar://open"]), None);
    }
}
