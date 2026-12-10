//! WASAPI's virtual stream takes one process tree and no endpoint selector. Capture
//! either the explicitly chosen meeting process or everything except CoRuby when the
//! chosen device is the only enabled output.
use std::mem::ManuallyDrop;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::Win32::Foundation::{CloseHandle, E_FAIL, E_UNEXPECTED, HANDLE, WAIT_FAILED};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{BLOB, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;
use windows_core::{HRESULT, Interface, Ref, Result, implement};

use crate::audio::{SAMPLE_RATE, isolation::Isolation, source::Packet, to_f32};

#[path = "meeting_application.rs"]
pub(super) mod application;
#[path = "playback_endpoint_watch.rs"]
mod endpoint;
#[path = "process_capture_scope.rs"]
mod scope;

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated {
    done: SyncSender<()>,
    // The asynchronous operation retains the completion handler, including the backing
    // storage for its activation blob, even if we time out waiting for the callback.
    _params: Arc<AUDIOCLIENT_ACTIVATION_PARAMS>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(&self, _: Ref<IActivateAudioInterfaceAsyncOperation>) -> Result<()> {
        let _ = self.done.try_send(());
        Ok(())
    }
}

fn activate(target: u32, mode: PROCESS_LOOPBACK_MODE) -> Result<IAudioClient> {
    let params = Arc::new(AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target,
                ProcessLoopbackMode: mode,
            },
        },
    });
    // PROPVARIANT normally frees a VT_BLOB with CoTaskMemFree. This blob borrows the
    // handler's Rust-owned allocation and Windows takes an input-only parameter.
    let mut blob = ManuallyDrop::new(PROPVARIANT::default());
    let fields = unsafe { &mut blob.Anonymous.Anonymous };
    fields.vt = VT_BLOB;
    fields.Anonymous.blob = BLOB {
        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
        pBlobData: Arc::as_ptr(&params).cast_mut().cast(),
    };
    let (done, activated) = sync_channel(1);
    let handler: IActivateAudioInterfaceCompletionHandler = Activated { done, _params: params }.into();
    let operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*blob),
            &handler,
        )?
    };
    activated
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| windows_core::Error::new(E_FAIL, "Windows audio activation timed out."))?;
    let mut hr = HRESULT::default();
    let mut result = None;
    unsafe { operation.GetActivateResult(&mut hr, &mut result)? };
    hr.ok()?;
    result.ok_or(E_UNEXPECTED)?.cast()
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct Stream {
    capture: IAudioCaptureClient,
    client: IAudioClient,
    event: OwnedHandle,
}

impl Stream {
    fn open(scope: &CaptureScope) -> Result<Self> {
        let client = match scope {
            CaptureScope::Endpoint(_) => activate(std::process::id(), PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE),
            CaptureScope::Application(process) => activate(process.pid, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE),
        }.map_err(|error| windows_core::Error::new(error.code(),
            format!("Windows could not start process audio capture. It requires Windows build 20348 or later. {error}")))?;
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as u16,
            nChannels: 1,
            nSamplesPerSec: SAMPLE_RATE,
            nAvgBytesPerSec: SAMPLE_RATE * 2,
            nBlockAlign: 2,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK
                    | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
                0,
                0,
                &format,
                None,
            )?;
            let event = OwnedHandle(CreateEventW(None, false, false, None)?);
            client.SetEventHandle(event.0)?;
            let capture = client.GetService()?;
            client.Start()?;
            Ok(Self { capture, client, event })
        }
    }

    fn drain(&self, tx: &SyncSender<Packet>, scope: &CaptureScope) -> Result<()> {
        unsafe {
            // A bounded wait also lets stop interrupt a silent or invalidated audio driver.
            if WaitForSingleObject(self.event.0, 25) == WAIT_FAILED {
                return Err(windows_core::Error::from_thread());
            }
            if let CaptureScope::Application(process) = scope {
                process.validate()?;
            }
            while self.capture.GetNextPacketSize()? != 0 {
                scope.validate()?;
                let (mut data, mut count, mut flags) = (std::ptr::null_mut(), 0, 0);
                self.capture.GetBuffer(&mut data, &mut count, &mut flags, None, None)?;
                // A silent packet may legitimately have a null pointer. GetBuffer owns the
                // PCM16 mono samples until ReleaseBuffer and we copy them before returning.
                let samples = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                    vec![0.; count as usize]
                } else {
                    to_f32(std::slice::from_raw_parts(data.cast::<i16>(), count as usize))
                };
                self.capture.ReleaseBuffer(count)?;
                scope.deliver(tx, samples)?;
            }
        }
        Ok(())
    }
}

