//! Build the selected output from process loopbacks. A Windows process loopback has no
//! device selector, so only admit process trees whose render sessions belong to this output.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    E_FAIL, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES, ERROR_NOT_FOUND, ERROR_RETRY, FILETIME, HANDLE,
    PROPERTYKEY, S_FALSE, S_OK, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree};
use windows::Win32::System::Diagnostics::ToolHelp::*;
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::*;
use windows_core::{BOOL, Error, GUID, Interface, PCWSTR, PWSTR, Ref, Result, implement};

use super::OwnedHandle;

#[path = "windows_launch_ancestry.rs"]
pub(super) mod ancestry;

const AMBIGUOUS: &str = "A playback app is using more than one output. CoRuby can't isolate this audio.";
const SHARED: &str = "Windows can't identify every app in a shared audio session.";
const UNKNOWN: &str = "Windows can't separate an app playing on this output from CoRuby audio.";
const GONE: &str = "The playback app closed.";
const OUTPUT_GONE: &str = "The selected audio output disconnected.";
const SOURCE_CHANGED: &str = "The Windows audio routing changed during discovery.";

fn owned_string(pointer: PWSTR) -> Result<String> {
    if pointer.is_null() {
        return Err(E_FAIL.into());
    }
    let value = unsafe { pointer.to_string() }.map_err(|_| Error::from_hresult(E_FAIL));
    unsafe { CoTaskMemFree(Some(pointer.0.cast())) };
    value
}

#[derive(Default)]
struct Changes {
    epoch: AtomicU64,
    safety: AtomicU64,
    topology: AtomicU64,
}

impl Changes {
    fn session(&self, unsafe_route: bool) {
        if unsafe_route {
            self.safety.fetch_add(1, Ordering::SeqCst);
        }
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }

    fn topology(&self) {
        self.topology.fetch_add(1, Ordering::SeqCst);
        self.session(true);
    }
}

#[implement(IMMNotificationClient)]
struct DevicesChanged(Arc<Changes>);

impl IMMNotificationClient_Impl for DevicesChanged_Impl {
    fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> Result<()> {
        self.0.topology();
        Ok(())
    }

    fn OnDeviceAdded(&self, _: &PCWSTR) -> Result<()> {
        self.0.topology();
        Ok(())
    }

    fn OnDeviceRemoved(&self, _: &PCWSTR) -> Result<()> {
        self.0.topology();
        Ok(())
    }

    fn OnDefaultDeviceChanged(&self, _: EDataFlow, _: ERole, _: &PCWSTR) -> Result<()> {
        // The caller separately watches the bound endpoint, including default-output changes.
        Ok(())
    }

    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> {
        Ok(())
    }
}

#[implement(IAudioSessionNotification)]
struct SessionsChanged {
    changes: Arc<Changes>,
    created: Sender<IAudioSessionControl>,
    selected: bool,
}

impl IAudioSessionNotification_Impl for SessionsChanged_Impl {
    fn OnSessionCreated(&self, session: Ref<IAudioSessionControl>) -> Result<()> {
        if let Some(session) = session.as_ref() {
            // The session enumerator alone can miss sessions. Retain the notification's
            // reference, on the worker's MTA, until the inventory has examined it.
            let _ = self.created.send(session.clone());
        }
        self.changes.session(!self.selected);
        Ok(())
    }
}

#[implement(IAudioSessionEvents)]
struct SessionActivity {
    changes: Arc<Changes>,
    unsafe_route: bool,
}

