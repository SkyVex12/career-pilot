use crate::{AppState, Res, audio_preferences::echo_canceller, settings::Settings};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use copilot_client::audio::{capture::DeviceSource, isolation::Isolation, playback};
use copilot_client::engine::Engine;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, Manager, State,
    ipc::{InvokeBody, Request},
};
use uuid::Uuid;

pub const CHANGED: &str = "copilot://live-audio-changed";

#[derive(Clone, Serialize, PartialEq)]
pub(crate) struct Status {
    isolated: bool,
    reason: Option<String>,
    output_id: Option<String>,
    captures_audio: bool,
}

struct Reading {
    id: String,
    control: Arc<playback::ReadingControl>,
    revision: u32,
    thread: Option<JoinHandle<()>>,
    cancel_download: Option<tokio::sync::oneshot::Sender<()>>,
}

#[derive(Clone, Copy)]
struct Adjustment {
    revision: u32,
    paused: bool,
    rate: f32,
}

impl Adjustment {
    fn apply(self, control: &playback::ReadingControl) {
        control.set_rate(self.rate);
        control.set_paused(self.paused);
    }
}

pub(crate) struct LiveAudio(Mutex<Call>);

struct Call {
    session: Option<Uuid>,
    ended: bool,
    captures_system_audio: bool,
    isolation: Isolation,
    reading: Option<Reading>,
    // A Stop can overtake a pending speak command on the IPC executor.
    cancelled: VecDeque<String>,
    // A slider change or pause may reach the executor before its speak request.
    pending: VecDeque<(String, Adjustment)>,
    reading_hotkeys: bool,
    hotkey_revision: u64,
    helper: Option<(Uuid, playback::HelperOutput)>,
}

impl Call {
    fn check(&self, session: Uuid) -> Res<()> {
        if !self.ended && self.session == Some(session) { Ok(()) } else { Err("This call has ended.".into()) }
    }

    fn route(&self, session: Uuid, expected: &str) -> Res<String> {
        self.check(session)?;
        let id = self.isolation.status()?;
        if id != expected {
            return Err("The call's playback output changed.".into());
        }
        Ok(id)
    }

    fn status(&self) -> Status {
        let route = self.isolation.status();
        Status {
            isolated: route.is_ok() && !self.ended,
            reason: route.as_ref().err().cloned(),
            // Keep consent bound to the selected earbuds while Windows retries
            // isolation. Every playback command still checks the actual route.
            output_id: route.ok().or_else(|| self.isolation.retry_output()),
            captures_audio: self.captures_system_audio,
        }
    }

    fn stop_reading(&mut self) {
        if let Some(reading) = self.reading.take() {
            reading.control.cancel();
            if let Some(cancel) = reading.cancel_download {
                let _ = cancel.send(());
            }
            // Close the endpoint before an unfiltered capture source opens.
            if let Some(thread) = reading.thread {
                let _ = thread.join();
            }
        }
    }

    fn quiesce(&mut self) {
        self.helper.take();
        self.stop_reading();
    }

    fn adjust(&mut self, id: String, change: Adjustment) {
        if self.cancelled.contains(&id) {
            return;
        }
        if let Some(reading) = self.reading.as_mut().filter(|reading| reading.id == id) {
            if change.revision > reading.revision {
                change.apply(&reading.control);
                reading.revision = change.revision;
            }
        } else if let Some((_, pending)) = self.pending.iter_mut().find(|(pending_id, _)| *pending_id == id) {
            if change.revision > pending.revision {
                *pending = change;
            }
        } else {
            if self.pending.len() == 128 {
                self.pending.pop_front();
            }
            self.pending.push_back((id, change));
        }
    }
}

impl LiveAudio {
    pub fn new(captures_system_audio: bool, isolation: Isolation) -> Self {
        Self(Mutex::new(Call {
            session: None,
            ended: false,
            captures_system_audio,
            isolation,
            reading: None,
            cancelled: VecDeque::new(),
            pending: VecDeque::new(),
            reading_hotkeys: false,
            hotkey_revision: 0,
            helper: None,
        }))
    }

