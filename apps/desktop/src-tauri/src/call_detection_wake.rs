//! Wake the detector on Windows capture-session creation and state changes.
use std::{
    cell::RefCell,
    marker::PhantomData,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, SyncSender, sync_channel},
    },
    time::Duration,
};
use windows::Win32::{
    Media::Audio::{
        AudioSessionDisconnectReason, AudioSessionState, AudioSessionStateExpired, DEVICE_STATE_ACTIVE,
        IAudioSessionControl, IAudioSessionControl2, IAudioSessionEvents, IAudioSessionEvents_Impl,
        IAudioSessionManager2, IAudioSessionNotification, IAudioSessionNotification_Impl,
        IMMDeviceEnumerator, MMDeviceEnumerator, eCapture,
    },
    System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
    },
};
use windows_core::{AgileReference, BOOL, GUID, Interface, PCWSTR, Ref, Result, implement};

const MAX_SESSIONS: usize = 128;

enum Change {
    State,
    Created(AgileReference<IAudioSessionControl>),
}

#[implement(IAudioSessionNotification, IAudioSessionEvents)]
struct CaptureChanges {
    wake: SyncSender<Change>,
    rescan: Arc<AtomicBool>,
}

impl IAudioSessionNotification_Impl for CaptureChanges_Impl {
    fn OnSessionCreated(&self, session: Ref<IAudioSessionControl>) -> Result<()> {
        // The initial enumerator can miss a concurrently created session. Pass
        // its COM reference to our worker and register the listener there.
        if let Some(session) = session.as_ref()
            && let Ok(reference) = AgileReference::new(session)
            && self.wake.try_send(Change::Created(reference)).is_ok()
        {
            return Ok(());
        }
        self.rescan.store(true, Ordering::Release);
        let _ = self.wake.try_send(Change::State);
        Ok(())
    }
}

impl IAudioSessionEvents_Impl for CaptureChanges_Impl {
    fn OnStateChanged(&self, state: AudioSessionState) -> Result<()> {
        if state == AudioSessionStateExpired {
            self.rescan.store(true, Ordering::Release);
        }
        let _ = self.wake.try_send(Change::State);
        Ok(())
    }

    fn OnSessionDisconnected(&self, _reason: AudioSessionDisconnectReason) -> Result<()> {
        self.rescan.store(true, Ordering::Release);
        let _ = self.wake.try_send(Change::State);
        Ok(())
    }

    fn OnDisplayNameChanged(&self, _: &PCWSTR, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnIconPathChanged(&self, _: &PCWSTR, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnSimpleVolumeChanged(&self, _: f32, _: BOOL, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnChannelVolumeChanged(&self, _: u32, _: *const f32, _: u32, _: *const GUID) -> Result<()> {
        Ok(())
    }
    fn OnGroupingParamChanged(&self, _: *const GUID, _: *const GUID) -> Result<()> {
        Ok(())
    }
}

struct WorkerApartment(PhantomData<Rc<()>>);

impl Drop for WorkerApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct Session {
    instance: Box<[u16]>,
    control: IAudioSessionControl,
}

pub(super) struct CaptureWake {
    managers: Vec<IAudioSessionManager2>,
    notification: IAudioSessionNotification,
    state_events: IAudioSessionEvents,
    sessions: RefCell<Vec<Session>>,
    changes: Receiver<Change>,
    rescan: Arc<AtomicBool>,
    // All COM references, including queued agile references, drop first.
    _apartment: WorkerApartment,
}

impl CaptureWake {
    pub(super) fn subscribe() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
        let apartment = WorkerApartment(PhantomData);
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        let devices = unsafe { enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)? };
        let count = unsafe { devices.GetCount()? };
        let (wake, changes) = sync_channel(MAX_SESSIONS);
        let rescan = Arc::new(AtomicBool::new(false));
        let notification: IAudioSessionNotification = CaptureChanges { wake, rescan: rescan.clone() }.into();
        let state_events = notification.cast()?;
        let mut watcher = Self {
            managers: Vec::new(),
            notification,
            state_events,
            sessions: RefCell::default(),
            changes,
            rescan,
            _apartment: apartment,
        };
        for index in 0..count {
            let Ok(manager) = (unsafe {
                devices
                    .Item(index)
                    .and_then(|device| device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None))
            }) else {
                continue;
            };
            if unsafe { manager.RegisterSessionNotification(&watcher.notification) }.is_ok() {
                watcher.managers.push(manager);
            }
        }
        watcher.refresh_sessions();
        Ok(watcher)
    }