impl IAudioSessionEvents_Impl for SessionActivity_Impl {
    fn OnStateChanged(&self, _: AudioSessionState) -> Result<()> {
        self.changes.session(self.unsafe_route);
        Ok(())
    }
    fn OnSessionDisconnected(&self, _: AudioSessionDisconnectReason) -> Result<()> {
        self.changes.session(self.unsafe_route);
        Ok(())
    }
    fn OnDisplayNameChanged(&self, _: &PCWSTR, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnIconPathChanged(&self, _: &PCWSTR, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnGroupingParamChanged(&self, _: *const GUID, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnSimpleVolumeChanged(&self, _: f32, _: BOOL, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnChannelVolumeChanged(&self, _: u32, _: *const f32, _: u32, _: *const GUID) -> Result<()> {
        Ok(())
    }
}

// Notifications and synchronous enumeration are independent observations of the same
// route. Establish the first baseline without reporting a change.
fn observed_change<T: PartialEq>(previous: &mut Option<T>, current: T) -> bool {
    if previous.as_ref() == Some(&current) {
        return false;
    }
    previous.replace(current).is_some()
}

struct Session {
    state: AudioSessionState,
    control: IAudioSessionControl2,
    activity: Option<IAudioSessionEvents>,
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(events) = &self.activity {
            let _ = unsafe { self.control.UnregisterAudioSessionNotification(events) };
        }
    }
}

struct Endpoint {
    selected: bool,
    manager: IAudioSessionManager2,
    events: IAudioSessionNotification,
    created: Receiver<IAudioSessionControl>,
    sessions: HashMap<String, Session>,
    next_scan: Instant,
    observed_sessions: Option<BTreeMap<String, i32>>,
    changes: Arc<Changes>,
}

impl Endpoint {
    fn new(device: IMMDevice, selected: bool, changes: Arc<Changes>) -> Result<Self> {
        let manager: IAudioSessionManager2 = unsafe { device.Activate(CLSCTX_ALL, None)? };
        let (tx, created) = channel();
        let events: IAudioSessionNotification =
            SessionsChanged { changes: changes.clone(), created: tx, selected }.into();
        unsafe {
            manager.RegisterSessionNotification(&events)?;
        }
        let mut endpoint = Self {
            selected,
            manager,
            events,
            created,
            sessions: HashMap::new(),
            next_scan: Instant::now(),
            observed_sessions: None,
            changes,
        };
        endpoint.discover()?;
        Ok(endpoint)
    }

    fn discover(&mut self) -> Result<()> {
        // A process loopback spans devices. On every verification, enumerate every
        // other device's sessions independently of pending Windows notifications.
        if !self.selected || Instant::now() >= self.next_scan {
            let collection = unsafe { self.manager.GetSessionEnumerator()? };
            let mut observed = BTreeMap::new();
            for index in 0..unsafe { collection.GetCount()? } {
                self.remember(
                    unsafe { collection.GetSession(index)? },
                    (!self.selected).then_some(&mut observed),
                )?;
            }
            if !self.selected && observed_change(&mut self.observed_sessions, observed) {
                self.changes.session(true);
            }
            self.next_scan = Instant::now() + Duration::from_secs(1);
        }
        while let Ok(control) = self.created.try_recv() {
            self.remember(control, None)?;
        }
        Ok(())
    }

    fn remember(
        &mut self,
        control: IAudioSessionControl,
        observed: Option<&mut BTreeMap<String, i32>>,
    ) -> Result<()> {
        let control: IAudioSessionControl2 = control.cast()?;
        let state = unsafe { control.GetState()? };
        let id = owned_string(unsafe { control.GetSessionInstanceIdentifier()? })?;
        if let Some(observed) = observed {
            observed.insert(id.clone(), state.0);
        }
        if state == AudioSessionStateExpired {
            return Ok(());
        }
        if let std::collections::hash_map::Entry::Vacant(entry) = self.sessions.entry(id) {
            let system = unsafe { (control.vtable().IsSystemSoundsSession)(control.as_raw()) };
            system.ok()?;
            // An idle system-sounds session exists even on unused outputs. A caller can
            // render into this shared session without exposing a reliable PID. Fence
            // active transitions on other devices before permitting process packets.
            let activity = if !self.selected || system == S_OK {
                let listener: IAudioSessionEvents =
                    SessionActivity { changes: self.changes.clone(), unsafe_route: true }.into();
                unsafe { control.RegisterAudioSessionNotification(&listener)? };
                Some(listener)
            } else {
                None
            };
            entry.insert(Session { control, state, activity });
        }
        Ok(())
    }

    fn owners(&mut self, owners: &mut Owners) -> Result<()> {
        self.discover()?;
        let mut expired = Vec::new();
        for (id, session) in &mut self.sessions {
            let control = &session.control;
            let state = unsafe { control.GetState()? };
            // Include sessions retained from a callback even if the enumerator has not
            // listed them yet. A delayed state callback cannot certify earlier packets.
            if !self.selected && session.state != state {
                self.changes.session(true);
            }
            session.state = state;
            if state == AudioSessionStateExpired {
                expired.push(id.clone());
                continue;
            }
            let vtable = control.vtable();
            let system = unsafe { (vtable.IsSystemSoundsSession)(control.as_raw()) };
            system.ok()?;
            if system == S_OK {
                if state == AudioSessionStateActive {
                    return Err(Error::new(ERROR_RETRY.to_hresult(), SHARED));
                }
                continue;
            }
            let mut pid = 0;
            // The generated wrapper loses AUDCLNT_S_NO_SINGLE_PROCESS. In a shared
            // session the reported PID is only the first owner and cannot prove scope.
            let status = unsafe { (vtable.GetProcessId)(control.as_raw(), &mut pid) };
            status.ok()?;
            if status != S_OK || system != S_FALSE || pid <= 4 {
                if state == AudioSessionStateActive {
                    return Err(Error::new(ERROR_RETRY.to_hresult(), SHARED));
                }
                continue;
            }
            let active = state == AudioSessionStateActive;
            if self.selected {
                *owners.selected.entry(pid).or_default() |= active;
            } else if active {
                owners.elsewhere.insert(pid);
            }
        }
        for id in expired {
            self.sessions.remove(&id);
        }
        Ok(())
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = unsafe { self.manager.UnregisterSessionNotification(&self.events) };
    }
}

#[derive(Default, PartialEq, Eq)]
struct Owners {
    selected: BTreeMap<u32, bool>,
    elsewhere: BTreeSet<u32>,
}

pub(super) struct ProcessRoutes {
    enumerator: IMMDeviceEnumerator,
    devices: IMMNotificationClient,
    selected_id: String,
    changes: Arc<Changes>,
    topology: Option<u64>,
    endpoints: Vec<Endpoint>,
    observed_devices: Option<BTreeSet<String>>,
    cache: Option<(Owners, BTreeMap<u32, SelectedProcess>, u64)>,
}

// An audio endpoint or session can be invalidated while COM is enumerating it.
// Only accept either its value or its error if the corresponding generation stayed
// current. A stable missing device retains its disconnect error.
fn read_while_stable<G: Copy + PartialEq, T>(
    generation: impl Fn() -> G,
    mut read: impl FnMut(G) -> Result<T>,
) -> Result<T> {
    for _ in 0..3 {
        let before = generation();
        let value = read(before);
        if generation() == before {
            return value;
        }
    }
    Err(Error::new(ERROR_RETRY.to_hresult(), SOURCE_CHANGED))
}

impl ProcessRoutes {
    pub(super) fn new(selected_id: &str) -> Result<Self> {
        let selected_id = selected_id.strip_prefix("wasapi:").ok_or(E_FAIL)?.to_owned();
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        let changes = Arc::new(Changes::default());
        let devices: IMMNotificationClient = DevicesChanged(changes.clone()).into();
        unsafe { enumerator.RegisterEndpointNotificationCallback(&devices)? };
        let mut routes = Self {
            enumerator,
            devices,
            selected_id,
            changes: changes.clone(),
            topology: None,
            endpoints: Vec::new(),
            observed_devices: None,
            cache: None,
        };
        read_while_stable(
            || changes.topology.load(Ordering::SeqCst),
            |topology| routes.refresh_devices(topology),
        )?;
        Ok(routes)
    }

    pub(super) fn epoch(&self) -> u64 {
        self.changes.epoch.load(Ordering::SeqCst)
    }

    pub(super) fn safety_epoch(&self) -> u64 {
        self.changes.safety.load(Ordering::SeqCst)
    }

    pub(super) fn sole_output(&mut self) -> Result<bool> {
        read_while_stable(
            || self.changes.topology.load(Ordering::SeqCst),
            |_| {
                let devices = unsafe { self.enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)? };
                if unsafe { devices.GetCount()? } != 1 {
                    return Ok(false);
                }
                let id = owned_string(unsafe { devices.Item(0)?.GetId()? })?;
                Ok(self.selected_id == id)
            },
        )
    }

    fn refresh_devices(&mut self, topology: u64) -> Result<()> {
        let devices = unsafe { self.enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)? };
        let mut active = BTreeMap::new();
        for index in 0..unsafe { devices.GetCount()? } {
            let device = unsafe { devices.Item(index)? };
            let id = owned_string(unsafe { device.GetId()? })?;
            active.insert(id, device);
        }
        let changed = observed_change(&mut self.observed_devices, active.keys().cloned().collect());
        if changed && self.topology == Some(topology) {
            self.changes.topology();
            return Err(Error::new(ERROR_RETRY.to_hresult(), SOURCE_CHANGED));
        }
        if !active.contains_key(&self.selected_id) {
            return Err(Error::new(AUDCLNT_E_DEVICE_INVALIDATED, OUTPUT_GONE));
        }
        if self.topology == Some(topology) {
            return Ok(());
        }
        let mut endpoints = Vec::with_capacity(active.len());
        for (id, device) in active {
            endpoints.push(Endpoint::new(device, self.selected_id == id, self.changes.clone())?);
        }
        self.endpoints = endpoints;
        self.topology = Some(topology);
        Ok(())
    }

    pub(super) fn snapshot(&mut self) -> Result<BTreeMap<u32, SelectedProcess>> {
        let changes = self.changes.clone();
        read_while_stable(
            || (changes.topology.load(Ordering::SeqCst), changes.epoch.load(Ordering::SeqCst)),
            |(topology, epoch)| {
                self.refresh_devices(topology)?;
                let mut owners = Owners::default();
                for endpoint in &mut self.endpoints {
                    endpoint.owners(&mut owners)?;
                }
                if let Some((previous, processes, cached_epoch)) = &self.cache
                    && &owners == previous
                    && *cached_epoch == epoch
                    && processes.values().all(|process| process.validate().is_ok())
                {
                    return Ok(processes.clone());
                }
                let processes = select_processes(&owners)?;
                self.cache = Some((owners, processes.clone(), epoch));
                Ok(processes)
            },
        )
    }
}

impl Drop for ProcessRoutes {
    fn drop(&mut self) {
        let _ = unsafe { self.enumerator.UnregisterEndpointNotificationCallback(&self.devices) };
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

// Windows can still label a former PID's audio session active. Keep explicit
// process-not-found results distinct from a live renderer with inaccessible identity.
fn allow_gone_pid<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Err(error)
            if error.code() == ERROR_INVALID_PARAMETER.to_hresult()
                || error.code() == ERROR_NOT_FOUND.to_hresult() =>
        {
            Ok(None)
        }
        other => other.map(Some),
    }
}

#[derive(Clone)]
pub(super) struct SelectedProcess {
    pub(super) pid: u32,
    handle: Rc<OwnedHandle>,
    birth: u64,
}

impl SelectedProcess {
    fn pin(pid: u32) -> Result<Option<Self>> {
        let rights = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        let Some(handle) = allow_gone_pid(unsafe { OpenProcess(rights, false, pid) })? else {
            return Ok(None);
        };
        let handle = Rc::new(OwnedHandle(handle));
        let birth = born(handle.0)?;
        let selected = Self { pid, handle, birth };
        Ok(allow_gone_pid(selected.validate())?.map(|()| selected))
    }

