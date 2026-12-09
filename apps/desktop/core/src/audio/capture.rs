//! Capture devices through cpal: the microphone ("me") and the system output ("them"). On
//! Windows, cpal captures the selected output. WASAPI process exclusion is available when
//! Windows can restrict that stream to the selected endpoint. macOS uses the separate
//! AudioQueue/ScreenCaptureKit backend in capture_macos.rs.
//!
//! Each callback averages the device's channels and resamples to 16 kHz before handing the
//! audio on, so the audio thread only sees 16 kHz mono.

use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, SampleFormat, Stream};
use serde::Serialize;

use super::SAMPLE_RATE;
use super::isolation::Isolation;
use super::resample::Resampler;
use super::source::{AudioSource, CaptureError, Packet};

#[cfg(windows)]
#[path = "process_loopback.rs"]
mod process_loopback;
#[cfg(windows)]
pub use process_loopback::application::{MeetingApplication, meeting_applications};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DeviceInfo {
    /// Stable id (cpal `DeviceId`), saved in the settings.
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

fn info(device: &Device, default_id: Option<&str>) -> Option<DeviceInfo> {
    let id = device.id().ok()?.to_string();
    let name = device.description().map(|d| d.name().to_string()).unwrap_or_else(|_| id.clone());
    Some(DeviceInfo { is_default: default_id == Some(id.as_str()), id, name })
}

/// Microphones.
pub fn input_devices() -> Vec<DeviceInfo> {
    let host = cpal::default_host();
    let default = host.default_input_device().and_then(|d| d.id().ok()).map(|i| i.to_string());
    host.input_devices()
        .map(|ds| ds.filter_map(|d| info(&d, default.as_deref())).collect())
        .unwrap_or_default()
}

/// Speakers and headsets; "them" is captured from one of these in loopback.
pub fn output_devices() -> Vec<DeviceInfo> {
    let host = cpal::default_host();
    let default = host.default_output_device().and_then(|d| d.id().ok()).map(|i| i.to_string());
    host.output_devices()
        .map(|ds| ds.filter_map(|d| info(&d, default.as_deref())).collect())
        .unwrap_or_default()
}

fn find(id: Option<&str>, output: bool, strict: bool) -> Result<Device, CaptureError> {
    let host = cpal::default_host();
    let what = if output { "output" } else { "microphone" };
    if let Some(id) = id.filter(|s| !s.is_empty()) {
        let parsed = id.parse().map_err(|e: cpal::Error| CaptureError::Device(e.to_string()))?;
        if let Some(d) = host.device_by_id(&parsed) {
            if strict && !(if output { d.supports_output() } else { d.supports_input() }) {
                return Err(CaptureError::Device(format!(
                    "The selected device cannot be used as the {what}."
                )));
            }
            return Ok(d);
        }
        if strict {
            return Err(CaptureError::Device(format!("The selected {what} is no longer available.")));
        }
        tracing::warn!("{what} device {id} not found; using the default");
    }
    let device = if output { host.default_output_device() } else { host.default_input_device() };
    device.ok_or(CaptureError::NoDevice(what))
}

/// The id of the device `id` names, or of the default one when it names none (guest seats'
/// voice compares it with the call's own output: voice/isolation.rs).
pub fn resolve(id: Option<&str>, output: bool) -> Option<String> {
    find(id, output, false).ok().and_then(|d| d.id().ok()).map(|i| i.to_string())
}

fn open(
    device: &Device,
    loopback: bool,
    tx: SyncSender<Packet>,
    errors: Arc<Mutex<Option<String>>>,
) -> Result<Stream, CaptureError> {
    let dev_err = |e: cpal::Error| CaptureError::Device(e.to_string());
    let supported = if loopback { device.default_output_config() } else { device.default_input_config() }
        .map_err(dev_err)?;
    let config = supported.config();
    let mut resampler = Resampler::new(config.sample_rate, config.channels, SAMPLE_RATE);
    let wrap = move |mono: Vec<f32>| if loopback { Packet::Them(mono) } else { Packet::Me(mono) };
    let on_error = move |e: cpal::Error| {
        tracing::warn!("audio stream error: {e}");
        if let Ok(mut slot) = errors.lock() {
            *slot = Some(e.to_string());
        }
    };
    let mut out = Vec::with_capacity(4096);
    let mut deliver = move |samples: &[f32]| {
        out.clear();
        resampler.process(samples, &mut out);
        if !out.is_empty() {
            // A full queue means the audio thread is stalled; dropping beats blocking the device.
            let _ = tx.try_send(wrap(out.clone()));
        }
    };
    let stream = match supported.sample_format() {
        SampleFormat::F32 => {
            device.build_input_stream::<f32, _, _>(config, move |d, _| deliver(d), on_error, None)
        }
        SampleFormat::I16 => {
            let mut buf = Vec::new();
            device.build_input_stream::<i16, _, _>(
                config,
                move |d, _| {
                    buf.clear();
                    buf.extend(d.iter().map(|&s| f32::from(s) / 32768.0));
                    deliver(&buf);
                },
                on_error,
                None,
            )
        }
        SampleFormat::I32 => {
            let mut buf = Vec::new();
            device.build_input_stream::<i32, _, _>(
                config,
                move |d, _| {
                    buf.clear();
                    buf.extend(d.iter().map(|&s| s as f32 / 2_147_483_648.0));
                    deliver(&buf);
                },
                on_error,
                None,
            )
        }
        other => return Err(CaptureError::Device(format!("unsupported sample format {other:?}"))),
    }
    .map_err(dev_err)?;
    stream.play().map_err(dev_err)?;
    Ok(stream)
}

/// The two capture streams. cpal streams are not `Send` on every platform, so they live on a
/// thread of their own until `stop`.
pub struct DeviceSource {
    mic_id: Option<String>,
    output_id: Option<String>,
    changed_output: Option<bool>,
    live: Option<LiveCapture>,
    ordinary_live: bool,
    handle: Option<(JoinHandle<()>, SyncSender<()>)>,
    pub errors: Arc<Mutex<Option<String>>>,
}

#[derive(Clone)]
struct LiveCapture {
    isolation: Isolation,
    #[cfg(windows)]
    application: Option<String>,
}

impl DeviceSource {
    pub fn new(mic_id: Option<String>, output_id: Option<String>) -> Self {
        Self {
            mic_id,
            output_id,
            changed_output: None,
            live: None,
            ordinary_live: false,
            handle: None,
            errors: Arc::new(Mutex::new(None)),
        }
    }

    pub fn live(
        mic_id: Option<String>,
        output_id: Option<String>,
        changed_output: Option<bool>,
        isolation: Isolation,
    ) -> Self {
        Self {
            changed_output,
            live: Some(LiveCapture {
                isolation,
                #[cfg(windows)]
                application: None,
            }),
            ..Self::new(mic_id, output_id)
        }
    }

    #[cfg(windows)]
    pub fn live_for_application(
        mic_id: Option<String>,
        output_id: Option<String>,
        changed_output: Option<bool>,
        isolation: Isolation,
        application_id: String,
    ) -> Self {
        Self {
            changed_output,
            live: Some(LiveCapture { isolation, application: Some(application_id) }),
            ..Self::new(mic_id, output_id)
        }
    }

    /// Recovery after the owner has closed every player. Remain on the selected endpoint.
    pub fn ordinary_live(mic_id: Option<String>, output_id: Option<String>) -> Self {
        Self { ordinary_live: true, ..Self::new(mic_id, output_id) }
    }

    /// A live selection must open the chosen endpoint or leave the current capture in place.
    pub fn for_switch(mic_id: Option<String>, output_id: Option<String>, changed_output: bool) -> Self {
        Self { changed_output: Some(changed_output), ..Self::new(mic_id, output_id) }
    }
}

// Each variant owns its stream until the source is stopped or switched.
enum CallOutput {
    Endpoint {
        _stream: Stream,
    },
    #[cfg(windows)]
    Process {
        _stream: process_loopback::ProcessCapture,
    },
    Disconnected,
}

fn open_call_output(
    selected: Option<&str>,
    changed: Option<bool>,
    live: Option<LiveCapture>,
    ordinary_live: bool,
    tx: SyncSender<Packet>,
    errors: Arc<Mutex<Option<String>>>,
) -> Result<CallOutput, CaptureError> {
    // Never replace a specifically selected live endpoint with another device without a choice.
    let selected = selected.filter(|id| !id.is_empty());
    let hosted = live.is_some() || ordinary_live;
    let device = find(selected, true, hosted || changed == Some(true));
    let device = match device {
        Err(reason) if changed == Some(true) => return Err(reason),
        other => other,
    };
    if let Some(route) = live.as_ref() {
        let isolation = &route.isolation;
        #[cfg(windows)]
        {
            let endpoint = device.as_ref().ok().and_then(|d| d.id().ok()).map(|id| id.to_string());
            // Application capture can never silently fall back to a whole endpoint. A
            // rejected selection leaves the existing source in place during a live switch.
            if let Some(application) = route.application.as_ref() {
                let endpoint = endpoint.ok_or_else(|| {
                    CaptureError::Device("The selected playback output disconnected.".into())
                })?;
                let stream = process_loopback::ProcessCapture::start_for_scope(
                    endpoint,
                    selected.is_none(),
                    tx,
                    isolation.clone(),
                    Some(application.clone()),
                )
                .map_err(CaptureError::Device)?;
                return Ok(CallOutput::Process { _stream: stream });
            }
            if let Some(endpoint) = endpoint {
                match process_loopback::ProcessCapture::start(
                    endpoint,
                    selected.is_none(),
                    tx.clone(),
                    isolation.clone(),
                ) {
                    Ok(stream) => return Ok(CallOutput::Process { _stream: stream }),
                    Err(reason) => isolation
                        .unavailable(format!("Meeting transcription uses the selected output. {reason}")),
                }
            }
        }
        #[cfg(not(windows))]
        isolation.unavailable("This system does not support playback isolation.");
    }
    let device = match device {
        Ok(device) => device,
        Err(reason) if hosted && selected.is_some() => {
            if let Some(route) = live {
                route.isolation.unavailable(
                    "The selected call output is disconnected. Choose an available output in Live audio.",
                );
            }
            tracing::warn!("selected call output unavailable: {reason}");
            return Ok(CallOutput::Disconnected);
        }
        Err(reason) => return Err(reason),
    };
    open(&device, true, tx, errors).map(|stream| CallOutput::Endpoint { _stream: stream })
}

impl AudioSource for DeviceSource {
    fn start(&mut self, tx: SyncSender<Packet>) -> Result<(), CaptureError> {
        let (mic_id, output_id, errors) = (self.mic_id.clone(), self.output_id.clone(), self.errors.clone());
        let changed_output = self.changed_output;
        let live = self.live.clone();
        let ordinary_live = self.ordinary_live;
        let (ready_tx, ready_rx) = sync_channel::<Result<(), CaptureError>>(1);
        let (stop_tx, stop_rx) = sync_channel::<()>(1);
        let handle = std::thread::Builder::new()
            .name("copilot-capture".into())
            .spawn(move || {
                let streams = (|| {
                    let mic = find(mic_id.as_deref(), false, changed_output == Some(false))?;
                    let me = open(&mic, false, tx.clone(), errors.clone())?;
                    let them = open_call_output(
                        output_id.as_deref(),
                        changed_output,
                        live,
                        ordinary_live,
                        tx,
                        errors,
                    )?;
                    Ok::<_, CaptureError>((them, me))
                })();
                match streams {
                    Ok(streams) => {
                        let _ = ready_tx.send(Ok(()));
                        let _ = stop_rx.recv();
                        drop(streams);
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                    }
                }
            })
            .map_err(|e| CaptureError::Other(e.to_string()))?;
        ready_rx.recv().map_err(|e| CaptureError::Other(e.to_string()))??;
        self.handle = Some((handle, stop_tx));
        Ok(())
    }

    fn stop(&mut self) {
        if let Some((handle, stop)) = self.handle.take() {
            let _ = stop.send(());
            let _ = handle.join();
        }
    }
}

/// Plays the audio test's tone ([`super::check::tone`]) once on an output device, on the
/// calling thread, and returns when it has played.
pub fn play_tone(output_id: Option<&str>) -> Result<(), CaptureError> {
    let device = find(output_id, true, false)?;
    let dev_err = |e: cpal::Error| CaptureError::Device(e.to_string());
    let supported = device.default_output_config().map_err(dev_err)?;
    let config = supported.config();
    let channels = usize::from(config.channels.max(1));
    let samples = super::check::tone(super::check::TONE_MS, config.sample_rate);
    let mut at = 0usize;
    let mut next = move || {
        let s = samples.get(at).copied().unwrap_or(0.0);
        at += 1;
        s
    };
    let on_error = |e: cpal::Error| tracing::warn!("test tone: {e}");
    let stream = match supported.sample_format() {
        SampleFormat::F32 => device.build_output_stream::<f32, _, _>(
            config,
            move |out, _| {
                for frame in out.chunks_mut(channels) {
                    frame.fill(next());
                }
            },
            on_error,
            None,
        ),
        SampleFormat::I16 => device.build_output_stream::<i16, _, _>(
            config,
            move |out, _| {
                for frame in out.chunks_mut(channels) {
                    #[allow(clippy::cast_possible_truncation)]
                    frame.fill((next() * 32767.0) as i16);
                }
            },
            on_error,
            None,
        ),
        other => return Err(CaptureError::Device(format!("unsupported sample format {other:?}"))),
    }
    .map_err(dev_err)?;
    stream.play().map_err(dev_err)?;
    std::thread::sleep(std::time::Duration::from_millis(u64::from(super::check::TONE_MS) + 150));
    drop(stream);
    Ok(())
}