    pub fn bind(&self, session: Uuid) {
        let mut call = self.0.lock().unwrap();
        if call.session.is_some_and(|previous| previous != session) {
            call.quiesce();
            call.cancelled.clear();
            call.pending.clear();
            call.reading_hotkeys = false;
            call.hotkey_revision = 0;
        }
        call.session = Some(session);
    }

    pub fn end(&self) {
        let mut call = self.0.lock().unwrap();
        call.ended = true;
        call.quiesce();
    }

    pub fn uses_reading_hotkeys(&self) -> bool {
        let call = self.0.lock().unwrap();
        !call.ended && call.reading_hotkeys && call.isolation.status().is_ok()
    }

    pub fn end_session(&self, session: Uuid) {
        let mut call = self.0.lock().unwrap();
        if call.session == Some(session) {
            call.ended = true;
            call.quiesce();
        }
    }

    /// Device edits and engine installation share audio_preferences. A failed switch
    /// keeps the old capture and capability. A successful one installs both together.
    pub fn switch(
        &self,
        engine: &Engine,
        settings: &Settings,
        changed_output: Option<bool>,
        _expected_output: Option<&str>,
    ) -> Res<()> {
        let mut call = self.0.lock().unwrap();
        if call.ended || !engine.captures_audio() {
            return Err("Meeting audio capture is off.".into());
        }
        #[cfg(windows)]
        let waiting_output = (changed_output == Some(false)).then(|| call.isolation.retry_output()).flatten();
        let isolation = if changed_output == Some(false) || _expected_output.is_some() {
            call.isolation.for_same_output()
        } else {
            Isolation::default()
        };
        // In a mic-only session ScreenCaptureKit is never opened. Keep helper playback on its
        // ordinary selected device, and validate a change before saving the preference.
        #[cfg(target_os = "macos")]
        if !call.captures_system_audio && changed_output == Some(true) {
            let id = settings.output_device.as_deref();
            return copilot_client::audio::capture::output_devices()
                .iter()
                .any(|device| id.map_or(device.is_default, |id| device.id == id))
                .then_some(())
                .ok_or_else(|| "The selected playback output is unavailable.".into());
        }
        let source = DeviceSource::live(
            settings.mic_device.clone(),
            settings.output_device.clone(),
            changed_output,
            isolation.clone(),
        );
        #[cfg(windows)]
        let source = if let Some(output) = waiting_output {
            // Changing microphones while the default is on interim speakers is not
            // an output selection. Resume only on the earbuds approved for this call.
            isolation.unavailable_with_retry(
                call.isolation.status().err().unwrap_or_else(|| "Waiting for the original output.".into()),
                Some(output),
            );
            DeviceSource::ordinary_live(
                settings.mic_device.clone(),
                settings.output_device.clone(),
                changed_output,
            )
        } else {
            source.require_output(_expected_output)
        };
        let previous_helper = call
            .helper
            .as_ref()
            .and_then(|(token, _)| call.isolation.status().ok().map(|route| (*token, route)));
        call.quiesce();
        let switched = engine
            .reconfigure_audio(Some(Box::new(source)), Some(echo_canceller(settings.echo_cancellation)))
            .map_err(|e| e.to_string());
        if switched.is_ok() {
            // Wake a monitor still waiting on the previous capture source.
            call.isolation.unavailable("Audio capture changed.");
            call.isolation = isolation;
        }
        // A microphone edit (or a failed device switch) can leave the same protected
        // speaker in place. Reopen that endpoint for the already connected helper room.
        if let Some((token, route)) = previous_helper
            && call.isolation.status().as_ref() == Ok(&route)
            && let Ok(output) = playback::HelperOutput::open(&route)
        {
            call.helper = Some((token, output));
        }
        switched
    }