    fn watch(&self, sessions: &mut Vec<Session>, control: IAudioSessionControl) {
        if sessions.len() >= MAX_SESSIONS
            || !unsafe { control.GetState() }.is_ok_and(|state| state != AudioSessionStateExpired)
        {
            return;
        }
        let Ok(control2) = control.cast::<IAudioSessionControl2>() else { return };
        let Ok(name) = (unsafe { control2.GetSessionInstanceIdentifier() }) else { return };
        if name.is_null() {
            return;
        }
        let instance: Box<[u16]> = unsafe { name.as_wide() }.into();
        unsafe { CoTaskMemFree(Some(name.0.cast())) };
        if !sessions.iter().any(|other| other.instance == instance)
            && unsafe { control.RegisterAudioSessionNotification(&self.state_events) }.is_ok()
        {
            sessions.push(Session { instance, control });
        }
    }

    fn refresh_sessions(&self) {
        let mut sessions = self.sessions.borrow_mut();
        sessions.retain(|session| {
            let live =
                unsafe { session.control.GetState() }.is_ok_and(|state| state != AudioSessionStateExpired);
            if !live {
                let _ = unsafe { session.control.UnregisterAudioSessionNotification(&self.state_events) };
            }
            live
        });
        for manager in &self.managers {
            let Ok(list) = (unsafe { manager.GetSessionEnumerator() }) else { continue };
            // GetCount also enables creation notifications on this endpoint.
            let Ok(count) = (unsafe { list.GetCount() }) else { continue };
            for index in 0..count {
                if sessions.len() >= MAX_SESSIONS {
                    break;
                }
                if let Ok(control) = unsafe { list.GetSession(index) } {
                    self.watch(&mut sessions, control);
                }
            }
        }
    }

    /// True when capture activity woke the worker, false for the fallback timer.
    pub(super) fn wait_timeout(&self, timeout: Duration) -> bool {
        let Ok(first) = self.changes.recv_timeout(timeout) else { return false };
        for change in std::iter::once(first).chain(self.changes.try_iter().take(MAX_SESSIONS)) {
            if let Change::Created(reference) = change {
                match reference.resolve() {
                    Ok(session) => self.watch(&mut self.sessions.borrow_mut(), session),
                    Err(_) => self.rescan.store(true, Ordering::Release),
                }
            }
        }
        if self.rescan.swap(false, Ordering::AcqRel) {
            self.refresh_sessions();
        }
        true
    }
}

impl Drop for CaptureWake {
    fn drop(&mut self) {
        for manager in &self.managers {
            let _ = unsafe { manager.UnregisterSessionNotification(&self.notification) };
        }
        for session in self.sessions.get_mut() {
            let _ = unsafe { session.control.UnregisterAudioSessionNotification(&self.state_events) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Media::Audio::{AudioSessionStateActive, AudioSessionStateInactive};

    #[test]
    #[ignore = "requires an interactive Windows audio device"]
    fn subscribes_to_local_capture_metadata() {
        let watcher = CaptureWake::subscribe().unwrap();
        let session_count = watcher.sessions.borrow().len();
        assert!(session_count <= MAX_SESSIONS);
        println!(
            "Capture notification registrations: {} endpoints, {} existing sessions",
            watcher.managers.len(),
            session_count
        );
        let _ = watcher.wait_timeout(Duration::from_millis(10));
    }

    #[test]
    fn reactivating_an_existing_session_wakes_the_detector() {
        let (wake, receiver) = sync_channel(1);
        let rescan = Arc::new(AtomicBool::new(false));
        let events: IAudioSessionEvents = CaptureChanges { wake, rescan: rescan.clone() }.into();
        unsafe {
            events.OnSimpleVolumeChanged(0.5, false, std::ptr::null()).unwrap();
            assert!(receiver.try_recv().is_err());
            for state in [AudioSessionStateActive, AudioSessionStateInactive, AudioSessionStateActive] {
                events.OnStateChanged(state).unwrap();
                assert!(matches!(receiver.try_recv(), Ok(Change::State)));
            }
            assert!(!rescan.load(Ordering::Acquire));
            events.OnStateChanged(AudioSessionStateExpired).unwrap();
            assert!(matches!(receiver.try_recv(), Ok(Change::State)));
            assert!(rescan.load(Ordering::Acquire));
        }
    }
}
