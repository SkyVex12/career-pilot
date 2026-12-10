//! Time-align the eligible process streams into a single interviewer input. Keep a
//! short buffer until Windows has confirmed their routing a second time.
use std::collections::{BTreeMap, VecDeque, btree_map::Entry};
use std::sync::mpsc::SyncSender;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::ERROR_RETRY;
use windows::Win32::Media::Audio::{
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
};
use windows_core::Result;

use super::{
    Stream,
    application::{ProcessRoutes, SelectedProcess},
};
use crate::audio::{TICK_SAMPLES, source::Packet};

struct Input {
    process: SelectedProcess,
    stream: Stream,
}

const TICK: Duration = Duration::from_millis(10);
const RECHECK: Duration = Duration::from_millis(50);

pub(super) struct MeetingMix {
    routes: ProcessRoutes,
    epoch: u64,
    safety_epoch: u64,
    sole: Option<Stream>,
    inputs: BTreeMap<u32, Input>,
    pending: VecDeque<(Instant, Vec<f32>)>,
    unverified_since: Option<Instant>,
    next_check: Instant,
    next_tick: Instant,
}

impl MeetingMix {
    pub(super) fn open(output: &str) -> Result<Self> {
        let routes = ProcessRoutes::new(output)?;
        let now = Instant::now();
        let mut mix = Self {
            epoch: routes.epoch(),
            safety_epoch: routes.safety_epoch(),
            sole: None,
            routes,
            inputs: BTreeMap::new(),
            pending: VecDeque::new(),
            unverified_since: None,
            next_check: now,
            next_tick: now + TICK,
        };
        mix.refresh()?;
        // An empty meeting is valid. Verify OS support before enabling playback when
        // the interviewer hasn't opened an audio stream. Never drain this probe.
        if mix.inputs.is_empty() && mix.sole.is_none() {
            drop(Stream::open(std::process::id(), PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE)?);
        }
        mix.next_tick = Instant::now() + TICK;
        Ok(mix)
    }

    fn clear(&mut self) {
        // Discard the Windows capture buffers as well as the samples already mixed.
        self.inputs.clear();
        self.sole = None;
        self.pending.clear();
        self.next_tick = Instant::now() + TICK;
    }

    fn refresh(&mut self) -> Result<()> {
        self.epoch = self.routes.epoch();
        let safety = self.routes.safety_epoch();
        if self.safety_epoch != safety {
            // A device continuously changing sessions can prevent every buffered frame
            // from passing the fence. Keep transcription usable on the physical endpoint.
            if self.unverified_since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(400)
            {
                return Err(windows_core::Error::new(
                    ERROR_RETRY.to_hresult(),
                    "Windows audio routing is changing.",
                ));
            }
            self.clear();
            self.safety_epoch = safety;
        }
        self.next_check = Instant::now() + RECHECK;
        if self.routes.sole_output()? {
            if self.sole.is_none() {
                self.clear();
                self.sole = Some(Stream::open(
                    std::process::id(),
                    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                )?);
            }
            return Ok(());
        }
        if self.sole.is_some() {
            self.clear();
        }
        let current = self.routes.snapshot()?;
        let previous = self.inputs.len();
        self.inputs.retain(|pid, input| current.get(pid).is_some_and(|p| p.same_instance(&input.process)));
        if self.inputs.len() != previous {
            self.pending.clear();
        }
        for (pid, process) in current {
            if let Entry::Vacant(slot) = self.inputs.entry(pid) {
                let stream = match Stream::open(pid, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE) {
                    Ok(stream) => stream,
                    Err(_) if process.validate().is_err() => {
                        // The renderer can exit while Windows activates its loopback.
                        self.next_check = Instant::now();
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                slot.insert(Input { process, stream });
            }
        }
        Ok(())
    }

    pub(super) fn poll(&mut self, tx: &SyncSender<Packet>) -> Result<()> {
        let now = Instant::now();
        if self.routes.epoch() != self.epoch || now >= self.next_check {
            self.refresh()?;
            // A notification during activation or between this validation and delivery
            // invalidates the previous generation of buffered packets.
            while self.pending.front().is_some_and(|(time, _)| now.duration_since(*time) >= RECHECK) {
                if self.routes.safety_epoch() != self.safety_epoch {
                    self.clear();
                    return Ok(());
                }
                let (_, samples) = self.pending.pop_front().unwrap();
                let _ = tx.try_send(Packet::Them(samples));
                self.unverified_since = None;
            }
        }
        for input in self.inputs.values_mut() {
            if let Err(error) = input.stream.read() {
                if input.process.validate().is_err() {
                    self.next_check = Instant::now();
                    return Ok(());
                }
                return Err(error);
            }
        }
        if let Some(stream) = &mut self.sole {
            stream.read()?;
        }
        let now = Instant::now();
        if now.saturating_duration_since(self.next_tick) > Duration::from_millis(250) {
            // Reset the clock after a scheduling stall. Reopening otherwise valid streams
            // can take longer than this window and cause repeated silence under load.
            self.pending.clear();
            if let Some(stream) = &mut self.sole {
                stream.fifo.clear();
            }
            for input in self.inputs.values_mut() {
                input.stream.fifo.clear();
            }
            self.next_tick = now + TICK;
            self.next_check = now;
            return Ok(());
        }
        while self.next_tick <= now {
            let mut mixed = vec![0.; TICK_SAMPLES];
            if let Some(stream) = &mut self.sole {
                stream.fifo.take_tick(&mut mixed);
            }
            let mut samples = [0.; TICK_SAMPLES];
            for input in self.inputs.values_mut() {
                if input.stream.fifo.take_tick(&mut samples) {
                    for (sum, value) in mixed.iter_mut().zip(samples) {
                        *sum += value;
                    }
                }
            }
            mixed.iter_mut().for_each(|sample| *sample = sample.clamp(-1., 1.));
            self.pending.push_back((now, mixed));
            self.next_tick += TICK;
        }
        Ok(())
    }
}