    pub fn monitor(self: Arc<Self>, app: AppHandle, engine: std::sync::Weak<Engine>) {
        tauri::async_runtime::spawn_blocking(move || {
            let mut last = None;
            let mut retry = Instant::now();
            #[cfg(windows)]
            let mut next_probe = Instant::now();
            loop {
                let (route, revision, status, fallback) = {
                    let mut call = self.0.lock().unwrap();
                    if call.ended {
                        break;
                    }
                    let route = call.isolation.clone();
                    let revision = route.revision();
                    let status = call.status();
                    if !status.isolated {
                        call.quiesce();
                        call.reading_hotkeys = false;
                    }
                    let fallback = route.needs_fallback();
                    (route, revision, status, fallback)
                };
                if last.as_ref() != Some(&status) {
                    let _ = app.emit(CHANGED, ());
                    if !status.isolated {
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            let _ = crate::sync_reading_hotkeys(&handle);
                        });
                    }
                    last = Some(status);
                }
                if fallback && retry <= Instant::now() {
                    let Some(engine) = engine.upgrade() else { break };
                    let state = app.state::<AppState>();
                    let _audio = state.audio_preferences.lock().unwrap();
                    let settings = state.settings.lock().unwrap().clone();
                    let mut call = self.0.lock().unwrap();
                    if !call.ended && call.isolation.needs_fallback() {
                        call.quiesce();
                        let reason = call
                            .isolation
                            .status()
                            .err()
                            .unwrap_or_else(|| "The isolated capture stopped.".into());
                        // On Windows an absent explicit endpoint must never fall through
                        // to audio from a different device, including during recovery.
                        #[cfg(windows)]
                        let source =
                            DeviceSource::ordinary_live(settings.mic_device, settings.output_device, None);
                        #[cfg(not(windows))]
                        let source = DeviceSource::new(settings.mic_device, settings.output_device);
                        match engine.reconfigure_audio(Some(Box::new(source)), None) {
                            Ok(()) => {
                                let retry_output = call.isolation.retry_output();
                                call.isolation = call.isolation.for_same_output();
                                call.isolation.unavailable_with_retry(
                                    format!("{reason} Using ordinary meeting transcription."),
                                    retry_output,
                                );
                            }
                            Err(e) => tracing::warn!("Could not restore meeting audio: {e}"),
                        }
                    }
                    retry = Instant::now() + Duration::from_secs(2);
                }
                #[cfg(windows)]
                if !fallback
                    && next_probe <= Instant::now()
                    && let Some(output) = route.retry_output()
                {
                    next_probe = Instant::now() + Duration::from_secs(2);
                    let Some(engine) = engine.upgrade() else { break };
                    let state = app.state::<AppState>();
                    let _audio = state.audio_preferences.lock().unwrap();
                    let settings = state.settings.lock().unwrap().clone();
                    // A temporary cross-device session can end without a user action.
                    // Keep the working endpoint recording until the metadata check passes.
                    let same_output =
                        self.0.lock().unwrap().isolation.retry_output().as_ref() == Some(&output);
                    if same_output
                        && copilot_client::audio::capture::can_restore_playback(
                            settings.output_device.as_deref(),
                            &output,
                            &route,
                        )
                        && let Err(e) = self.switch(&engine, &settings, None, Some(&output))
                    {
                        tracing::warn!("Could not restore isolated meeting audio: {e}");
                    }
                }
                // Device callbacks wake us as soon as this route changes. The timeout
                // also notices replacement handles, ended calls and scheduled retries.
                route.wait_for_change(revision, Duration::from_millis(100));
            }
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = crate::sync_reading_hotkeys(&handle);
            });
        });
    }
}

pub(crate) fn current(state: &AppState) -> Res<Arc<LiveAudio>> {
    state.live_audio.lock().unwrap().clone().ok_or_else(|| "Start a call first.".into())
}

