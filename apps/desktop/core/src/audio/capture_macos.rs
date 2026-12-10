//! The native bridge captures the system mix and uses AudioQueue for the selected
//! microphone and playback device. The system mix includes the app's test tone.

use super::SAMPLE_RATE;
use super::resample::Resampler;
use super::source::Packet;
use std::sync::mpsc::SyncSender;

struct Frames {
    tx: SyncSender<Packet>,
    microphone: bool,
    format: Option<(u32, u16, Resampler)>,
}

impl Frames {
    fn new(tx: SyncSender<Packet>, microphone: bool) -> Self {
        Self { tx, microphone, format: None }
    }

    fn push(&mut self, samples: &[f32], rate: u32, channels: u16) -> Result<(), &'static str> {
        if !(8_000..=192_000).contains(&rate)
            || !(1..=8).contains(&channels)
            || !samples.len().is_multiple_of(usize::from(channels))
            || samples.len() > rate as usize * usize::from(channels)
            || samples.iter().any(|sample| !sample.is_finite())
        {
            return Err("The audio device supplied an unsupported PCM format.");
        }
        if self
            .format
            .as_ref()
            .is_none_or(|(old_rate, old_channels, _)| *old_rate != rate || *old_channels != channels)
        {
            self.format = Some((rate, channels, Resampler::new(rate, channels, SAMPLE_RATE)));
        }
        let mut mono = Vec::new();
        self.format.as_mut().unwrap().2.process(samples, &mut mono);
        if !mono.is_empty() {
            let packet = if self.microphone { Packet::Me(mono) } else { Packet::Them(mono) };
            // A stalled consumer must never block a native audio callback.
            let _ = self.tx.try_send(packet);
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod native {
    use super::super::isolation::Isolation;
    use super::super::source::{AudioSource, CaptureError, Packet};
    use super::Frames;
    use serde::{Deserialize, Serialize};
    use std::ffi::{CStr, CString, c_char, c_void};
    use std::sync::mpsc::{SyncSender, sync_channel};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;

    unsafe extern "C" {
        fn copilot_audio_microphone_authorization() -> i32;
        fn copilot_audio_system_preflight() -> bool;
        fn copilot_audio_bundle_path(read_only: *mut i32) -> *mut c_char;
        fn copilot_audio_request_microphone(failure: *mut *mut c_char) -> bool;
        fn copilot_audio_devices(output: bool) -> *mut c_char;
        fn copilot_audio_free(value: *mut c_char);
        fn copilot_audio_support_environment(version: *mut u32, signing: *mut i32);
        fn copilot_audio_start_filtered(
            microphone_uid: *const c_char,
            system_audio: bool,
            output_uid: *const c_char,
            follow_default: bool,
            context: *mut c_void,
            samples: unsafe extern "C" fn(*mut c_void, bool, *const f32, usize, u32, u16),
            error: unsafe extern "C" fn(*mut c_void, *const c_char),
            diagnostic: unsafe extern "C" fn(*mut c_void, i32, i32, i32, i32, bool),
            isolation: Option<unsafe extern "C" fn(*mut c_void, i32, *const c_char)>,
            filter_failure: *mut bool,
            failure: *mut *mut c_char,
        ) -> *mut c_void;
        fn copilot_audio_stop(handle: *mut c_void);
        fn copilot_audio_tone(
            uid: *const c_char,
            samples: *const f32,
            count: usize,
            rate: u32,
            failure: *mut *mut c_char,
        ) -> bool;
    }

    #[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
    pub struct DeviceInfo {
        /// CoreAudio's stable UID, using the same prefix as the previous CPAL backend.
        pub id: String,
        pub name: String,
        pub is_default: bool,
    }

    unsafe fn take_string(raw: *mut c_char) -> Option<String> {
        if raw.is_null() {
            return None;
        }
        // SAFETY: the bridge returns an owned, NUL-terminated allocation.
        let text = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
        unsafe { copilot_audio_free(raw) };
        Some(text)
    }

    fn request_microphone() -> Result<(), CaptureError> {
        let mut failure = std::ptr::null_mut();
        // SAFETY: a failed consent request returns an owned error string, released here.
        if unsafe { copilot_audio_request_microphone(&mut failure) } {
            Ok(())
        } else {
            let message =
                unsafe { take_string(failure) }.unwrap_or_else(|| "Could not access the microphone.".into());
            Err(CaptureError::Device(message))
        }
    }

    fn devices(output: bool) -> Vec<DeviceInfo> {
        // SAFETY: the returned string is owned and released exactly once.
        let Some(json) = (unsafe { take_string(copilot_audio_devices(output)) }) else {
            return Vec::new();
        };
        serde_json::from_str(&json).unwrap_or_else(|error| {
            tracing::warn!("could not read Mac audio devices: {error}");
            Vec::new()
        })
    }

    /// AVAuthorizationStatus for the microphone and a conservative ScreenCaptureKit preflight.
    /// A negative screen preflight can still allow an audio-only session.
    pub fn audio_permissions() -> (&'static str, &'static str) {
        // SAFETY: both bridge functions return scalar status and never request access.
        let microphone = match unsafe { copilot_audio_microphone_authorization() } {
            0 => "not_determined",
            1 => "restricted",
            2 => "denied",
            3 => "granted",
            _ => "unknown",
        };
        let system_audio = if unsafe { copilot_audio_system_preflight() } { "granted" } else { "unknown" };
        (microphone, system_audio)
    }

    pub fn support_environment() -> (String, i32) {
        let mut version = [0u32; 3];
        let mut signing = 0;
        // SAFETY: the native bridge writes exactly three version integers and a single signature classification.
        unsafe { copilot_audio_support_environment(version.as_mut_ptr(), &mut signing) };
        (format!("{}.{}.{}", version[0], version[1], version[2]), signing)
    }
    pub type SupportRecorder = Box<dyn Fn(i32, i32, i32, i32, bool) + Send + Sync>;
    static SUPPORT: std::sync::OnceLock<fn() -> SupportRecorder> = std::sync::OnceLock::new();
    pub fn set_support_recorder(factory: fn() -> SupportRecorder) {
        let _ = SUPPORT.set(factory);
    }

    pub fn app_location() -> (Option<String>, Option<bool>) {
        let mut read_only = -1;
        // SAFETY: the bridge returns an owned path for an app bundle and a scalar volume flag.
        let path = unsafe { take_string(copilot_audio_bundle_path(&mut read_only)) };
        let read_only = match read_only {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        };
        (path, read_only)
    }

    pub fn input_devices() -> Vec<DeviceInfo> {
        devices(false)
    }
    pub fn output_devices() -> Vec<DeviceInfo> {
        devices(true)
    }

    fn find(id: Option<&str>, output: bool, strict: bool) -> Result<DeviceInfo, CaptureError> {
        let devices = devices(output);
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            if let Some(device) = devices.iter().find(|device| device.id == id) {
                return Ok(device.clone());
            }
            if strict {
                let what = if output { "output" } else { "microphone" };
                return Err(CaptureError::Device(format!("The selected {what} is no longer available.")));
            }
            tracing::warn!("audio device {id} not found; using the default");
        }
        devices.into_iter().find(|device| device.is_default).ok_or(CaptureError::NoDevice(if output {
            "output"
        } else {
            "microphone"
        }))
    }

    pub fn resolve(id: Option<&str>, output: bool) -> Option<String> {
        find(id, output, false).ok().map(|device| device.id)
    }

    fn uid(device: &DeviceInfo) -> Result<CString, CaptureError> {
        native_uid(&device.id)
    }

    fn native_uid(id: &str) -> Result<CString, CaptureError> {
        CString::new(id.strip_prefix("coreaudio:").unwrap_or(id))
            .map_err(|_| CaptureError::Device("Invalid audio device ID.".into()))
    }

    struct Callbacks {
        isolation: Option<Isolation>,
        diagnostics: Option<SupportRecorder>,
        microphone: Mutex<Frames>,
        system: Mutex<Frames>,
        errors: Arc<Mutex<Option<String>>>,
    }
    impl Callbacks {
        fn error(&self, error: String) {
            tracing::warn!("Mac audio: {error}");
            if let Ok(mut slot) = self.errors.lock() {
                *slot = Some(error);
            }
        }
    }

    unsafe extern "C" fn on_samples(
        context: *mut c_void,
        microphone: bool,
        samples: *const f32,
        count: usize,
        rate: u32,
        channels: u16,
    ) {
        if context.is_null() || samples.is_null() || count == 0 {
            return;
        }
        // The native bridge owns the callback lifetime; stop drains both queues before
        // NativeCapture releases this box. Bound the length before making a slice.
        let context = unsafe { &*context.cast::<Callbacks>() };
        if count > 192_000 * 8 {
            context.error("The audio device supplied an oversized buffer.".into());
            return;
        }
        let samples = unsafe { std::slice::from_raw_parts(samples, count) };
        let state = if microphone { &context.microphone } else { &context.system };
        if let Ok(mut state) = state.lock() {
            if let Err(error) = state.push(samples, rate, channels) {
                context.error(error.into());
            }
        }
    }

    unsafe extern "C" fn on_diagnostic(
        context: *mut c_void,
        stage: i32,
        domain: i32,
        code: i32,
        mic: i32,
        screen: bool,
    ) {
        // SAFETY: stop drains the callback queue before the owning box can be released.
        if let Some(callback) =
            unsafe { context.cast::<Callbacks>().as_ref() }.and_then(|ctx| ctx.diagnostics.as_ref())
        {
            callback(stage, domain, code, mic, screen);
        }
    }
    unsafe extern "C" fn on_error(context: *mut c_void, error: *const c_char) {
        if context.is_null() || error.is_null() {
            return;
        }
        // SAFETY: the bridge passes a borrowed string valid for this callback.
        unsafe { &*context.cast::<Callbacks>() }
            .error(unsafe { CStr::from_ptr(error) }.to_string_lossy().into_owned());
    }

    unsafe extern "C" fn on_isolation(context: *mut c_void, event: i32, message: *const c_char) {
        // Same queue/lifetime as on_error. Only a live source installs this callback.
        let callbacks = unsafe { &*context.cast::<Callbacks>() };
        if let Some(isolation) = &callbacks.isolation {
            let message = unsafe { CStr::from_ptr(message) }.to_string_lossy().into_owned();
            match event {
                0 => isolation.ready(message),
                2 => isolation.capture_failed(message),
                3 => isolation
                    .unavailable_with_retry("Waiting for the selected earbuds to reconnect.", Some(message)),
                _ => isolation.unavailable(message),
            }
        }
    }

    struct LiveRoute<'a> {
        output_id: Option<&'a str>,
        follow_default: bool,
        isolation: Isolation,
    }

