//! Keep playback bound to the physical endpoint chosen at call start, including when the
//! picker said "system default". Losing it immediately revokes playback and preserves
//! its exact identity for recovery.
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::Win32::Foundation::{E_FAIL, PROPERTYKEY};
use windows::Win32::Media::Audio::{
    DEVICE_STATE, DEVICE_STATE_ACTIVE, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, MMDeviceEnumerator, eConsole, eRender,
};
use windows::Win32::System::Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows_core::{HSTRING, PCWSTR, Result, implement};

use crate::audio::isolation::Isolation;

#[path = "playback_jack.rs"]
mod jack;

#[implement(IMMNotificationClient)]
struct RouteChanges {
    endpoint: String,
    follows_default: bool,
    lost: Arc<Mutex<bool>>,
    isolation: Isolation,
}

impl RouteChanges {
    fn matches(&self, id: &PCWSTR) -> bool {
        !id.is_null() && unsafe { id.to_string() }.is_ok_and(|id| self.endpoint.eq_ignore_ascii_case(&id))
    }

    fn revoke(&self) {
        let mut lost = self.lost.lock().unwrap();
        if !*lost {
            *lost = true;
            self.isolation.capture_failed_with_retry(
                "The playback output changed or disconnected. Waiting for the original output.",
                Some(format!("wasapi:{}", self.endpoint)),
            );
        }
    }
}

