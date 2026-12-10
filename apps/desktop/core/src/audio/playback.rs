//! Speech engines supply samples. Only the CoRuby process opens an output stream, pinned
//! to the device whose identity was established by the live capture source.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

#[derive(Clone)]
pub struct ReadingControl(Arc<ReadingState>);

struct ReadingState {
    cancelled: AtomicBool,
    paused: AtomicBool,
    rate: AtomicU32,
}

impl ReadingControl {
    pub fn new(rate: f32) -> Self {
        Self(Arc::new(ReadingState {
            cancelled: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            rate: AtomicU32::new(Self::valid_rate(rate).to_bits()),
        }))
    }

    fn valid_rate(rate: f32) -> f32 {
        if rate.is_finite() { rate.clamp(0.5, 2.0) } else { 1.0 }
    }

    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
    }

    pub fn set_paused(&self, paused: bool) {
        self.0.paused.store(paused, Ordering::Release);
    }

    pub fn set_rate(&self, rate: f32) {
        self.0.rate.store(Self::valid_rate(rate).to_bits(), Ordering::Release);
    }

    pub fn cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Acquire)
    }

    pub fn paused(&self) -> bool {
        self.0.paused.load(Ordering::Acquire)
    }

    pub fn rate(&self) -> f32 {
        f32::from_bits(self.0.rate.load(Ordering::Acquire))
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct Voice {
    pub id: String,
    pub name: String,
    pub language: String,
    #[serde(default)]
    pub gender: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

#[cfg(windows)]
#[path = "playback_windows.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "playback_macos.rs"]
mod platform;
#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::Voice;
    const UNAVAILABLE: &str = "Live audio playback requires Windows or macOS.";
    pub fn voices() -> Result<Vec<Voice>, String> {
        Err(UNAVAILABLE.into())
    }
    pub fn speak(_: &str, _: &str, _: &str, _: &super::ReadingControl) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }
    pub fn play_pcm(_: &str, _: &[i16], _: u32, _: &super::ReadingControl) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }
    pub struct HelperOutput;
    impl HelperOutput {
        pub fn open(_: &str) -> Result<Self, String> {
            Err(UNAVAILABLE.into())
        }
        pub fn push(&mut self, _: &[i16]) -> Result<(), String> {
            Err(UNAVAILABLE.into())
        }
    }
}
pub use platform::{HelperOutput, play_pcm, speak, voices};