    struct NativeCapture {
        handle: *mut c_void,
        _callbacks: Box<Callbacks>,
    }
    impl NativeCapture {
        fn start(
            microphone: Option<&DeviceInfo>,
            system_audio: bool,
            live: Option<LiveRoute<'_>>,
            tx: SyncSender<Packet>,
            errors: Arc<Mutex<Option<String>>>,
            diagnostics: Option<SupportRecorder>,
        ) -> Result<Self, CaptureError> {
            let mic_uid = microphone.map(uid).transpose()?;
            let output_uid = live.as_ref().and_then(|route| route.output_id).map(native_uid).transpose()?;
            let follow_default = live.as_ref().is_some_and(|route| route.follow_default);
            let mut callbacks = Box::new(Callbacks {
                isolation: live.as_ref().map(|route| route.isolation.clone()),
                diagnostics,
                microphone: Mutex::new(Frames::new(tx.clone(), true)),
                system: Mutex::new(Frames::new(tx, false)),
                errors,
            });
            let mut failure = std::ptr::null_mut();
            // SAFETY: the box stays at a stable address until the native stop has drained
            // callbacks. A failed start also drains callbacks before returning NULL.
            let mut start = |filtered: bool| {
                let mut filter_failure = false;
                let handle = unsafe {
                    copilot_audio_start_filtered(
                        mic_uid.as_ref().map_or(std::ptr::null(), |uid| uid.as_ptr()),
                        system_audio,
                        output_uid.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                        follow_default,
                        (&mut *callbacks as *mut Callbacks).cast(),
                        on_samples,
                        on_error,
                        on_diagnostic,
                        if filtered { Some(on_isolation) } else { None },
                        &mut filter_failure,
                        &mut failure,
                    )
                };
                (handle, filter_failure, unsafe { take_string(std::mem::take(&mut failure)) })
            };
            let (mut handle, filter_failure, mut message) = start(live.is_some());
            if handle.is_null() && filter_failure {
                if let Some(route) = &live {
                    let detail = message.as_deref().unwrap_or("ScreenCaptureKit rejected the stream.");
                    route.isolation.unavailable(format!("Playback isolation is unavailable. {detail}"));
                }
                // Capture was fully torn down before this ordinary source starts.
                (handle, _, message) = start(false);
            }
            if handle.is_null() {
                return Err(CaptureError::Device(
                    message.unwrap_or_else(|| "Mac audio capture could not start.".into()),
                ));
            }
            Ok(Self { handle, _callbacks: callbacks })
        }
    }
    impl Drop for NativeCapture {
        fn drop(&mut self) {
            // SAFETY: this unique handle is stopped once, before the callbacks box is freed.
            unsafe { copilot_audio_stop(self.handle) };
        }
    }

