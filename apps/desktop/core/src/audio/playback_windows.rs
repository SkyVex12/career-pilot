use super::{ReadingControl, Voice};
use crate::audio::resample::Resampler;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Media::SpeechSynthesis::{SpeechSynthesizer, VoiceGender};
use windows::Storage::Streams::DataReader;
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::core::{HSTRING, Result as WinResult};

struct Apartment {
    initialized_here: bool,
}
impl Apartment {
    fn enter() -> WinResult<Self> {
        // CPAL can already have initialized a pooled voice-list worker as an STA.
        match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
            Ok(()) => Ok(Self { initialized_here: true }),
            Err(e) if e.code() == windows::Win32::Foundation::RPC_E_CHANGED_MODE => {
                Ok(Self { initialized_here: false })
            }
            Err(e) => Err(e),
        }
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.initialized_here {
            unsafe { RoUninitialize() };
        }
    }
}

pub fn voices() -> Result<Vec<Voice>, String> {
    fn installed() -> WinResult<Vec<Voice>> {
        let _apartment = Apartment::enter()?;
        SpeechSynthesizer::AllVoices()?
            .into_iter()
            .map(|v| {
                Ok(Voice {
                    id: v.Id()?.to_string(),
                    name: v.DisplayName()?.to_string(),
                    language: v.Language()?.to_string(),
                    gender: match v.Gender() {
                        Ok(VoiceGender::Male) => Some("male".into()),
                        Ok(VoiceGender::Female) => Some("female".into()),
                        _ => None,
                    },
                    source: Some("device".into()),
                })
            })
            .collect()
    }
    installed().map_err(|e| e.to_string())
}

