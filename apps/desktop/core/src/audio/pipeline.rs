//! Per-tick processing and the audio thread.
//!
//! [`Pipeline::process_tick`] takes one 10 ms tick of each stream: the system output goes to
//! the echo canceller as its reference and to the "them" VAD; the mic is cleaned by the echo
//! canceller and goes to the "me" VAD. The VAD events become wire frames carrying the speech
//! of both channels (silence is never sent). [`AudioThread`] drives it on the wall clock from an [`AudioSource`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use copilot_protocol::Channel;
use copilot_protocol::audio::{CHANNEL_ME, CHANNEL_THEM};

use super::aec::EchoCanceller;
use super::clock::{Fifo, PRIME_MS, Ticker};
use super::framer::SpeechFramer;
use super::source::{AudioSource, CaptureError, Packet};
use super::vad::{ChannelVad, VadEvent};
use super::{FrameDuration, OutFrame, TICK_SAMPLES, samples_to_ms, to_i16};

/// What a tick produced, for the network client and the UI.
#[derive(Debug, Default)]
pub struct TickOutput {
    pub frames: Vec<OutFrame>,
    pub vad: Vec<VadChange>,
    /// When the audio thread processed the tick; None outside it.
    pub at: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VadChange {
    pub channel: Channel,
    pub speaking: bool,
    /// Stream position (ms) where speech started or ended.
    pub edge_ms: u32,
    /// Stream position (ms) at which the VAD decided; the gap after `edge_ms` is the hangover.
    pub decided_ms: u32,
}

pub struct Pipeline {
    aec: Box<dyn EchoCanceller>,
    them_vad: Option<ChannelVad>,
    me_vad: ChannelVad,
    them_framer: SpeechFramer,
    me_framer: SpeechFramer,
    tick: u64,
    me_clean: Vec<f32>,
    pub(crate) recording: Option<Arc<super::recording::RecordingAudio>>,
}

impl Pipeline {
    pub fn new(aec: Box<dyn EchoCanceller>, them_vad: ChannelVad, me_vad: ChannelVad) -> Self {
        Self::with_frame_duration(aec, them_vad, me_vad, FrameDuration::default())
    }

    pub fn with_frame_duration(
        aec: Box<dyn EchoCanceller>,
        them_vad: ChannelVad,
        me_vad: ChannelVad,
        duration: FrameDuration,
    ) -> Self {
        Self {
            aec,
            them_vad: Some(them_vad),
            me_vad,
            them_framer: SpeechFramer::with_frame_duration(CHANNEL_THEM, duration),
            me_framer: SpeechFramer::with_frame_duration(CHANNEL_ME, duration),
            tick: 0,
            me_clean: vec![0.0; TICK_SAMPLES],
            recording: None,
        }
    }

    pub fn capture_ms(&self) -> u32 {
        samples_to_ms(self.tick * TICK_SAMPLES as u64)
    }

    pub fn process_tick(&mut self, them: &[f32], me: &[f32]) -> TickOutput {
        let mut out = TickOutput::default();
        self.me_clean.copy_from_slice(me);
        let them_events = if let Some(vad) = &mut self.them_vad {
            self.aec.process(them, &mut self.me_clean);
            let events = vad.push(them);
            out.frames.extend(self.them_framer.push(&to_i16(them), &events));
            events
        } else {
            Vec::new()
        };
        if let Some(recording) = &self.recording {
            recording.push(them, &self.me_clean);
        }

        let me_events = self.me_vad.push(&self.me_clean);
        out.frames.extend(self.me_framer.push(&to_i16(&self.me_clean), &me_events));
        for (channel, events) in [(Channel::Them, &them_events), (Channel::Me, &me_events)] {
            out.vad.extend(events.iter().map(|e| match *e {
                VadEvent::Start { edge, decided } => VadChange {
                    channel,
                    speaking: true,
                    edge_ms: samples_to_ms(edge),
                    decided_ms: samples_to_ms(decided),
                },
                VadEvent::End { edge, decided } => VadChange {
                    channel,
                    speaking: false,
                    edge_ms: samples_to_ms(edge),
                    decided_ms: samples_to_ms(decided),
                },
            }));
        }
        self.tick += 1;
        out
    }
}

/// Live levels for the settings and debug screens.
#[derive(Debug, Clone, Copy, Default, serde::Serialize)]
pub struct Levels {
    pub them_rms: f32,
    pub me_rms: f32,
    pub them_speech: f32,
    pub me_speech: f32,
    pub them_underruns: u64,
    pub me_underruns: u64,
}

/// Runs a [`Pipeline`] on its own thread at real time, fed by an [`AudioSource`].
pub struct AudioThread {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    source: Option<RunningSource>,
    session_output: Option<RunningSource>,
    microphone_only: bool,
    changes: SyncSender<AudioChange>,
    pub levels: Arc<Mutex<Levels>>,
}

const PACKET_QUEUE: usize = 256;

pub(crate) struct RunningSource {
    source: Box<dyn AudioSource>,
    // Device removal can drop every native callback. The ticker must keep time and accept a
    // new route while the old endpoint is unplugged.
    _keepalive: SyncSender<Packet>,
}

impl RunningSource {
    pub(crate) fn prepare_replacement(
        mut source: Box<dyn AudioSource>,
        microphone_only: bool,
    ) -> Result<(Self, Receiver<Packet>), CaptureError> {
        if microphone_only {
            // A replacement must respect the session's original capture scope.
            source.use_microphone_only()?;
        }
        Self::start(source)
    }

