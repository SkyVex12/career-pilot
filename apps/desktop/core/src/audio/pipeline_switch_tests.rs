use super::*;
use crate::audio::vad::{SpeechModel, VadParams};
use std::sync::mpsc::{Sender, channel};

const TIMEOUT: Duration = Duration::from_secs(5);

struct Device {
    started: Sender<SyncSender<Packet>>,
    ready: Option<Receiver<bool>>,
    stopped: Arc<AtomicBool>,
}

impl AudioSource for Device {
    fn start(&mut self, tx: SyncSender<Packet>) -> Result<(), CaptureError> {
        self.started.send(tx).unwrap();
        if let Some(ready) = &self.ready
            && !ready.recv_timeout(TIMEOUT).unwrap()
        {
            return Err(CaptureError::Device("headset unavailable".into()));
        }
        Ok(())
    }

    fn stop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
}

struct Probability(f32);
impl SpeechModel for Probability {
    fn probability(&mut self, _window: &[f32]) -> f32 {
        self.0
    }
}

type Tick = (u8, f32, f32);
struct Probe(u8, Sender<Tick>);
impl EchoCanceller for Probe {
    fn process(&mut self, render: &[f32], capture: &mut [f32]) {
        self.1.send((self.0, render[0], capture[0])).unwrap();
    }
}

fn feed(tx: &SyncSender<Packet>, value: f32) {
    tx.send(Packet::Them(vec![value; 8 * TICK_SAMPLES])).unwrap();
    tx.send(Packet::Me(vec![-value; 8 * TICK_SAMPLES])).unwrap();
}

fn wait_matching(ticks: &Receiver<Tick>, matches: impl Fn(Tick) -> bool) {
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let tick = ticks.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        if matches(tick) {
            return;
        }
    }
}

#[test]
fn failed_or_slow_device_open_keeps_audio_live_and_replacement_recovers_after_unplug() {
    let (started, initial) = channel();
    let old_stopped = Arc::new(AtomicBool::new(false));
    let old = Device { started, ready: None, stopped: old_stopped.clone() };
    let (record, ticks) = channel();
    let vad = || ChannelVad::new(Box::new(Probability(0.0)), VadParams::default());
    let pipeline = Pipeline::new(Box::new(Probe(1, record.clone())), vad(), vad());
    let mut audio = AudioThread::start(Box::new(old), pipeline, |_| {}).unwrap();
    let mut old_packets = Some(initial.recv_timeout(TIMEOUT).unwrap());

    for success in [false, true] {
        let (permit, ready) = channel();
        let (started, fresh) = channel();
        let candidate_stopped = Arc::new(AtomicBool::new(false));
        let candidate = Device { started, ready: Some(ready), stopped: candidate_stopped.clone() };
        let opening = std::thread::spawn(|| RunningSource::start(Box::new(candidate)));
        let new_packets = fresh.recv_timeout(TIMEOUT).unwrap();
        // Some drivers deliver samples before returning from open.
        feed(&new_packets, 0.75);
        feed(old_packets.as_ref().unwrap(), 0.25);
        wait_matching(&ticks, |tick| {
            assert_eq!(tick.0, 1);
            assert_ne!(tick.1, 0.75);
            tick == (1, 0.25, -0.25)
        });
        assert!(!old_stopped.load(Ordering::SeqCst));

        if success {
            // Unplug the original endpoint during setup, dropping all of its callbacks.
            drop(old_packets.take());
            wait_matching(&ticks, |tick| tick == (1, 0.0, 0.0));
        }
        permit.send(success).unwrap();
        let prepared = opening.join().unwrap();
        if success {
            let previous =
                audio.reconfigure(Some(prepared.unwrap()), Some(Box::new(Probe(2, record.clone())))).unwrap();
            drop(previous);
            assert!(old_stopped.load(Ordering::SeqCst));
            feed(&new_packets, 0.5);
            wait_matching(&ticks, |(aec, them, me)| {
                if aec == 2 {
                    assert!(them == 0.0 || them == 0.5);
                    assert!(me == 0.0 || me == -0.5);
                }
                (aec, them, me) == (2, 0.5, -0.5)
            });
            assert!(audio.reconfigure(None, Some(Box::new(Probe(3, record.clone())))).unwrap().is_none());
            assert!(!candidate_stopped.load(Ordering::SeqCst));
            feed(&new_packets, 0.5);
            wait_matching(&ticks, |tick| tick == (3, 0.5, -0.5));
            audio.stop();
            assert!(candidate_stopped.load(Ordering::SeqCst));
        } else {
            assert!(matches!(prepared, Err(CaptureError::Device(_))));
            assert!(candidate_stopped.load(Ordering::SeqCst));
            assert!(new_packets.try_send(Packet::Me(vec![])).is_err());
            feed(old_packets.as_ref().unwrap(), 0.125);
            wait_matching(&ticks, |tick| {
                assert_eq!(tick.0, 1);
                tick == (1, 0.125, -0.125)
            });
        }
    }
}