// The synthesizer writes a WAV stream in memory. It never opens a speaker session.
fn synthesize(text: &str, voice: &str, control: &ReadingControl) -> WinResult<Vec<u8>> {
    let _apartment = Apartment::enter()?;
    let synth = SpeechSynthesizer::new()?;
    if !voice.is_empty() {
        let selected = SpeechSynthesizer::AllVoices()?
            .into_iter()
            .find(|v| v.Id().is_ok_and(|id| id.to_string() == voice))
            .ok_or_else(|| {
                windows::core::Error::new(
                    windows::Win32::Foundation::E_INVALIDARG,
                    "The selected voice is unavailable.",
                )
            })?;
        synth.SetVoice(&selected)?;
    }
    let synthesis = synth.SynthesizeTextToStreamAsync(&HSTRING::from(text))?;
    while synthesis.Status()? == windows_future::AsyncStatus::Started {
        if control.cancelled() {
            let _ = synthesis.Cancel();
            return Ok(Vec::new());
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    let wave = synthesis.GetResults()?;
    let size = u32::try_from(wave.Size()?).ok().filter(|s| *s <= 96 * 1024 * 1024).ok_or_else(|| {
        windows::core::Error::new(
            windows::Win32::Foundation::E_INVALIDARG,
            "This answer is too long to read.",
        )
    })?;
    let reader = DataReader::CreateDataReader(&wave.GetInputStreamAt(0)?)?;
    let loaded = reader.LoadAsync(size)?.join()?;
    let mut bytes = vec![0; loaded as usize];
    reader.ReadBytes(&mut bytes)?;
    Ok(bytes)
}

struct RenderQueue {
    samples: VecDeque<f32>,
    reading: Option<ReadingControl>,
    error: Option<String>,
    audible_until: Instant,
}

impl RenderQueue {
    fn render<T: cpal::SizedSample + cpal::FromSample<f32>>(
        &mut self,
        buffer: &mut [T],
        channels: usize,
    ) -> usize {
        if self.reading.as_ref().is_some_and(|r| r.paused() || r.cancelled()) {
            // Keep every queued frame and the synthesis cursor across Stop/Continue.
            buffer.fill(T::from_sample(0.0));
            return 0;
        }
        let frames = self.samples.len().min(buffer.len() / channels);
        for frame in buffer.chunks_mut(channels) {
            frame.fill(T::from_sample(self.samples.pop_front().unwrap_or(0.0)));
        }
        frames
    }
}

/// Both streams are bound to a WASAPI endpoint ID. They never follow a new default device.
pub struct HelperOutput {
    _stream: cpal::Stream,
    queue: Arc<Mutex<RenderQueue>>,
    converter: Resampler,
    rate: u32,
}

impl HelperOutput {
    pub fn open(output: &str) -> Result<Self, String> {
        Self::at_rate(output, 24_000, None)
    }

    fn at_rate(output: &str, input_rate: u32, reading: Option<ReadingControl>) -> Result<Self, String> {
        let device = cpal::default_host()
            .device_by_id(&output.parse().map_err(|e: cpal::Error| e.to_string())?)
            .ok_or("The selected playback device disconnected.")?;
        let supported = device.default_output_config().map_err(|e| e.to_string())?;
        let config = supported.config();
        let queue = Arc::new(Mutex::new(RenderQueue {
            samples: VecDeque::new(),
            reading,
            error: None,
            audible_until: Instant::now(),
        }));
        fn stream<T: cpal::SizedSample + cpal::FromSample<f32>>(
            device: &cpal::Device,
            config: cpal::StreamConfig,
            queue: Arc<Mutex<RenderQueue>>,
        ) -> Result<cpal::Stream, cpal::Error> {
            let errors = queue.clone();
            let channels = usize::from(config.channels);
            let rate = config.sample_rate;
            device.build_output_stream(
                config,
                move |buffer: &mut [T], info| {
                    let mut queue = queue.lock().unwrap();
                    let frames = queue.render(buffer, channels);
                    if frames > 0 {
                        let time = info.timestamp();
                        let delay = time.playback.duration_since(time.callback);
                        queue.audible_until =
                            Instant::now() + delay + Duration::from_secs_f64(frames as f64 / f64::from(rate));
                    }
                },
                move |e| errors.lock().unwrap().error = Some(e.to_string()),
                None,
            )
        }
        let player = match supported.sample_format() {
            cpal::SampleFormat::F32 => stream::<f32>(&device, config, queue.clone()),
            cpal::SampleFormat::I16 => stream::<i16>(&device, config, queue.clone()),
            cpal::SampleFormat::I32 => stream::<i32>(&device, config, queue.clone()),
            other => return Err(format!("Unsupported playback format {other:?}.")),
        }
        .map_err(|e| e.to_string())?;
        player.play().map_err(|e| e.to_string())?;
        Ok(Self {
            _stream: player,
            queue,
            rate: config.sample_rate,
            converter: Resampler::new(input_rate, 1, config.sample_rate),
        })
    }

    pub fn push(&mut self, pcm: &[i16]) -> Result<(), String> {
        self.enqueue(&crate::audio::to_f32(pcm))
    }

    fn enqueue(&mut self, pcm: &[f32]) -> Result<(), String> {
        let mut converted = Vec::new();
        self.converter.process(pcm, &mut converted);
        let mut q = self.queue.lock().unwrap();
        if let Some(error) = &q.error {
            return Err(error.clone());
        }
        // Drop stale helper sound after a stalled callback. Never accumulate a delayed call.
        if q.reading.is_none() && q.samples.len() > self.rate as usize / 4 {
            q.samples.clear();
        }
        q.samples.extend(converted);
        Ok(())
    }
}

pub fn speak(output: &str, text: &str, voice: &str, control: &ReadingControl) -> Result<(), String> {
    let bytes = synthesize(text, voice, control).map_err(|e| e.to_string())?;
    if control.cancelled() {
        return Ok(());
    }
    let wav = hound::WavReader::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let spec = wav.spec();
    let mut pcm = wav.into_samples::<i16>().collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let channels = usize::from(spec.channels);
    if channels > 1 {
        let frames = pcm.len() / channels;
        for frame in 0..frames {
            let start = frame * channels;
            let sum: i64 = pcm[start..start + channels].iter().map(|&sample| i64::from(sample)).sum();
            pcm[frame] = (sum / channels as i64) as i16;
        }
        pcm.truncate(frames);
    }
    play_pcm(output, &pcm, spec.sample_rate, control)
}

// Waveform-similarity overlap-add changes speech tempo without shifting the voice's
// pitch. Each 20 ms hop follows the requested rate, aligning its crossfade with the
// preceding waveform. The analysis stays on the worker, outside the WASAPI callback.
struct SpeechTempo<'a> {
    pcm: &'a [i16],
    hop: usize,
    position: f64,
    preceding: Option<usize>,
}

impl<'a> SpeechTempo<'a> {
    fn new(pcm: &'a [i16], sample_rate: u32) -> Self {
        Self { pcm, hop: (sample_rate / 50) as usize, position: 0.0, preceding: None }
    }

    fn align(&self, predicted: usize, previous_tail: usize) -> usize {
        if predicted == previous_tail || self.pcm.len() < self.hop * 2 {
            return predicted;
        }
        let Some(previous) = self.pcm.get(previous_tail..previous_tail + self.hop) else {
            return predicted;
        };
        let last = self.pcm.len() - self.hop;
        let search = self.hop / 2;
        let start = predicted.saturating_sub(search);
        let end = (predicted + search).min(last);
        let mut best = predicted;
        let mut best_score = f64::NEG_INFINITY;
        // Bound the similarity search by time, including for high-rate provider audio.
        let lag_step = (self.hop / 192).max(1);
        let sample_step = (self.hop / 48).max(1);
        for candidate in (start..=end).step_by(lag_step) {
            let mut correlation = 0.0;
            let mut energy = 1.0;
            for offset in (0..self.hop).step_by(sample_step) {
                let sample = f64::from(self.pcm[candidate + offset]);
                correlation += sample * f64::from(previous[offset]);
                energy += sample * sample;
            }
            let score = correlation / energy.sqrt();
            if score > best_score
                || (score == best_score && candidate.abs_diff(predicted) < best.abs_diff(predicted))
            {
                best = candidate;
                best_score = score;
            }
        }
        best
    }

    fn next(&mut self, rate: f32, output: &mut Vec<f32>) -> bool {
        output.clear();
        let remaining = self.pcm.len() as f64 - self.position;
        if remaining <= 0.0 {
            return false;
        }
        let rate = f64::from(rate);
        let frames = self.hop.min((remaining / rate).ceil() as usize);
        let predicted = self.position.round() as usize;
        let tail = self.preceding.map(|start| start + self.hop);
        let start = tail.map_or(predicted, |previous| self.align(predicted, previous));
        for offset in 0..frames {
            let sample = |i: usize| f32::from(self.pcm.get(i + offset).copied().unwrap_or(0)) / 32768.0;
            let mut value = sample(start);
            if let Some(previous) = tail
                && previous != start
            {
                let fade = offset as f32 / self.hop as f32;
                value = sample(previous) * (1.0 - fade) + value * fade;
            }
            output.push(value);
        }
        self.preceding = Some(start);
        self.position += frames as f64 * rate;
        true
    }
}

pub fn play_pcm(output: &str, pcm: &[i16], sample_rate: u32, control: &ReadingControl) -> Result<(), String> {
    if !(8_000..=192_000).contains(&sample_rate) {
        return Err("The voice supplied an unsupported sample rate.".into());
    }
    if control.cancelled() || pcm.is_empty() {
        return Ok(());
    }
    let mut out = HelperOutput::at_rate(output, sample_rate, Some(control.clone()))?;
    let mut tempo = SpeechTempo::new(pcm, sample_rate);
    let mut chunk = Vec::with_capacity(tempo.hop);
    let mut eof = false;
    while !control.cancelled() {
        let q = out.queue.lock().unwrap();
        if let Some(error) = &q.error {
            return Err(error.clone());
        }
        if eof && q.samples.is_empty() && q.audible_until <= Instant::now() {
            break;
        }
        let refill = !eof && !control.paused() && q.samples.len() < out.rate as usize / 50;
        drop(q);
        if refill {
            if tempo.next(control.rate(), &mut chunk) {
                out.enqueue(&chunk)?;
            } else {
                eof = true;
            }
        } else {
            std::thread::sleep(Duration::from_millis(4));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopped_renderer_holds_the_exact_next_frame_until_continue() {
        let control = ReadingControl::new(1.0);
        let mut render = RenderQueue {
            samples: VecDeque::from([0.1, 0.2, 0.3]),
            reading: Some(control.clone()),
            error: None,
            audible_until: Instant::now(),
        };
        let mut frame = [0.0_f32; 2];
        assert_eq!(render.render(&mut frame, 2), 1);
        assert_eq!(frame, [0.1; 2]);
        control.set_paused(true);
        assert_eq!(render.render(&mut frame, 2), 0);
        assert_eq!(frame, [0.0; 2]);
        control.set_rate(1.5);
        control.set_paused(false);
        assert_eq!(render.render(&mut frame, 2), 1);
        assert_eq!(frame, [0.2; 2]);
        control.cancel();
        assert_eq!(render.render(&mut frame, 2), 0);
        assert_eq!(frame, [0.0; 2]);
    }

    #[test]
    fn speed_change_keeps_position_and_voice_pitch() {
        let sample_rate = 16_000;
        let pcm: Vec<_> = (0..sample_rate)
            .map(|i| {
                let phase = std::f64::consts::TAU * 183.0 * i as f64 / sample_rate as f64;
                (8_000.0 * phase.sin()) as i16
            })
            .collect();
        let mut tempo = SpeechTempo::new(&pcm, sample_rate);
        let mut chunk = Vec::new();
        for i in 0..10 {
            assert!(tempo.next(1.0, &mut chunk));
            assert_eq!(chunk, crate::audio::to_f32(&pcm[i * tempo.hop..(i + 1) * tempo.hop]));
        }
        let mut fast = Vec::new();
        while tempo.next(2.0, &mut chunk) {
            fast.extend_from_slice(&chunk);
        }
        assert_eq!(fast.len(), 6400); // 0.8 s of remaining speech at double speed.
        let crossings = fast.windows(2).filter(|w| w[0] <= 0.0 && w[1] > 0.0).count();
        assert!((crossings as f64 / 0.4 - 183.0).abs() < 6.0);
    }
}