    pub struct DeviceSource {
        mic_id: Option<String>,
        output_id: Option<String>,
        changed_output: Option<bool>,
        isolation: Option<Isolation>,
        microphone: bool,
        system_audio: bool,
        handle: Option<(JoinHandle<()>, SyncSender<()>)>,
        pub errors: Arc<Mutex<Option<String>>>,
    }
    impl DeviceSource {
        pub fn new(mic_id: Option<String>, output_id: Option<String>) -> Self {
            Self::for_check(mic_id, output_id, true, true)
        }

        /// Each Test button opens only its own devices and macOS permission prompt.
        pub fn for_check(
            mic_id: Option<String>,
            output_id: Option<String>,
            microphone: bool,
            system_audio: bool,
        ) -> Self {
            Self {
                mic_id,
                output_id,
                changed_output: None,
                isolation: None,
                microphone,
                system_audio,
                handle: None,
                errors: Arc::new(Mutex::new(None)),
            }
        }

        /// Live calls exclude playback from the current process throughout capture.
        pub fn live(
            mic_id: Option<String>,
            output_id: Option<String>,
            changed_output: Option<bool>,
            isolation: Isolation,
        ) -> Self {
            let mut source = Self::new(mic_id, output_id);
            source.changed_output = changed_output;
            source.isolation = Some(isolation);
            source
        }

