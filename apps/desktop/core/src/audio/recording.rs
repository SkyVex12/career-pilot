//! Continuous audio for a local recording. Only a subscribed recorder retains samples.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use uuid::Uuid;

use super::SAMPLE_RATE;

const MAX_SAMPLES: usize = SAMPLE_RATE as usize * 3;

#[derive(Default)]
pub struct RecordingAudio {
    listening: AtomicBool,
    state: Mutex<Option<Subscription>>,
}

struct Subscription {
    id: Uuid,
    samples: Vec<i16>,
    overrun: bool,
}

impl RecordingAudio {
    pub fn start(&self, id: Uuid) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "Recording audio is unavailable.")?;
        if state.as_ref().is_some_and(|s| !s.overrun) {
            return Err("Another recording is already using the call audio.".into());
        }
        *state = Some(Subscription { id, samples: Vec::new(), overrun: false });
        self.listening.store(true, Ordering::Release);
        Ok(())
    }

    pub(crate) fn push(&self, system: &[f32], mic: &[f32]) {
        if !self.listening.load(Ordering::Acquire) {
            return;
        }
        let Ok(mut state) = self.state.lock() else { return };
        let Some(s) = state.as_mut() else { return };
        if s.samples.len() + system.len() > MAX_SAMPLES {
            s.overrun = true;
            s.samples.clear();
            self.listening.store(false, Ordering::Release);
            return;
        }
        s.samples.extend(
            system
                .iter()
                .zip(mic)
                .map(|(far, near)| (((far + near) * 0.5).clamp(-1.0, 1.0) * 32767.0).round() as i16),
        );
    }

    pub fn read(&self, id: Uuid) -> Result<Vec<u8>, String> {
        let samples = {
            let mut state = self.state.lock().map_err(|_| "Recording audio is unavailable.")?;
            let s = state.as_mut().filter(|s| s.id == id).ok_or("This recording is no longer active.")?;
            if s.overrun {
                return Err("Recording stopped because the local encoder fell behind the call audio.".into());
            }
            std::mem::take(&mut s.samples)
        };
        Ok(samples.into_iter().flat_map(i16::to_le_bytes).collect())
    }

    pub fn interrupt(&self) {
        if let Ok(mut state) = self.state.lock() {
            self.listening.store(false, Ordering::Release);
            *state = None;
        }
    }

    pub fn stop(&self, id: Uuid) {
        if let Ok(mut state) = self.state.lock()
            && state.as_ref().is_some_and(|s| s.id == id)
        {
            self.listening.store(false, Ordering::Release);
            *state = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_only_after_start_and_preserves_both_speakers_and_silence() {
        let tap = RecordingAudio::default();
        let id = Uuid::now_v7();
        tap.push(&[1.0], &[1.0]);
        tap.start(id).unwrap();
        tap.push(&[1.0, 0.0, 0.0], &[0.0, -1.0, 0.0]);
        let bytes = tap.read(id).unwrap();
        let pcm: Vec<_> = bytes.as_chunks::<2>().0.iter().copied().map(i16::from_le_bytes).collect();
        assert_eq!(pcm, [16384, -16384, 0]);
        tap.stop(id);
        assert!(tap.read(id).is_err());
    }

    #[test]
    fn stalled_recorder_can_be_replaced_without_affecting_a_new_subscription() {
        let tap = RecordingAudio::default();
        let first = Uuid::now_v7();
        let second = Uuid::now_v7();
        tap.start(first).unwrap();
        assert!(tap.start(second).is_err());
        let oversized = vec![0.0; MAX_SAMPLES + 1];
        tap.push(&oversized, &oversized);
        assert!(tap.read(first).is_err());
        tap.start(second).unwrap();
        tap.stop(first);
        assert!(tap.read(second).unwrap().is_empty());
    }
}