impl IMMNotificationClient_Impl for RouteChanges_Impl {
    fn OnDeviceStateChanged(&self, id: &PCWSTR, state: DEVICE_STATE) -> Result<()> {
        if state != DEVICE_STATE_ACTIVE && self.matches(id) {
            self.revoke();
        }
        Ok(())
    }
    fn OnDeviceRemoved(&self, id: &PCWSTR) -> Result<()> {
        if self.matches(id) {
            self.revoke();
        }
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, id: &PCWSTR) -> Result<()> {
        if self.follows_default && flow == eRender && role == eConsole && !self.matches(id) {
            self.revoke();
        }
        Ok(())
    }
    fn OnDeviceAdded(&self, _: &PCWSTR) -> Result<()> {
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> {
        Ok(())
    }
}

pub(super) struct Watch {
    stop: Sender<()>,
    worker: Option<JoinHandle<()>>,
}

impl Watch {
    pub(super) fn start(id: String, follows_default: bool, isolation: Isolation) -> Result<Self> {
        let (stop, quit) = channel();
        let (started, ready) = sync_channel(1);
        let worker = std::thread::Builder::new()
            .name("coruby-playback-route".into())
            .spawn(move || {
                let setup = (|| -> Result<_> {
                    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
                    let apartment = super::Apartment;
                    let registration = Registration::start(id, follows_default, isolation.clone())?;
                    Ok((apartment, registration))
                })();
                match setup {
                    Ok((_apartment, registration)) => {
                        let _ = started.send(Ok(()));
                        registration.wait(quit, isolation);
                    }
                    Err(error) => {
                        let _ = started.send(Err(error));
                    }
                }
            })
            .map_err(|e| windows_core::Error::new(E_FAIL, e.to_string()))?;
        ready.recv().map_err(|_| windows_core::Error::from_hresult(E_FAIL))??;
        Ok(Self { stop, worker: Some(worker) })
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

struct Registration {
    enumerator: IMMDeviceEnumerator,
    changes: IMMNotificationClient,
    jack: Option<jack::JackWatch>,
    output_id: String,
}

// Probe pin sensing as well as the endpoint's active bit. A shared analog output
// can remain active on its built-in speakers while the original plug is absent.
fn connected_jack(
    enumerator: &IMMDeviceEnumerator,
    id: &str,
    isolation: &Isolation,
) -> Result<Option<jack::JackWatch>> {
    let endpoint = id.strip_prefix("wasapi:").ok_or(E_FAIL)?;
    let device = unsafe { enumerator.GetDevice(&HSTRING::from(endpoint))? };
    if unsafe { device.GetState()? } != DEVICE_STATE_ACTIVE {
        return Err(windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED.into());
    }
    let jack = jack::JackWatch::discover(&device)?;
    let pins = jack.as_ref().map_or(&[][..], |watch| watch.pins.as_slice());
    if !isolation.verify_jacks(pins) {
        return Err(windows_core::Error::new(
            windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED,
            "Waiting for the originally selected audio jack.",
        ));
    }
    Ok(jack)
}

pub(super) fn check_connected(id: &str, isolation: &Isolation) -> Result<()> {
    let enumerator = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
    connected_jack(&enumerator, id, isolation).map(drop)
}

impl Registration {
    fn start(id: String, follows_default: bool, isolation: Isolation) -> Result<Self> {
        let endpoint = id.strip_prefix("wasapi:").ok_or(E_FAIL)?;
        let lost = Arc::new(Mutex::new(false));
        let changes: IMMNotificationClient = RouteChanges {
            endpoint: endpoint.into(),
            follows_default,
            lost: lost.clone(),
            isolation: isolation.clone(),
        }
        .into();
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        unsafe {
            enumerator.RegisterEndpointNotificationCallback(&changes)?;
        }
        let mut watch = Self { enumerator, changes, jack: None, output_id: id.clone() };
        // Register first, then validate. A concurrent removal must win over this initial
        // check. A later add/default notification cannot authorize this old capture.
        watch.jack = connected_jack(&watch.enumerator, &id, &isolation)?;
        if follows_default && super::super::resolve(None, true).as_ref() != Some(&id) {
            return Err(windows_core::Error::new(
                windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED,
                "The selected playback device changed.",
            ));
        }
        let disconnected = lost.lock().unwrap();
        if !*disconnected {
            isolation.ready(id);
        }
        Ok(watch)
    }

    fn wait(&self, stop: Receiver<()>, isolation: Isolation) {
        if let Some(jack) = self.jack.as_ref() {
            while matches!(stop.recv_timeout(Duration::from_millis(25)), Err(RecvTimeoutError::Timeout)) {
                if !jack.still_connected() {
                    isolation.capture_failed_with_retry(
                        "The selected audio jack disconnected. Waiting for the original output.",
                        Some(self.output_id.clone()),
                    );
                    return;
                }
            }
        } else {
            let _ = stop.recv();
        }
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        let _ = unsafe { self.enumerator.UnregisterEndpointNotificationCallback(&self.changes) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Media::Audio::{DEVICE_STATE_UNPLUGGED, eCapture};
    use windows_core::w;

    fn listener(follows_default: bool) -> (Isolation, IMMNotificationClient) {
        let isolation = Isolation::default();
        isolation.ready("wasapi:headset".into());
        let listener = RouteChanges {
            endpoint: "headset".into(),
            follows_default,
            lost: Arc::new(Mutex::new(false)),
            isolation: isolation.clone(),
        }
        .into();
        (isolation, listener)
    }

    #[test]
    fn selected_endpoint_loss_retries_only_the_original_endpoint() {
        let (isolation, listener) = listener(false);
        unsafe {
            listener.OnDefaultDeviceChanged(eRender, eConsole, w!("speakers")).unwrap();
            listener.OnDeviceRemoved(w!("another output")).unwrap();
            assert!(isolation.status().is_ok());
            listener.OnDeviceStateChanged(w!("headset"), DEVICE_STATE_UNPLUGGED).unwrap();
            listener.OnDeviceAdded(w!("headset")).unwrap();
            assert!(isolation.status().is_err());
            assert!(isolation.needs_fallback());
            assert_eq!(isolation.retry_output().as_deref(), Some("wasapi:headset"));
        }
    }

    #[test]
    fn default_playback_is_bound_to_one_concrete_endpoint() {
        let (isolation, listener) = listener(true);
        unsafe {
            listener.OnDefaultDeviceChanged(eCapture, eConsole, w!("microphone")).unwrap();
            listener.OnDefaultDeviceChanged(eRender, eConsole, w!("headset")).unwrap();
            assert!(isolation.status().is_ok());
            listener.OnDefaultDeviceChanged(eRender, eConsole, PCWSTR::null()).unwrap();
            assert!(isolation.status().is_err());
            listener.OnDefaultDeviceChanged(eRender, eConsole, w!("speakers")).unwrap();
            listener.OnDefaultDeviceChanged(eRender, eConsole, w!("headset")).unwrap();
            assert!(isolation.status().is_err(), "a notification alone cannot certify new capture");
            assert_eq!(isolation.retry_output().as_deref(), Some("wasapi:headset"));
        }
    }

    #[test]
    #[ignore = "set CORUBY_TEST_OUTPUT to a connected headset; checks route metadata without playing or recording"]
    fn opens_a_connected_headset_route_watcher() {
        let id = std::env::var("CORUBY_TEST_OUTPUT").unwrap();
        let isolation = Isolation::default();
        let _watcher = Watch::start(id.clone(), false, isolation.clone()).unwrap();
        assert_eq!(isolation.status().unwrap(), id);
    }
}
