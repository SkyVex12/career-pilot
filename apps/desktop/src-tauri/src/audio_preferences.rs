use copilot_client::audio::aec::{EchoCanceller, NoEchoCancellation, WebRtcAec};
use copilot_client::engine::Engine;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::{AppState, Res, SETTINGS_EVENT, Settings};

#[derive(Deserialize)]
#[serde(tag = "key", content = "value", rename_all = "snake_case")]
pub(crate) enum AudioPreference {
    MicDevice(Option<String>),
    OutputDevice(Option<String>),
    EchoCancellation(bool),
}

pub(crate) fn echo_canceller(enabled: bool) -> Box<dyn EchoCanceller> {
    if enabled { Box::new(WebRtcAec::new()) } else { Box::new(NoEchoCancellation) }
}

impl AudioPreference {
    fn apply(&self, settings: &mut Settings) {
        match self {
            Self::MicDevice(id) => settings.mic_device.clone_from(id),
            Self::OutputDevice(id) => settings.output_device.clone_from(id),
            Self::EchoCancellation(on) => settings.echo_cancellation = *on,
        }
    }

    fn switch(&self, engine: &Engine, current: &Settings, audio: &crate::live_audio::LiveAudio) -> Res<()> {
        if !engine.captures_audio() {
            return Err("This session has audio capture turned off.".into());
        }
        if let Self::EchoCancellation(on) = self {
            return engine.reconfigure_audio(None, Some(echo_canceller(*on))).map_err(|e| e.to_string());
        }
        let mut selected = current.clone();
        self.apply(&mut selected);
        audio.switch(engine, &selected, Some(matches!(self, Self::OutputDevice(_))), None)
    }
}

#[tauri::command]
pub(crate) async fn set_audio_preference(app: AppHandle, preference: AudioPreference) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let saved = {
            let _audio = state.audio_preferences.lock().unwrap();
            if state.seat.lock().unwrap().is_some() {
                return Err("These audio settings apply to sessions you host.".into());
            }
            let engine = state.engine.lock().unwrap().clone();
            if let Some(engine) = engine {
                let current = state.settings.lock().unwrap().clone();
                preference.switch(&engine, &current, &*crate::live_audio::current(&state)?)?;
                let _ = app.emit(crate::live_audio::CHANGED, ());
            }
            // Commit just this preference after native capture accepts it. A failed switch
            // leaves both the running devices and the saved selection in place.
            let mut settings = state.settings.lock().unwrap();
            preference.apply(&mut settings);
            settings.save(&state.settings_path)
        };
        let _ = app.emit(SETTINGS_EVENT, ());
        saved.map_err(|e| format!("Audio settings changed for this app run, but could not be saved: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn restoring_the_default_changes_only_the_selected_device() {
        let mut settings = Settings {
            mic_device: Some("desk mic".into()),
            output_device: Some("headset".into()),
            echo_cancellation: true,
            ..Settings::default()
        };
        let reset: AudioPreference =
            serde_json::from_value(json!({"key": "mic_device", "value": null})).unwrap();
        reset.apply(&mut settings);
        assert_eq!(settings.mic_device, None);
        assert_eq!(settings.output_device.as_deref(), Some("headset"));
        assert!(settings.echo_cancellation);
    }
}
