//! The meeting audio comes from WASAPI render processes on the selected endpoint.
use std::mem::ManuallyDrop;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::Win32::Foundation::{CloseHandle, E_FAIL, E_UNEXPECTED, HANDLE};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{BLOB, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};

use windows::Win32::System::Variant::VT_BLOB;
use windows_core::{HRESULT, Interface, Ref, Result, implement};

use crate::audio::{SAMPLE_RATE, clock::Fifo, isolation::Isolation, source::Packet, to_f32};

#[path = "meeting_application.rs"]
mod application;
pub use application::ancestry::{remember_windows_launch_ancestry, windows_launch_predates_or_includes};
#[path = "playback_endpoint_watch.rs"]
mod endpoint;
#[path = "endpoint_process_mix.rs"]
mod mix;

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
    client: IAudioClient,
    capture: IAudioCaptureClient,
    fifo: Fifo,
}

impl Stream {
    fn open(pid: u32, mode: PROCESS_LOOPBACK_MODE) -> Result<Self> {
        let client = activate(pid, mode).map_err(|e| {
            windows_core::Error::new(
                e.code(),
                "Windows could not isolate meeting audio. Windows build 20348 or later is required.",
            )
        })?;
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
                AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
                0,
                0,
                &format,
                None,
            )?;
            let capture = client.GetService()?;
            client.Start()?;
            Ok(Self { client, capture, fifo: Fifo::default() })
        }
    }

    fn read(&mut self) -> Result<()> {
        unsafe {
            while self.capture.GetNextPacketSize()? != 0 {
                let (mut data, mut count, mut flags) = (std::ptr::null_mut(), 0, 0);
                self.capture.GetBuffer(&mut data, &mut count, &mut flags, None, None)?;
                let samples = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                    vec![0.; count as usize]
                } else {
                    to_f32(std::slice::from_raw_parts(data.cast::<i16>(), count as usize))
                };
                self.capture.ReleaseBuffer(count)?;
                self.fifo.push(&samples);
            }
        }
        Ok(())
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
    }
}

pub(super) struct ProcessCapture {
    stop: std::sync::mpsc::Sender<()>,
    worker: Option<JoinHandle<()>>,
}

pub(super) fn can_retry(error: &windows_core::Error) -> bool {
    error.code() == windows::Win32::Foundation::ERROR_RETRY.to_hresult()
        || error.code() == windows::Win32::Foundation::ERROR_NOT_FOUND.to_hresult()
        || matches!(error.code(), AUDCLNT_E_DEVICE_INVALIDATED | AUDCLNT_E_RESOURCES_INVALIDATED)
}

/// Metadata-only check while ordinary endpoint transcription continues. Opening
/// actual capture streams is reserved for a successful recovery.
pub(super) fn can_isolate(output: &str, isolation: &Isolation) -> bool {
    std::thread::scope(|scope| {
        scope
            .spawn(|| -> Result<bool> {
                unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
                let _apartment = Apartment;
                endpoint::check_connected(output, isolation)?;
                let mut routes = application::ProcessRoutes::new(output)?;
                let stable = routes.safety_epoch();
                if !routes.sole_output()? {
                    routes.snapshot()?;
                }
                // Let short-lived cross-output streams settle while the ordinary
                // capture is still running. Actual activation validates the route again.
                std::thread::sleep(Duration::from_millis(100));
                Ok((routes.sole_output()? || routes.snapshot().is_ok()) && stable == routes.safety_epoch())
            })
            .join()
            .is_ok_and(|result| result.unwrap_or(false))
    })
}

impl ProcessCapture {
    pub(super) fn start(
        output_id: String,
        follows_default: bool,
        tx: SyncSender<Packet>,
        isolation: Isolation,
    ) -> Result<Self> {
        let (stop, quitting) = channel();
        let (ready, started) = sync_channel(1);
        let worker = std::thread::Builder::new()
            .name("coruby-meeting-audio".into())
            .spawn(move || Self::run(output_id, follows_default, tx, isolation, quitting, ready))
            .map_err(|e| windows_core::Error::new(E_FAIL, e.to_string()))?;
        started.recv().map_err(|e| windows_core::Error::new(E_FAIL, e.to_string()))??;
        Ok(Self { stop, worker: Some(worker) })
    }

    fn run(
        output_id: String,
        follows_default: bool,
        tx: SyncSender<Packet>,
        isolation: Isolation,
        quitting: Receiver<()>,
        ready: SyncSender<Result<()>>,
    ) {
        // CPAL can initialize STA. Keep process activation, capture and release on one MTA.
        let setup = (|| -> Result<_> {
            unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
            let apartment = Apartment;
            endpoint::check_connected(&output_id, &isolation)?;
            let mix = mix::MeetingMix::open(&output_id)?;
            let watch = endpoint::Watch::start(output_id.clone(), follows_default, isolation.clone())?;
            Ok((apartment, mix, watch))
        })();
        let (_apartment, mut mix, _watch) = match setup {
            Ok(parts) => parts,
            Err(error) => {
                let _ = ready.send(Err(error));
                return;
            }
        };
        if ready.send(Ok(())).is_err() {
            return;
        }
        loop {
            if isolation.needs_fallback() {
                break;
            }
            if let Err(error) = mix.poll(&tx) {
                // This endpoint already supported isolation. Drivers can return different
                // errors for the same unplug, so retain its identity once it has worked.
                if !isolation.needs_fallback() {
                    isolation.capture_failed_with_retry(error.message(), Some(output_id));
                }
                break;
            }
            if !matches!(
                quitting.recv_timeout(Duration::from_millis(5)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ) {
                break;
            }
        }
    }
}

impl Drop for ProcessCapture {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
#[path = "process_loopback_speech_tests.rs"]
mod speech_tests;
#[cfg(test)]
#[path = "process_loopback_tests.rs"]
mod tests;