#[tauri::command]
pub(crate) async fn live_audio_status(state: State<'_, AppState>, session_id: Uuid) -> Res<Status> {
    let audio = current(&state)?;
    let call = audio.0.lock().unwrap();
    call.check(session_id)?;
    Ok(call.status())
}

#[tauri::command]
pub(crate) async fn set_reading_hotkeys(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: Uuid,
    enabled: bool,
    revision: u64,
) -> Res<()> {
    let audio = current(&state)?;
    {
        let mut call = audio.0.lock().unwrap();
        call.check(session_id)?;
        if revision <= call.hotkey_revision {
            return Ok(());
        }
        if enabled {
            call.isolation.status()?;
        }
        call.hotkey_revision = revision;
        call.reading_hotkeys = enabled;
    }
    let handle = app.clone();
    let (done, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = done.send(crate::sync_reading_hotkeys(&handle));
    })
    .map_err(|e| e.to_string())?;
    result.await.map_err(|_| "Shortcut registration stopped.".to_string())?
}

#[tauri::command]
pub(crate) async fn control_live_answer(
    state: State<'_, AppState>,
    session_id: Uuid,
    request_id: String,
    revision: u32,
    paused: bool,
    rate: f32,
) -> Res<()> {
    if !(0.5..=2.0).contains(&rate) || revision == 0 {
        return Err("Invalid narration control.".into());
    }
    let audio = current(&state)?;
    let mut call = audio.0.lock().unwrap();
    call.check(session_id)?;
    call.isolation.status()?;
    call.adjust(request_id, Adjustment { revision, paused, rate });
    Ok(())
}

