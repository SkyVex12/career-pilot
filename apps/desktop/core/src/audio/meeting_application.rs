//! Explicit WASAPI application capture. A selection names one live process by PID and
//! creation time. Only an unambiguous render session on the chosen device can offer it.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use windows::Win32::Foundation::{
    E_FAIL, ERROR_NO_MORE_FILES, FILETIME, HANDLE, S_FALSE, S_OK, WAIT_TIMEOUT,
};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::System::Diagnostics::ToolHelp::*;
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::*;
use windows_core::{Error, HSTRING, Interface, PWSTR, Result};

use super::{Apartment, OwnedHandle};

#[derive(Clone, Debug, serde::Serialize)]
pub struct MeetingApplication {
    pub id: String,
    pub name: String,
}

const GONE: &str =
    "The selected meeting application closed or changed. Choose a call audio source in Live audio.";
const MISSING_SESSION: &str =
    "The selected application is no longer playing on this output. Choose a call audio source in Live audio.";

pub fn meeting_applications(output_id: Option<&str>) -> std::result::Result<Vec<MeetingApplication>, String> {
    let id = output_id.filter(|id| !id.is_empty()).map(str::to_owned);
    std::thread::spawn(move || -> Result<_> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        }
        let _apartment = Apartment;
        let sessions = render_pids(id.as_deref())?;
        let mut apps = Vec::new();
        for pid in sessions {
            if let Ok((_, app)) = SelectedProcess::identify(pid) {
                apps.push(app);
            }
        }
        apps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
        Ok(apps)
    })
    .join()
    .map_err(|_| "Could not list Windows audio applications.".to_owned())?
    .map_err(|e| e.to_string())
}

fn render_pids(id: Option<&str>) -> Result<Vec<u32>> {
    unsafe {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = match id {
            Some(id) => enumerator.GetDevice(&HSTRING::from(id.strip_prefix("wasapi:").ok_or(E_FAIL)?))?,
            None => enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?,
        };
        let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
        let sessions = manager.GetSessionEnumerator()?;
        let mut active = BTreeMap::<u32, bool>::new();
        for index in 0..sessions.GetCount()? {
            let control: IAudioSessionControl2 = sessions.GetSession(index)?.cast()?;
            if control.GetState()? != AudioSessionStateActive {
                continue;
            }
            // The generated GetProcessId wrapper considers AUDCLNT_S_NO_SINGLE_PROCESS a
            // success; that PID is merely the first process of a shared session. Preserve HRESULT.
            let mut pid = 0;
            let vtable = control.vtable();
            let system = (vtable.IsSystemSoundsSession)(control.as_raw());
            let result = (vtable.GetProcessId)(control.as_raw(), &mut pid);
            if pid > 4 {
                let eligible = system == S_FALSE && result == S_OK;
                *active.entry(pid).or_insert(true) &= eligible;
            }
        }
        Ok(active.into_iter().filter_map(|(pid, eligible)| eligible.then_some(pid)).collect())
    }
}

fn parents() -> Result<HashMap<u32, u32>> {
    unsafe {
        let snapshot = OwnedHandle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?);
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        Process32FirstW(snapshot.0, &mut entry)?;
        let mut parents = HashMap::new();
        loop {
            parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            match Process32NextW(snapshot.0, &mut entry) {
                Ok(()) => (),
                Err(error) if error.code() == ERROR_NO_MORE_FILES.to_hresult() => break,
                Err(error) => return Err(error),
            }
        }
        Ok(parents)
    }
}

fn born(handle: HANDLE) -> Result<u64> {
    let (mut created, mut exited, mut kernel, mut user) =
        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    unsafe {
        GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user)?;
    }
    Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

fn session_id(pid: u32) -> Result<u32> {
    let mut session = 0;
    unsafe {
        ProcessIdToSessionId(pid, &mut session)?;
    }
    Ok(session)
}