#[test]
fn microphone_frames_keep_a_contiguous_capture_clock_across_a_device_switch() {
    use crate::audio::aec::NoEchoCancellation;
    use crate::audio::source::SilentSource;
    use copilot_protocol::audio::FLAG_SPEECH_START;

    let vad = || ChannelVad::new(Box::new(Probability(1.0)), VadParams::default());
    let pipeline = Pipeline::new(Box::new(NoEchoCancellation), vad(), vad());
    let (tx, frames) = channel();
    let mut audio = AudioThread::start(Box::new(SilentSource), pipeline, move |out| {
        for frame in out.frames {
            if frame.channel == CHANNEL_ME {
                tx.send(frame).unwrap();
            }
        }
    })
    .unwrap();
    let first = frames.recv_timeout(TIMEOUT).unwrap();
    assert_eq!((first.capture_ms, first.flags), (0, FLAG_SPEECH_START));

    let (started, fresh) = channel();
    let device = Device { started, ready: None, stopped: Arc::new(AtomicBool::new(false)) };
    let replacement = RunningSource::start(Box::new(device)).unwrap();
    drop(audio.reconfigure(Some(replacement), None).unwrap());
    let packets = fresh.recv_timeout(TIMEOUT).unwrap();
    feed(&packets, 0.5);

    let deadline = Instant::now() + TIMEOUT;
    let mut next_ms = samples_to_ms(first.audio.len() as u64);
    loop {
        let frame = frames.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        assert_eq!(frame.capture_ms, next_ms);
        assert_eq!(frame.flags, 0);
        next_ms += samples_to_ms(frame.audio.len() as u64);
        if frame.audio.iter().any(|sample| *sample < 0) {
            break;
        }
    }
}

struct SeparateDevices {
    microphone: Device,
    system: Option<Device>,
}

impl AudioSource for SeparateDevices {
    fn take_session_output(&mut self) -> Option<Box<dyn AudioSource>> {
        self.system.take().map(|device| Box::new(device) as Box<dyn AudioSource>)
    }
    fn use_microphone_only(&mut self) -> Result<(), CaptureError> {
        self.system = None;
        Ok(())
    }
    fn start(&mut self, tx: SyncSender<Packet>) -> Result<(), CaptureError> {
        assert!(self.system.is_none(), "a combined replacement would reopen the system mix");
        self.microphone.start(tx)
    }
    fn stop(&mut self) {
        self.microphone.stop();
    }
}

#[test]
fn canceling_the_initial_display_selection_never_opens_the_microphone() {
    let (respond, selection) = channel();
    respond.send(false).unwrap();
    let (mic_started, mic_requests) = channel();
    let mic = Device { started: mic_started, ready: None, stopped: Arc::new(AtomicBool::new(false)) };
    let (system_started, system_requests) = channel();
    let system =
        Device { started: system_started, ready: Some(selection), stopped: Arc::new(AtomicBool::new(false)) };
    let combined = SeparateDevices { microphone: mic, system: Some(system) };
    let (record, _ticks) = channel();
    let vad = || ChannelVad::new(Box::new(Probability(0.0)), VadParams::default());
    let pipeline = Pipeline::new(Box::new(Probe(1, record)), vad(), vad());
    assert!(matches!(AudioThread::start(Box::new(combined), pipeline, |_| {}), Err(CaptureError::Device(_))));
    assert!(system_requests.try_recv().is_ok());
    assert!(mic_requests.try_recv().is_err());
}

#[test]
fn an_authorized_output_continues_across_successful_and_failed_microphone_changes() {
    let device = |ready| {
        let (started, packets) = channel();
        let stopped = Arc::new(AtomicBool::new(false));
        (Device { started, ready, stopped: stopped.clone() }, packets, stopped)
    };
    let (microphone, old_mic, old_stopped) = device(None);
    let (system, output, output_stopped) = device(None);
    let combined = SeparateDevices { microphone, system: Some(system) };
    let (tx, ticks) = channel();
    let vad = || ChannelVad::new(Box::new(Probability(0.0)), VadParams::default());
    let pipeline = Pipeline::new(Box::new(Probe(1, tx)), vad(), vad());
    let mut audio = AudioThread::start(Box::new(combined), pipeline, |_| {}).unwrap();
    assert!(!audio.microphone_only());
    assert!(audio.requires_microphone_only_replacement());
    let mic_packets = old_mic.recv_timeout(TIMEOUT).unwrap();
    let chosen = output.recv_timeout(TIMEOUT).unwrap();
    let (unsupported, unopened, _) = device(None);
    assert!(RunningSource::prepare_replacement(Box::new(unsupported), true).is_err());
    assert!(unopened.try_recv().is_err());

    // The selected stream and microphone retain independent clocks and FIFOs. Observe
    // each route before supplying the other: they need not play a marker on the same tick.
    let confirm_routes = |mic: &SyncSender<Packet>, marker: f32| {
        chosen.send(Packet::Them(vec![marker; 8 * TICK_SAMPLES])).unwrap();
        wait_matching(&ticks, |(_, system, _)| system == marker);
        mic.send(Packet::Me(vec![-marker; 8 * TICK_SAMPLES])).unwrap();
        wait_matching(&ticks, |(_, _, mic)| mic == -marker);
    };
    for (success, marker) in [(false, 0.125), (true, 0.25)] {
        let (proceed, ready) = channel();
        let (microphone, incoming, _) = device(Some(ready));
        let (other, unselected, _) = device(None);
        let candidate = SeparateDevices { microphone, system: Some(other) };
        let keep = audio.requires_microphone_only_replacement();
        let opening =
            std::thread::spawn(move || RunningSource::prepare_replacement(Box::new(candidate), keep));
        let new_mic = incoming.recv_timeout(TIMEOUT).unwrap();
        // The original routes still deliver samples while the new mic is opening.
        confirm_routes(&mic_packets, marker);
        proceed.send(success).unwrap();
        let prepared = opening.join().unwrap();
        assert!(unselected.try_recv().is_err());
        if success {
            drop(audio.reconfigure(Some(prepared.unwrap()), None).unwrap());
            assert!(old_stopped.load(Ordering::SeqCst));
            confirm_routes(&new_mic, 0.5);
        } else {
            assert!(matches!(prepared, Err(CaptureError::Device(_))));
            assert!(!old_stopped.load(Ordering::SeqCst));
        }
        assert!(!output_stopped.load(Ordering::SeqCst));
    }
    audio.stop();
    assert!(output_stopped.load(Ordering::SeqCst));
}
