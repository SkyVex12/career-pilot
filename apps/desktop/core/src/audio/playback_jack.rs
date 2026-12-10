//! Some onboard codecs present one endpoint for an internal speaker and analog earbuds.
//! The endpoint stays active on unplug. Query the adapter-side connector's KS jack sensor
//! on the route-control thread. Drivers without sensing report IsConnected=true constantly.
use windows::Win32::Foundation::E_FAIL;
use windows::Win32::Media::Audio::{
    IDeviceTopology, IMMDevice, IPart, PKEY_AudioEndpoint_FormFactor, Speakers,
};
use windows::Win32::Media::KernelStreaming::{
    IKsJackDescription, IKsJackDescription2, JACKDESC2_PRESENCE_DETECT_CAPABILITY, KSJACK_DESCRIPTION,
    eConnType3Point5mm, eConnTypeQuarter, ePortConnBothIntegratedAndJack, ePortConnIntegratedDevice,
    ePortConnJack,
};
use windows::Win32::System::Com::{CLSCTX_ALL, STGM_READ};
use windows_core::{Error, Interface, Result};

fn activate<T: Interface>(part: &IPart) -> Result<T> {
    let mut ptr = std::ptr::null_mut();
    unsafe {
        part.Activate(CLSCTX_ALL.0, &T::IID, Some(&mut ptr))?;
        if ptr.is_null() {
            return Err(E_FAIL.into());
        }
        Ok(T::from_raw(ptr))
    }
}

#[derive(Default)]
struct Pin {
    integrated: bool,
    jack: bool,
    shared: bool,
    sensed: bool,
    connected: bool,
}

fn connected_pins(pins: &[Pin]) -> Result<Vec<u32>> {
    let shared =
        pins.iter().any(|p| p.shared) || pins.iter().any(|p| p.integrated) && pins.iter().any(|p| p.jack);
    if shared && pins.iter().any(|p| p.jack && !p.sensed) {
        return Err(Error::new(
            E_FAIL,
            "This shared speaker and headphone output does not report reliable jack removal. Select a separately detectable output.",
        ));
    }
    let indices: Vec<_> = pins
        .iter()
        .enumerate()
        .filter(|(_, p)| p.jack && p.sensed && p.connected)
        .map(|(index, _)| index as u32)
        .collect();
    if indices.is_empty() && pins.iter().any(|p| p.jack && p.sensed) {
        return Err(Error::new(
            windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED,
            "Plug your earbuds into the selected audio jack.",
        ));
    }
    Ok(indices)
}

pub(super) struct JackWatch {
    descriptions: IKsJackDescription,
    pub(super) pins: Vec<u32>,
}

impl JackWatch {
    pub(super) fn discover(device: &IMMDevice) -> Result<Option<Self>> {
        // An ordinary USB/Bluetooth endpoint may expose no analog pin at all. Its
        // MMDevice state/removal notification already monitors the physical endpoint.
        let part = (|| -> Result<IPart> {
            unsafe {
                let topology: IDeviceTopology = device.Activate(CLSCTX_ALL, None)?;
                topology.GetConnector(0)?.GetConnectedTo()?.cast()
            }
        })();
        let Ok(part) = part else { return Ok(None) };
        let Ok(descriptions) = activate::<IKsJackDescription>(&part) else { return Ok(None) };
        let capabilities = activate::<IKsJackDescription2>(&part).ok();
        let speaker_endpoint = unsafe { device.OpenPropertyStore(STGM_READ) }
            .and_then(|store| unsafe { store.GetValue(&PKEY_AudioEndpoint_FormFactor) })
            .ok()
            .and_then(|value| u32::try_from(&value).ok())
            == Some(Speakers.0 as u32);
        let mut pins = Vec::new();
        for index in 0..unsafe { descriptions.GetJackCount()? } {
            let mut d = KSJACK_DESCRIPTION::default();
            unsafe {
                descriptions.GetJackDescription(index, &mut d)?;
            }
            let analog = d.ConnectionType == eConnType3Point5mm || d.ConnectionType == eConnTypeQuarter;
            // Some codecs describe the pin as an ordinary jack on a Speakers endpoint,
            // even though disconnecting the plug leaves that same endpoint active.
            let shared = d.PortConnection == ePortConnBothIntegratedAndJack || analog && speaker_endpoint;
            let cap = capabilities.as_ref().and_then(|caps| unsafe { caps.GetJackDescription2(index).ok() });
            pins.push(Pin {
                integrated: d.PortConnection == ePortConnIntegratedDevice,
                shared,
                jack: shared || d.PortConnection == ePortConnJack && analog,
                sensed: cap.is_some_and(|c| c.JackCapabilities & JACKDESC2_PRESENCE_DETECT_CAPABILITY != 0),
                connected: d.IsConnected.as_bool(),
            });
        }
        let pins = connected_pins(&pins)?;
        Ok((!pins.is_empty()).then_some(Self { descriptions, pins }))
    }

    pub(super) fn still_connected(&self) -> bool {
        self.pins.iter().all(|index| {
            let mut description = KSJACK_DESCRIPTION::default();
            let result = unsafe { self.descriptions.GetJackDescription(*index, &mut description) };
            result.is_ok() && description.IsConnected.as_bool()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_unsensed_jacks_cannot_authorize_playback() {
        assert!(
            connected_pins(&[Pin { shared: true, jack: true, connected: true, ..Pin::default() }]).is_err()
        );
        assert!(
            connected_pins(&[
                Pin { integrated: true, ..Pin::default() },
                Pin { jack: true, ..Pin::default() }
            ])
            .is_err()
        );
    }

    #[test]
    fn only_original_connected_jacks_are_monitored() {
        assert!(connected_pins(&[Pin::default()]).unwrap().is_empty());
        let sensed = |connected| Pin { jack: true, sensed: true, connected, ..Pin::default() };
        let unplugged = connected_pins(&[sensed(false)]).unwrap_err();
        assert_eq!(unplugged.code(), windows::Win32::Media::Audio::AUDCLNT_E_DEVICE_INVALIDATED);
        assert_eq!(connected_pins(&[sensed(false), sensed(true)]).unwrap(), vec![1]);
    }
}