/// Walk from the younger process until reaching an ancestor older than the other process.
/// A missing parent, reused parent PID, cycle or inaccessible chain cannot prove separation.
fn separate_trees(
    mut child: u32,
    mut child_birth: u64,
    other: u32,
    other_birth: u64,
    parents: &HashMap<u32, u32>,
) -> bool {
    let mut visited = HashSet::new();
    while visited.insert(child) {
        if child == other {
            return false;
        }
        if child_birth < other_birth {
            return true;
        }
        let Some(&parent) = parents.get(&child) else {
            return false;
        };
        if parent == 0 {
            return true;
        }
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, parent) }) else {
            return false;
        };
        let Ok(parent_birth) = born(OwnedHandle(handle).0) else {
            return false;
        };
        if parent_birth > child_birth {
            return false;
        }
        child = parent;
        child_birth = parent_birth;
    }
    false
}

pub(super) struct SelectedProcess {
    pub(super) pid: u32,
    handle: OwnedHandle,
}

impl SelectedProcess {
    fn identify(pid: u32) -> Result<(Self, MeetingApplication)> {
        let own = std::process::id();
        if pid <= 4 || pid == own || session_id(pid)? != session_id(own)? {
            return Err(E_FAIL.into());
        }
        let handle = OwnedHandle(unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, pid)?
        });
        let birth = born(handle.0)?;
        let own_birth = born(unsafe { GetCurrentProcess() })?;
        if birth == own_birth {
            return Err(E_FAIL.into());
        }
        // Take the snapshot only after pinning the candidate. Never associate a recycled
        // PID with the previous process's parent chain.
        let parents = parents()?;
        let separate = if birth > own_birth {
            separate_trees(pid, birth, own, own_birth, &parents)
        } else {
            separate_trees(own, own_birth, pid, birth, &parents)
        };
        if !separate {
            return Err(E_FAIL.into());
        }
        let mut path = vec![0u16; 32768];
        let mut length = path.len() as u32;
        unsafe {
            QueryFullProcessImageNameW(handle.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut length)?;
        }
        let image = String::from_utf16_lossy(&path[..length as usize]);
        let name = Path::new(&image).file_name().and_then(|name| name.to_str()).ok_or(E_FAIL)?;
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "audiodg.exe" | "svchost.exe" | "services.exe" | "system" | "explorer.exe" | "csrss.exe"
        ) {
            return Err(E_FAIL.into());
        }
        let selected = Self { pid, handle };
        selected.validate()?;
        Ok((selected, MeetingApplication { id: format!("{pid}:{birth}"), name: format!("{name} ({pid})") }))
    }

    pub(super) fn open(id: &str, endpoint: &str) -> Result<Self> {
        let (pid, _) = id.split_once(':').ok_or(E_FAIL)?;
        let pid = pid.parse().map_err(|_| Error::from_hresult(E_FAIL))?;
        let (process, candidate) = Self::identify(pid).map_err(|_| Error::new(E_FAIL, GONE))?;
        if candidate.id != id {
            return Err(Error::new(E_FAIL, GONE));
        }
        if !render_pids(Some(endpoint))?.contains(&pid) {
            return Err(Error::new(E_FAIL, MISSING_SESSION));
        }
        process.validate()?;
        Ok(process)
    }

    pub(super) fn validate(&self) -> Result<()> {
        if unsafe { WaitForSingleObject(self.handle.0, 0) } != WAIT_TIMEOUT {
            return Err(Error::new(E_FAIL, GONE));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[test]
    fn rejects_own_tree_in_both_directions_and_system_pids() {
        let own = std::process::id();
        let parent = parents().unwrap()[&own];
        let mut child = Command::new("cmd.exe")
            .args(["/d", "/q"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let descendant_rejected = SelectedProcess::identify(child.id()).is_err();
        drop(child.stdin.take());
        child.wait().unwrap();
        assert!(descendant_rejected);
        for pid in [0, 4, own, parent] {
            assert!(SelectedProcess::identify(pid).is_err(), "accepted unsafe scope {pid}");
        }
    }
}