#[tauri::command]
pub(crate) async fn live_narration_voices() -> Res<Vec<playback::Voice>> {
    tauri::async_runtime::spawn_blocking(playback::voices).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn speak_live_answer(
    app: AppHandle,
    session_id: Uuid,
    text: String,
    voice_id: Option<String>,
    rate: f32,
    request_id: String,
    output_id: String,
) -> Res<()> {
    if text.trim().is_empty() || text.len() > 128_000 || !(0.5..=2.0).contains(&rate) {
        return Err("The answer or speaking speed is outside the supported range.".into());
    }
    let state = app.state::<AppState>();
    let audio = current(&state)?;
    let voice = voice_id.unwrap_or_default();
    let (cancel_download, cancelled) = tokio::sync::oneshot::channel();
    {
        let mut call = audio.0.lock().unwrap();
        call.route(session_id, &output_id)?;
        if call.cancelled.contains(&request_id) {
            return Ok(());
        }
        call.stop_reading();
        let control = Arc::new(playback::ReadingControl::new(rate));
        let mut revision = 0;
        if let Some(index) = call.pending.iter().position(|(id, _)| *id == request_id)
            && let Some((_, change)) = call.pending.remove(index)
        {
            change.apply(&control);
            revision = change.revision;
        }
        call.reading = Some(Reading {
            id: request_id.clone(),
            control,
            revision,
            thread: None,
            cancel_download: Some(cancel_download),
        });
    }
    let pcm = if voice.starts_with("azure:") || voice.starts_with("deepgram:") {
        let download = async {
            let client = state.api(&app, true).await?;
            let data = client
                .post(
                    &format!("/narration/sessions/{session_id}/speech"),
                    &serde_json::json!({"voice_id": voice, "text": text}),
                )
                .await
                .map_err(|e| e.to_string())?;
            decode_cloud_pcm(&data)
        };
        tokio::select! {
            _ = cancelled => return Ok(()),
            result = download => Some(result?),
        }
    } else {
        None
    };
    let (done, result) = tokio::sync::oneshot::channel();
    {
        let mut call = audio.0.lock().unwrap();
        let output = call.route(session_id, &output_id)?;
        let Some(reading) = call.reading.as_mut().filter(|reading| reading.id == request_id) else {
            return Ok(());
        };
        reading.cancel_download.take();
        let worker = reading.control.clone();
        reading.thread = Some(
            std::thread::Builder::new()
                .name("coruby-narration".into())
                .spawn(move || {
                    let played = match pcm {
                        Some(samples) => playback::play_pcm(&output, &samples, 24_000, &worker),
                        None => playback::speak(&output, &text, &voice, &worker),
                    };
                    let _ = done.send(played);
                })
                .map_err(|e| e.to_string())?,
        );
    }
    result.await.map_err(|_| "The device voice stopped unexpectedly.".to_string())?
}

fn decode_cloud_pcm(body: &serde_json::Value) -> Res<Vec<i16>> {
    // Azure returns up to ten minutes of mono 24 kHz, 16-bit PCM.
    let data = body
        .get("pcm")
        .and_then(|v| v.as_str())
        .filter(|v| v.len() <= 38_400_000)
        .ok_or("Invalid cloud narration audio.")?;
    let bytes = STANDARD.decode(data).map_err(|_| "Invalid cloud narration encoding.")?;
    let (samples, remainder) = bytes.as_chunks::<2>();
    if samples.is_empty() || !remainder.is_empty() {
        return Err("Cloud narration returned incomplete audio.".into());
    }
    Ok(samples.iter().copied().map(i16::from_le_bytes).collect())
}

#[tauri::command]
pub(crate) async fn stop_live_answer(
    state: State<'_, AppState>,
    session_id: Uuid,
    request_id: String,
) -> Res<()> {
    let audio = current(&state)?;
    let mut call = audio.0.lock().unwrap();
    call.check(session_id)?;
    if call.reading.as_ref().is_some_and(|r| r.id == request_id) {
        call.stop_reading();
    }
    if call.cancelled.len() == 128 {
        call.cancelled.pop_front();
    }
    call.pending.retain(|(id, _)| id != &request_id);
    call.cancelled.push_back(request_id);
    Ok(())
}

#[tauri::command]
pub(crate) async fn open_helper_audio(
    state: State<'_, AppState>,
    session_id: Uuid,
    output_id: String,
) -> Res<Uuid> {
    let audio = current(&state)?;
    let mut call = audio.0.lock().unwrap();
    let output = call.route(session_id, &output_id)?;
    let id = Uuid::now_v7();
    call.helper = Some((id, playback::HelperOutput::open(&output)?));
    Ok(id)
}

#[tauri::command]
pub(crate) async fn helper_audio_chunk(state: State<'_, AppState>, request: Request<'_>) -> Res<()> {
    let token = request
        .headers()
        .get("x-helper-stream")
        .and_then(|s| s.to_str().ok())
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("Missing helper stream ID.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected PCM audio.".into());
    };
    let (samples, remainder) = bytes.as_chunks::<2>();
    if bytes.len() > 9_600 || !remainder.is_empty() {
        return Err("Invalid helper audio chunk.".into());
    }
    let audio = current(&state)?;
    let mut call = audio.0.lock().unwrap();
    call.isolation.status()?;
    let (_, player) =
        call.helper.as_mut().filter(|(id, _)| *id == token).ok_or("Helper playback has stopped.")?;
    let pcm = samples.iter().copied().map(i16::from_le_bytes).collect::<Vec<_>>();
    player.push(&pcm)
}