enum CaptureScope {
    Endpoint(scope::Scope),
    Application(application::SelectedProcess),
}

impl CaptureScope {
    fn validate(&self) -> Result<()> {
        match self {
            Self::Endpoint(endpoint) => endpoint.validate(),
            Self::Application(process) => process.validate(),
        }
    }

    fn arm(&self) -> Result<()> {
        match self {
            Self::Endpoint(endpoint) => endpoint.arm(),
            Self::Application(process) => process.validate(),
        }
    }

    fn deliver(&self, tx: &SyncSender<Packet>, samples: Vec<f32>) -> Result<()> {
        match self {
            Self::Endpoint(endpoint) => endpoint.deliver(tx, samples),
            Self::Application(process) => {
                process.validate()?;
                if !samples.is_empty() {
                    let _ = tx.try_send(Packet::Them(samples));
                }
                Ok(())
            }
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
    }
}

pub(super) struct ProcessCapture {
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl ProcessCapture {
    pub(super) fn start(
        output_id: String,
        follows_default: bool,
        tx: SyncSender<Packet>,
        isolation: Isolation,
    ) -> std::result::Result<Self, String> {
        Self::start_for_scope(output_id, follows_default, tx, isolation, None)
    }

    pub(super) fn start_for_scope(
        output_id: String,
        follows_default: bool,
        tx: SyncSender<Packet>,
        isolation: Isolation,
        application_id: Option<String>,
    ) -> std::result::Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let quitting = stop.clone();
        let (ready, started) = sync_channel(1);
        let worker = std::thread::Builder::new()
            .name("coruby-process-loopback".into())
            .spawn(move || {
                // CPAL may initialize an STA on its device thread. Activate, use and release all
                // process-loopback COM interfaces on a dedicated MTA thread.
                let initialized = (|| -> Result<_> {
                    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
                    let apartment = Apartment;
                    let scope = match application_id.as_deref() {
                        Some(id) => {
                            CaptureScope::Application(application::SelectedProcess::open(id, &output_id)?)
                        }
                        None => CaptureScope::Endpoint(scope::Scope::open(&output_id, isolation.clone())?),
                    };
                    let stream = Stream::open(&scope)?;
                    let watch = match endpoint::Watch::start(output_id, follows_default, isolation.clone()) {
                        Ok(watch) => Some(watch),
                        // The process stream is still safe and still captures only the
                        // chosen app when its playback device cannot report disconnection.
                        Err(reason) if application_id.is_some() => {
                            isolation.unavailable(format!(
                                "CoRuby playback is unavailable on this output. {reason}"
                            ));
                            None
                        }
                        Err(reason) => return Err(reason),
                    };
                    scope.arm()?;
                    Ok((apartment, scope, stream, watch))
                })();
                let (_apartment, scope, stream, _watch) = match initialized {
                    Ok(pair) => pair,
                    Err(e) => {
                        let _ = ready.send(Err(e.to_string()));
                        return;
                    }
                };
                if ready.send(Ok(())).is_err() {
                    return;
                }
                while !quitting.load(Ordering::Acquire) {
                    if let Err(e) = stream.drain(&tx, &scope) {
                        // The owner must stop every player before it can switch back to an
                        // ordinary endpoint. Never mix unfiltered endpoint samples into this queue.
                        isolation.capture_failed(format!("Windows playback isolation stopped. {e}"));
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        started.recv().map_err(|e| e.to_string())??;
        Ok(Self { stop, worker: Some(worker) })
    }
}

impl Drop for ProcessCapture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
#[path = "process_loopback_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "process_loopback_speech_tests.rs"]
mod speech_tests;