        /// The endpoint the user just chose must still be available at handoff.
        pub fn for_switch(mic_id: Option<String>, output_id: Option<String>, changed_output: bool) -> Self {
            let mut source = Self::new(mic_id, output_id);
            source.changed_output = Some(changed_output);
            source
        }
    }
    impl AudioSource for DeviceSource {
        fn microphone_only(&self) -> bool {
            self.microphone && !self.system_audio
        }

        fn use_microphone_only(&mut self) -> Result<(), CaptureError> {
            if !self.microphone {
                return Err(CaptureError::Other("The selected source has no microphone input.".into()));
            }
            if let Some(isolation) = self.isolation.take() {
                isolation.unavailable("Read-aloud is unavailable in microphone-only sessions.");
            }
            self.system_audio = false;
            self.output_id = None;
            Ok(())
        }

        fn start(&mut self, tx: SyncSender<Packet>) -> Result<(), CaptureError> {
            self.stop();
            let (mic, output, errors) = (self.mic_id.clone(), self.output_id.clone(), self.errors.clone());
            let changed_output = self.changed_output;
            let isolation = self.isolation.clone();
            let diagnostics = SUPPORT.get().map(|factory| factory());
            let (microphone, system_audio) = (self.microphone, self.system_audio);
            if let Ok(mut slot) = errors.lock() {
                *slot = None;
            }
            let (ready_tx, ready_rx) = sync_channel(1);
            let (stop_tx, stop_rx) = sync_channel(1);
            let handle = std::thread::Builder::new()
                .name("copilot-capture".into())
                .spawn(move || {
                    let capture = (|| {
                        // Some configurations hide the input list while mic access is off.
                        // Resolve consent on this explicit capture action before enumerating devices.
                        if microphone {
                            request_microphone().inspect_err(|_| {
                                if let Some(record) = diagnostics.as_ref() {
                                    // SAFETY: these scalar preflights never request consent.
                                    let mic = unsafe { copilot_audio_microphone_authorization() };
                                    if matches!(mic, 1 | 2) {
                                        record(5, 0, 0, mic, unsafe { copilot_audio_system_preflight() });
                                    }
                                }
                            })?;
                        }
                        // Output still identifies playback/tone routing. SCK captures the
                        // system mix rather than a single physical output's loopback.
                        let endpoint = if system_audio {
                            match find(
                                output.as_deref(),
                                true,
                                isolation.is_some() || changed_output == Some(true),
                            ) {
                                Ok(device) => Some(device),
                                // Losing the playback device cannot prevent SCK from transcribing the meeting.
                                Err(_) if isolation.is_some() && changed_output != Some(true) => None,
                                Err(error) => return Err(error),
                            }
                        } else {
                            None
                        };
                        let live = isolation.map(|isolation| LiveRoute {
                            // An explicitly selected headset can reconnect after this call starts.
                            output_id: endpoint
                                .as_ref()
                                .map(|device| device.id.as_str())
                                .or_else(|| output.as_deref().filter(|id| id.starts_with("coreaudio:"))),
                            follow_default: output.as_deref().is_none_or(str::is_empty),
                            isolation,
                        });
                        let mic = if microphone {
                            Some(find(mic.as_deref(), false, changed_output == Some(false))?)
                        } else {
                            None
                        };
                        NativeCapture::start(mic.as_ref(), system_audio, live, tx, errors, diagnostics)
                    })();
                    match capture {
                        Ok(capture) => {
                            if ready_tx.send(Ok(())).is_ok() {
                                let _ = stop_rx.recv();
                            }
                            drop(capture);
                        }
                        Err(error) => {
                            let _ = ready_tx.send(Err(error));
                        }
                    }
                })
                .map_err(|error| CaptureError::Other(error.to_string()))?;
            match ready_rx.recv() {
                Ok(Ok(())) => {
                    self.handle = Some((handle, stop_tx));
                    Ok(())
                }
                result => {
                    let _ = handle.join();
                    match result {
                        Ok(Err(error)) => Err(error),
                        Err(error) => Err(CaptureError::Other(error.to_string())),
                        _ => unreachable!(),
                    }
                }
            }
        }
        fn stop(&mut self) {
            if let Some((handle, stop)) = self.handle.take() {
                let _ = stop.send(());
                let _ = handle.join();
            }
        }
    }
    impl Drop for DeviceSource {
        fn drop(&mut self) {
            self.stop();
        }
    }