    fn in_session(pid: u32, session: u32) -> Result<Option<Self>> {
        let Some(selected) = Self::pin(pid)? else {
            return Ok(None);
        };
        match allow_gone_pid(session_id(pid))? {
            Some(id) if id == session => Ok(Some(selected)),
            None => Ok(None),
            Some(_) => Err(Error::new(E_FAIL, UNKNOWN)),
        }
    }

    pub(super) fn same_instance(&self, other: &Self) -> bool {
        self.pid == other.pid && self.birth == other.birth
    }

    pub(super) fn validate(&self) -> Result<()> {
        match unsafe { WaitForSingleObject(self.handle.0, 0) } {
            WAIT_TIMEOUT => Ok(()),
            WAIT_OBJECT_0 => Err(Error::new(ERROR_NOT_FOUND.to_hresult(), GONE)),
            WAIT_FAILED => Err(Error::from_thread()),
            _ => Err(Error::new(E_FAIL, UNKNOWN)),
        }
    }
}

struct ProcessTree {
    parents: HashMap<u32, u32>,
    system: HashSet<u32>,
    births: HashMap<u32, Option<u64>>,
}

impl ProcessTree {
    fn snapshot() -> Result<Self> {
        let mut tree = Self { parents: HashMap::new(), system: HashSet::new(), births: HashMap::new() };
        unsafe {
            let snapshot = OwnedHandle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?);
            let mut entry =
                PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            Process32FirstW(snapshot.0, &mut entry)?;
            loop {
                let end = entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                if matches!(
                    name.to_ascii_lowercase().as_str(),
                    "audiodg.exe" | "svchost.exe" | "services.exe" | "system" | "explorer.exe" | "csrss.exe"
                ) {
                    tree.system.insert(entry.th32ProcessID);
                }
                tree.parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                match Process32NextW(snapshot.0, &mut entry) {
                    Ok(()) => (),
                    Err(error) if error.code() == ERROR_NO_MORE_FILES.to_hresult() => break,
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(tree)
    }

    fn birth(&mut self, pid: u32) -> Option<u64> {
        *self.births.entry(pid).or_insert_with(|| {
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
            born(OwnedHandle(handle).0).ok()
        })
    }

    /// Verify creation times at each link. Toolhelp parent PIDs can outlive their
    /// processes and refer to unrelated replacements.
    fn contains(&mut self, root: u32, mut child: u32) -> Option<bool> {
        let root_birth = self.birth(root)?;
        let mut child_birth = self.birth(child)?;
        let mut visited = HashSet::new();
        while visited.insert(child) {
            if child == root {
                return Some(true);
            }
            if child_birth < root_birth {
                return Some(false);
            }
            let parent = *self.parents.get(&child)?;
            if parent == 0 {
                return Some(false);
            }
            let parent_birth = self.birth(parent)?;
            if parent_birth > child_birth {
                return None;
            }
            child = parent;
            child_birth = parent_birth;
        }
        None
    }
    fn permitted(&mut self, pid: u32, active: bool, elsewhere: &BTreeSet<u32>) -> Result<bool> {
        for &other in elsewhere {
            if self.parents.contains_key(&other) && self.contains(pid, other) != Some(false) {
                // A dormant session on the headset must not pull in that app's active
                // audio on another output. Recheck when its headset session starts.
                if active {
                    return Err(Error::new(ERROR_RETRY.to_hresult(), AMBIGUOUS));
                }
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn distinct_roots(
        &mut self,
        oldest_first: &[u32],
        active: &BTreeMap<u32, bool>,
    ) -> Result<BTreeSet<u32>> {
        let mut roots: BTreeSet<u32> = oldest_first.iter().copied().collect();
        for (index, &child) in oldest_first.iter().enumerate() {
            if !roots.contains(&child) {
                continue;
            }
            for &ancestor in &oldest_first[..index] {
                if !roots.contains(&ancestor) {
                    continue;
                }
                // Capture nested selections once. An idle process with an unverifiable
                // historical parent must not displace an active source on the headset.
                match self.contains(ancestor, child) {
                    Some(false) => (),
                    Some(true) => {
                        roots.remove(&child);
                        break;
                    }
                    None if !active[&child] => {
                        roots.remove(&child);
                        break;
                    }
                    None if !active[&ancestor] => {
                        roots.remove(&ancestor);
                    }
                    None => return Err(Error::new(ERROR_RETRY.to_hresult(), UNKNOWN)),
                }
            }
        }
        Ok(roots)
    }
}

fn select_processes(owners: &Owners) -> Result<BTreeMap<u32, SelectedProcess>> {
    let own = std::process::id();
    let session = session_id(own)?;
    let mut pinned = BTreeMap::new();
    let mut unidentified = Vec::new();
    for (&pid, &active) in &owners.selected {
        if pid == own {
            continue;
        }
        if pid <= 4 {
            if active {
                unidentified.push(pid);
            }
            continue;
        }
        match SelectedProcess::in_session(pid, session) {
            Ok(Some(process)) => {
                pinned.insert(pid, process);
            }
            Ok(None) => (),
            Err(_) if active => unidentified.push(pid),
            Err(_) => (),
        }
    }
    if pinned.is_empty() && unidentified.is_empty() {
        return Ok(pinned);
    }
    // One ancestry snapshot for all candidates. Steady-state checks reuse these
    // handles until session membership/activity or a process lifetime changes.
    let mut elsewhere = owners.elsewhere.clone();
    let mut off_output_processes = Vec::new();
    for &pid in &owners.elsewhere {
        match SelectedProcess::pin(pid) {
            Ok(Some(process)) => off_output_processes.push(process),
            Ok(None) => {
                elsewhere.remove(&pid);
            }
            Err(_) => (), // Keep unknown owners in the exclusion checks.
        }
    }
    let mut tree = ProcessTree::snapshot()?;
    for pid in unidentified {
        if tree.parents.contains_key(&pid) {
            return Err(Error::new(ERROR_RETRY.to_hresult(), UNKNOWN));
        }
    }
    tree.births.insert(own, Some(born(unsafe { GetCurrentProcess() })?));
    for proc in pinned.values().chain(off_output_processes.iter()) {
        tree.births.insert(proc.pid, Some(proc.birth));
    }
    for (&pid, &active) in &owners.selected {
        if !pinned.contains_key(&pid) {
            continue;
        }
        let ancestor = tree
            .contains(pid, own)
            .or_else(|| ancestry::current().contains_ancestor(pid, pinned[&pid].birth));
        let relation = (tree.contains(own, pid), ancestor);
        match relation {
            (Some(true), _) => {
                pinned.remove(&pid);
                continue;
            }
            (_, Some(true)) if active => return Err(Error::new(ERROR_RETRY.to_hresult(), UNKNOWN)),
            (_, Some(true)) => {
                pinned.remove(&pid);
                continue;
            }
            (Some(false), Some(false)) if !tree.system.contains(&pid) => (),
            _ if active => return Err(Error::new(ERROR_RETRY.to_hresult(), UNKNOWN)),
            _ => {
                pinned.remove(&pid);
                continue;
            }
        }
        if !tree.permitted(pid, active, &elsewhere)? {
            pinned.remove(&pid);
        }
    }
    let mut ids: Vec<_> = pinned.keys().copied().collect();
    ids.sort_by_key(|pid| pinned[pid].birth);
    let roots = tree.distinct_roots(&ids, &owners.selected)?;
    pinned.retain(|pid, _| roots.contains(pid));
    Ok(pinned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[test]
    fn excludes_own_renderers_and_uses_ordinary_capture_for_a_rendering_launcher() {
        let own = std::process::id();
        let parent = ProcessTree::snapshot().unwrap().parents[&own];
        let mut child = Command::new("cmd.exe")
            .args(["/d", "/q"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let owners = Owners {
            selected: [(0, false), (4, false), (own, true), (parent, false), (child.id(), true)].into(),
            ..Owners::default()
        };
        let selected = select_processes(&owners).unwrap();
        drop(child.stdin.take());
        child.wait().unwrap();
        assert!(selected.is_empty());
        let launcher = Owners { selected: [(parent, true)].into(), ..Owners::default() };
        assert_eq!(select_processes(&launcher).err().unwrap().code(), ERROR_RETRY.to_hresult());
    }

    #[test]
    fn an_exited_renderer_is_ignored_while_its_pid_is_still_pinned() {
        let mut child = Command::new("cmd.exe")
            .args(["/d", "/q"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let pin = SelectedProcess::pin(pid).unwrap().unwrap();
        drop(child.stdin.take());
        child.wait().unwrap();
        assert_eq!(pin.validate().unwrap_err().code(), ERROR_NOT_FOUND.to_hresult());
        assert!(SelectedProcess::pin(pid).unwrap().is_none());
        let active = Owners { selected: [(pid, true)].into(), elsewhere: [pid].into() };
        assert!(select_processes(&active).unwrap().is_empty());
        assert!(allow_gone_pid::<()>(Err(ERROR_INVALID_PARAMETER.to_hresult().into())).unwrap().is_none());
        let denied = windows::Win32::Foundation::E_ACCESSDENIED;
        assert_eq!(allow_gone_pid::<()>(Err(denied.into())).unwrap_err().code(), denied);
    }

    #[test]
    fn polling_detects_route_membership_and_state_changes_before_notifications() {
        let mut previous = None;
        let idle = || BTreeMap::from([("session A", AudioSessionStateInactive.0)]);
        let active = || BTreeMap::from([("session A", AudioSessionStateActive.0)]);
        assert!(!observed_change(&mut previous, idle()));
        assert!(!observed_change(&mut previous, idle()));
        assert!(observed_change(&mut previous, active()));
        assert!(observed_change(&mut previous, BTreeMap::from([("session B", AudioSessionStateActive.0)])));
        assert!(observed_change(&mut previous, BTreeMap::new()));
        assert!(!observed_change(&mut previous, BTreeMap::new()));
    }
    #[test]
    fn a_stale_device_error_is_retried_but_a_stable_disconnect_is_reported() {
        use std::cell::Cell;
        let topology = Cell::new(0);
        let result = read_while_stable(
            || topology.get(),
            |pass| {
                if pass == 0 {
                    topology.set(1);
                    return Err(Error::new(AUDCLNT_E_DEVICE_INVALIDATED, OUTPUT_GONE));
                }
                Ok(pass)
            },
        );
        assert_eq!(result.unwrap(), 1);
        let absent = read_while_stable(
            || topology.get(),
            |_| -> Result<()> { Err(Error::new(AUDCLNT_E_DEVICE_INVALIDATED, OUTPUT_GONE)) },
        );
        assert!(super::super::can_retry(&absent.unwrap_err()));
    }

    #[test]
    fn dormant_and_simultaneous_cross_device_routes_are_distinct() {
        let mut tree = ProcessTree {
            parents: [(40, 0), (41, 40), (42, 0)].into(),
            births: [(40, Some(1)), (41, Some(2)), (42, Some(3))].into(),
            system: HashSet::new(),
        };
        assert!(!tree.permitted(40, false, &[40].into()).unwrap());
        assert!(tree.permitted(40, true, &[40].into()).is_err());
        assert!(tree.permitted(40, true, &[41].into()).is_err());
        assert!(tree.permitted(40, true, &[42].into()).unwrap());
        assert!(tree.permitted(40, true, &BTreeSet::new()).unwrap());
    }

    #[test]
    fn unresolved_dormant_ancestry_does_not_hide_an_active_headset_source() {
        let mut tree = ProcessTree {
            parents: [(40, 0), (41, 60)].into(),
            births: [(40, Some(1)), (41, Some(3)), (60, None)].into(),
            system: HashSet::new(),
        };
        let roots = [40, 41];
        assert_eq!(tree.distinct_roots(&roots, &[(40, true), (41, false)].into()).unwrap(), [40].into());
        assert_eq!(tree.distinct_roots(&roots, &[(40, false), (41, true)].into()).unwrap(), [41].into());
        assert!(tree.distinct_roots(&roots, &[(40, true), (41, true)].into()).is_err());
    }

    #[test]
    fn recycled_parent_ids_cannot_certify_a_process_as_separate() {
        let mut tree = ProcessTree {
            parents: [(12, 11), (11, 10)].into(),
            births: [(10, Some(1)), (11, Some(5)), (12, Some(3))].into(),
            system: HashSet::new(),
        };
        assert_eq!(tree.contains(10, 12), None);
        tree.births.insert(11, Some(2));
        assert_eq!(tree.contains(10, 12), Some(true));
    }
}