#[tauri::command]
pub(crate) async fn close_helper_audio(state: State<'_, AppState>, stream_id: Uuid) -> Res<()> {
    let audio = current(&state)?;
    let mut call = audio.0.lock().unwrap();
    if call.helper.as_ref().is_some_and(|(id, _)| *id == stream_id) {
        call.helper.take();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_active_session_and_exact_isolated_endpoint_can_play() {
        let isolation = Isolation::default();
        let audio = LiveAudio::new(true, isolation.clone());
        let session = Uuid::now_v7();
        audio.bind(session);
        assert!(audio.0.lock().unwrap().route(session, "buds").is_err());
        isolation.ready("buds".into());
        assert!(audio.0.lock().unwrap().route(session, "buds").is_ok());
        assert!(audio.0.lock().unwrap().route(session, "speakers").is_err());
        audio.end_session(Uuid::now_v7());
        assert!(audio.0.lock().unwrap().route(session, "buds").is_ok());
        isolation.unavailable("Earbuds disconnected");
        assert!(audio.0.lock().unwrap().route(session, "buds").is_err());
        isolation.ready("other".into());
        let replacement = Uuid::now_v7();
        audio.bind(replacement);
        assert!(audio.0.lock().unwrap().route(session, "other").is_err());
        assert!(audio.0.lock().unwrap().route(replacement, "other").is_ok());
        audio.end();
        assert!(audio.0.lock().unwrap().route(replacement, "other").is_err());
    }

    #[test]
    fn a_late_endpoint_notification_cannot_reenable_failed_capture() {
        let isolation = Isolation::default();
        let audio = LiveAudio::new(true, isolation.clone());
        isolation.ready("headset".into());
        isolation.unavailable("Headset disconnected");
        let status = audio.0.lock().unwrap().status();
        assert!(!status.isolated);
        isolation.capture_failed("Capture stopped");
        isolation.ready("late route notification".into());
        assert!(isolation.needs_fallback());
        assert!(isolation.status().is_err());
    }

    #[test]
    fn a_retry_identifies_the_waiting_headset_without_allowing_playback() {
        let isolation = Isolation::default();
        let audio = LiveAudio::new(true, isolation.clone());
        let session = Uuid::now_v7();
        audio.bind(session);
        isolation.unavailable_with_retry("Waiting for isolation.", Some("earbuds".into()));
        let call = audio.0.lock().unwrap();
        let status = call.status();
        assert_eq!(status.output_id.as_deref(), Some("earbuds"));
        assert!(!status.isolated);
        assert!(call.route(session, "earbuds").is_err());
    }

    #[test]
    fn shutdown_waits_for_the_renderer_before_capture_can_be_replaced() {
        let audio = LiveAudio::new(true, Isolation::default());
        let control = Arc::new(playback::ReadingControl::new(1.0));
        let worker = control.clone();
        let (released, observed) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            while !worker.cancelled() {
                std::thread::yield_now();
            }
            released.send(()).unwrap();
        });
        audio.0.lock().unwrap().reading = Some(Reading {
            id: "answer".into(),
            control,
            revision: 0,
            thread: Some(thread),
            cancel_download: None,
        });
        audio.end();
        observed.try_recv().expect("renderer closed before returning");
    }

    #[test]
    fn control_messages_keep_the_latest_pause_and_rate_for_each_reader() {
        let audio = LiveAudio::new(true, Isolation::default());
        let mut call = audio.0.lock().unwrap();
        let latest = Adjustment { revision: 2, paused: true, rate: 1.5 };
        let stale = Adjustment { revision: 1, paused: false, rate: 0.7 };
        call.adjust("answer".into(), latest);
        call.adjust("answer".into(), stale);
        let (_, pending) = call.pending.pop_front().unwrap();
        let control = Arc::new(playback::ReadingControl::new(1.0));
        pending.apply(&control);
        call.reading = Some(Reading {
            id: "answer".into(),
            control: control.clone(),
            revision: pending.revision,
            thread: None,
            cancel_download: None,
        });
        call.adjust("answer".into(), stale);
        assert!(control.paused());
        assert_eq!(control.rate(), 1.5);
        call.adjust("answer".into(), Adjustment { revision: 3, paused: false, rate: 1.6 });
        assert!(!control.paused());
        assert_eq!(control.rate(), 1.6);
    }

    #[test]
    fn cloud_pcm_validates_and_decodes_little_endian_samples() {
        assert_eq!(decode_cloud_pcm(&serde_json::json!({"pcm": "AQD//w=="})).unwrap(), [1, -1]);
        assert!(decode_cloud_pcm(&serde_json::json!({"pcm":"AQ=="})).is_err());
    }
}