    #[test]
    fn a_normal_session_opens_both_sources_and_a_microphone_only_switch_keeps_its_scope() {
        let normal = DeviceSource::new(None, None);
        assert!(normal.microphone && normal.system_audio);

        let mut candidate = DeviceSource::for_switch(Some("new mic".into()), None, false);
        candidate.use_microphone_only().unwrap();
        assert!(candidate.microphone && !candidate.system_audio);
        assert_eq!(candidate.mic_id.as_deref(), Some("new mic"));
        assert_eq!(candidate.changed_output, Some(false));
    }

    pub fn play_tone(output_id: Option<&str>) -> Result<(), CaptureError> {
        let device = uid(&find(output_id, true, false)?)?;
        let samples = super::super::check::tone(super::super::check::TONE_MS, super::super::SAMPLE_RATE);
        let mut failure = std::ptr::null_mut();
        // SAFETY: the blocking bridge copies these samples into its own output buffer.
        let played = unsafe {
            copilot_audio_tone(
                device.as_ptr(),
                samples.as_ptr(),
                samples.len(),
                super::super::SAMPLE_RATE,
                &mut failure,
            )
        };
        let failure = unsafe { take_string(failure) };
        if played {
            Ok(())
        } else {
            Err(CaptureError::Device(
                failure.unwrap_or_else(|| "Could not play the test tone on this output.".into()),
            ))
        }
    }
}
#[cfg(target_os = "macos")]
pub use native::*;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::sync_channel;

    #[test]
    fn keeps_microphone_and_system_audio_separate_and_downmixes_stereo() {
        let (tx, rx) = sync_channel(4);
        let mut mic = Frames::new(tx.clone(), true);
        let mut system = Frames::new(tx, false);
        mic.push(&[0.25, -0.25], 16_000, 1).unwrap();
        system.push(&[0.2, 0.6, -0.2, -0.6], 16_000, 2).unwrap();
        assert!(matches!(rx.recv().unwrap(), Packet::Me(samples) if samples == [0.25, -0.25]));
        assert!(matches!(rx.recv().unwrap(), Packet::Them(samples) if samples == [0.4, -0.4]));
    }

    #[test]
    fn capture_handles_format_changes_and_rejects_corrupt_pcm() {
        let (tx, rx) = sync_channel(4);
        let mut capture = Frames::new(tx, false);
        capture.push(&vec![0.2; 4_800], 48_000, 1).unwrap();
        assert!(
            matches!(rx.recv().unwrap(), Packet::Them(samples) if samples.len() > 1_500 && samples.len() <= 1_600)
        );
        capture.push(&[0.1, 0.2], 16_000, 1).unwrap();
        assert!(matches!(rx.recv().unwrap(), Packet::Them(samples) if samples == [0.1, 0.2]));
        assert!(capture.push(&[1.0], 0, 1).is_err());
        assert!(capture.push(&[1.0], 16_000, 0).is_err());
        assert!(capture.push(&[1.0], 16_000, 2).is_err());
        assert!(capture.push(&[f32::NAN], 16_000, 1).is_err());
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn a_full_consumer_queue_drops_audio_without_blocking() {
        let (tx, rx) = sync_channel(1);
        let mut capture = Frames::new(tx, false);
        capture.push(&[0.1], 16_000, 1).unwrap();
        capture.push(&[0.2], 16_000, 1).unwrap();
        assert!(matches!(rx.recv().unwrap(), Packet::Them(samples) if samples == [0.1]));
        assert!(rx.try_recv().is_err());
    }
}