    pub(crate) fn start(source: Box<dyn AudioSource>) -> Result<(Self, Receiver<Packet>), CaptureError> {
        let (tx, rx) = sync_channel(PACKET_QUEUE);
        let mut source = Self { source, _keepalive: tx.clone() };
        source.source.start(tx)?;
        Ok((source, rx))
    }
}

impl Drop for RunningSource {
    fn drop(&mut self) {
        self.source.stop();
    }
}

struct AudioChange {
    packets: Option<Receiver<Packet>>,
    aec: Option<Box<dyn EchoCanceller>>,
    applied: SyncSender<()>,
}

impl AudioThread {
    /// `on_tick` runs on the audio thread for every tick with output.
    pub fn start(
        mut source: Box<dyn AudioSource>,
        mut pipeline: Pipeline,
        mut on_tick: impl FnMut(TickOutput) + Send + 'static,
    ) -> Result<Self, CaptureError> {
        let microphone_only = source.microphone_only();
        let output = if microphone_only {
            // A missing output is never input to VAD, echo cancellation or the gateway.
            pipeline.them_vad = None;
            None
        } else {
            source.take_session_output()
        };
        // Resolve the explicit display choice before opening the microphone.
        let (session_output, output_packets) = output.map(RunningSource::start).transpose()?.unzip();
        let (source, devices) = RunningSource::start(source)?;
        if let Some(output_rx) = &output_packets {
            // Discard audio buffered while waiting for the second device to become ready.
            for _ in devices.try_iter().take(PACKET_QUEUE) {}
            for _ in output_rx.try_iter().take(PACKET_QUEUE) {}
        }
        let device_output = !microphone_only && output_packets.is_none();
        let rx = CapturePackets { devices, output: output_packets, device_output };
        let (changes, incoming_changes) = sync_channel(1);
        let stop = Arc::new(AtomicBool::new(false));
        let levels = Arc::new(Mutex::new(Levels::default()));
        let started_at = Instant::now();
        let handle = {
            let stop = stop.clone();
            let levels = levels.clone();
            std::thread::Builder::new()
                .name("copilot-audio".into())
                .spawn(move || {
                    run(rx, incoming_changes, &mut pipeline, &mut on_tick, &stop, &levels, started_at);
                })
                .map_err(|e| CaptureError::Other(e.to_string()))?
        };
        Ok(Self {
            stop,
            handle: Some(handle),
            source: Some(source),
            session_output,
            microphone_only,
            changes,
            levels,
        })
    }

    pub(crate) fn requires_microphone_only_replacement(&self) -> bool {
        self.microphone_only || self.session_output.is_some()
    }

    pub(crate) fn microphone_only(&self) -> bool {
        self.microphone_only
    }

