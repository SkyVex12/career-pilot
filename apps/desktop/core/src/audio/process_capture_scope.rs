//! Process loopback has no endpoint parameter. Register before activation, and require
//! the chosen endpoint to be the only active render endpoint across each packet. A
//! topology notification permanently invalidates this source, including when the
//! endpoint has disappeared by the time the packet is read.
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};
use windows::Win32::Foundation::{E_FAIL, PROPERTYKEY};
use windows::Win32::Media::Audio::{
    DEVICE_STATE, DEVICE_STATE_ACTIVE, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, MMDeviceEnumerator, eRender,
};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree};
use windows_core::{HSTRING, PCWSTR, Result, implement};

use crate::audio::{isolation::Isolation, source::Packet};

const MULTIPLE: &str = "Windows cannot isolate this output while another playback device is enabled. Select the meeting application in Live audio to enable CoRuby playback.";
const CHANGED: &str =
    "Windows audio devices changed. Playback isolation stopped to keep transcription on the selected output.";

#[derive(Default)]
struct Fence {
    changed: bool,
    running: bool,
}

impl Fence {
    fn deliver(&self, tx: &SyncSender<Packet>, samples: Vec<f32>) -> Result<()> {
        if self.changed {
            return Err(windows_core::Error::new(E_FAIL, CHANGED));
        }
        if !samples.is_empty() {
            let _ = tx.try_send(Packet::Them(samples));
        }
        Ok(())
    }
}

#[implement(IMMNotificationClient)]
struct TopologyChanges {
    fence: Arc<Mutex<Fence>>,
    isolation: Isolation,
}

impl TopologyChanges {
    fn invalidate(&self) {
        let mut gate = self.fence.lock().unwrap();
        if !gate.changed {
            gate.changed = true;
            if gate.running {
                self.isolation.capture_failed(CHANGED);
            }
        }
    }
}

impl IMMNotificationClient_Impl for TopologyChanges_Impl {
    fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> Result<()> {
        self.invalidate();
        Ok(())
    }
    fn OnDeviceAdded(&self, _: &PCWSTR) -> Result<()> {
        self.invalidate();
        Ok(())
    }
    fn OnDeviceRemoved(&self, _: &PCWSTR) -> Result<()> {
        self.invalidate();
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, _: EDataFlow, _: ERole, _: &PCWSTR) -> Result<()> {
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> {
        Ok(())
    }
}

pub(super) struct Scope {
    enumerator: IMMDeviceEnumerator,
    changes: IMMNotificationClient,
    endpoint: HSTRING,
    fence: Arc<Mutex<Fence>>,
}

impl Scope {
    pub(super) fn open(id: &str, isolation: Isolation) -> Result<Self> {
        let endpoint = HSTRING::from(id.strip_prefix("wasapi:").ok_or(E_FAIL)?);
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        let fence = Arc::new(Mutex::new(Fence::default()));
        let changes: IMMNotificationClient = TopologyChanges { fence: fence.clone(), isolation }.into();
        unsafe {
            enumerator.RegisterEndpointNotificationCallback(&changes)?;
        }
        let scope = Self { enumerator, changes, endpoint, fence };
        scope.validate()?;
        Ok(scope)
    }

    pub(super) fn validate(&self) -> Result<()> {
        if self.fence.lock().unwrap().changed {
            return Err(windows_core::Error::new(E_FAIL, CHANGED));
        }
        unsafe {
            let outputs = self.enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            if outputs.GetCount()? != 1 {
                return Err(windows_core::Error::new(E_FAIL, MULTIPLE));
            }
            let id = outputs.Item(0)?.GetId()?;
            let selected = !id.is_null() && id.as_wide() == &self.endpoint[..];
            CoTaskMemFree(Some(id.0.cast()));
            if !selected {
                return Err(windows_core::Error::new(E_FAIL, CHANGED));
            }
        }
        Ok(())
    }

    pub(super) fn arm(&self) -> Result<()> {
        self.validate()?;
        let mut gate = self.fence.lock().unwrap();
        if gate.changed {
            return Err(windows_core::Error::new(E_FAIL, CHANGED));
        }
        gate.running = true;
        Ok(())
    }

    pub(super) fn deliver(&self, tx: &SyncSender<Packet>, samples: Vec<f32>) -> Result<()> {
        self.validate()?;
        self.fence.lock().unwrap().deliver(tx, samples)
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        let _ = unsafe { self.enumerator.UnregisterEndpointNotificationCallback(&self.changes) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn even_a_brief_topology_change_rejects_a_packet_already_read() {
        let fence = Arc::new(Mutex::new(Fence { running: true, changed: false }));
        let isolation = Isolation::default();
        isolation.ready("selected".into());
        let listener: IMMNotificationClient =
            TopologyChanges { fence: fence.clone(), isolation: isolation.clone() }.into();
        unsafe {
            listener.OnDeviceAdded(windows_core::w!("other")).unwrap();
            listener.OnDeviceRemoved(windows_core::w!("other")).unwrap();
        }
        let (tx, packets) = std::sync::mpsc::sync_channel(1);
        assert!(fence.lock().unwrap().deliver(&tx, vec![0.5]).is_err());
        assert!(packets.try_recv().is_err());
        assert!(isolation.needs_fallback());
        isolation.ready("late callback".into());
        assert!(isolation.status().is_err());
    }
}