    /// Switch queues at a tick boundary. The caller releases the old source after unlocking
    /// the engine, so even a slow driver shutdown doesn't hold up other session operations.
    pub(crate) fn reconfigure(
        &mut self,
        replacement: Option<(RunningSource, Receiver<Packet>)>,
        aec: Option<Box<dyn EchoCanceller>>,
    ) -> Result<Option<RunningSource>, CaptureError> {
        let (replacement, packets) = replacement.unzip();
        let stopped = || CaptureError::Other("Audio capture has stopped.".into());
        let (applied, ack) = sync_channel(1);
        self.changes.send(AudioChange { packets, aec, applied }).map_err(|_| stopped())?;
        ack.recv().map_err(|_| stopped())?;
        Ok(replacement.and_then(|source| self.source.replace(source)))
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        self.source.take();
        self.session_output.take();
    }
}

impl Drop for AudioThread {
    fn drop(&mut self) {
        self.stop();
    }
}

fn rms(x: &[f32]) -> f32 {
    (x.iter().map(|v| v * v).sum::<f32>() / x.len().max(1) as f32).sqrt()
}

struct CapturePackets {
    devices: Receiver<Packet>,
    output: Option<Receiver<Packet>>,
    device_output: bool,
}
impl CapturePackets {
    fn read(&self, wait: Duration, them: &mut Fifo, me: &mut Fifo) -> bool {
        let first = match self.devices.recv_timeout(wait) {
            Ok(packet) => Some(packet),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return false,
        };
        for packet in first.into_iter().chain(self.devices.try_iter()) {
            match packet {
                Packet::Them(samples) if self.device_output => them.push(&samples),
                Packet::Them(_) => {}
                Packet::Me(samples) => me.push(&samples),
            }
        }
        if let Some(output) = &self.output {
            for packet in output.try_iter() {
                if let Packet::Them(samples) = packet {
                    them.push(&samples);
                }
            }
        }
        true
    }
}

fn run(
    mut rx: CapturePackets,
    changes: Receiver<AudioChange>,
    pipeline: &mut Pipeline,
    on_tick: &mut impl FnMut(TickOutput),
    stop: &AtomicBool,
    levels: &Mutex<Levels>,
    started_at: Instant,
) {
    let mut them = Fifo::default();
    let mut me = Fifo::default();
    let mut ticker = Ticker::new();
    let mut them_tick = vec![0.0f32; TICK_SAMPLES];
    let mut me_tick = vec![0.0f32; TICK_SAMPLES];
    let delay = Duration::from_millis(PRIME_MS as u64);
    let mut level_acc = (0.0f32, 0.0f32, 0u32);
    while !stop.load(Ordering::SeqCst) {
        if let Ok(change) = changes.try_recv() {
            if let Some(packets) = change.packets {
                // Samples queued during startup overlap the old route in wall-clock time.
                // Discard them along with the old FIFO; keep the session's ticker and framers.
                for _ in packets.try_iter().take(PACKET_QUEUE) {}
                rx.devices = packets;
                if rx.output.is_none() {
                    them.clear();
                }
                me.clear();
                level_acc = (0.0, 0.0, 0);
            }
            if let Some(aec) = change.aec {
                pipeline.aec = aec;
            }
            let _ = change.applied.send(());
        }
        let elapsed = started_at.elapsed().saturating_sub(delay).as_millis() as u64;
        let wait =
            Duration::from_millis(ticker.next_due_ms().saturating_sub(elapsed)).max(Duration::from_millis(1));
        if !rx.read(wait, &mut them, &mut me) {
            break;
        }
        let elapsed = started_at.elapsed().saturating_sub(delay).as_millis() as u64;
        for _ in ticker.due(elapsed) {
            them.take_tick(&mut them_tick);
            me.take_tick(&mut me_tick);
            let mut out = pipeline.process_tick(&them_tick, &me_tick);
            out.at = Some(Instant::now());
            level_acc.0 = level_acc.0.max(rms(&them_tick));
            level_acc.1 = level_acc.1.max(rms(&me_tick));
            level_acc.2 += 1;
            if level_acc.2 >= 5 {
                if let Ok(mut l) = levels.lock() {
                    l.them_rms = level_acc.0;
                    l.me_rms = level_acc.1;
                    l.them_speech = pipeline.them_vad.as_ref().map_or(0.0, |vad| vad.last_probability);
                    l.me_speech = pipeline.me_vad.last_probability;
                    l.them_underruns = them.underruns;
                    l.me_underruns = me.underruns;
                }
                level_acc = (0.0, 0.0, 0);
            }
            if !out.frames.is_empty() || !out.vad.is_empty() {
                on_tick(out);
            }
        }
    }
}

#[cfg(test)]
#[path = "pipeline_switch_tests.rs"]
mod switch_tests;
