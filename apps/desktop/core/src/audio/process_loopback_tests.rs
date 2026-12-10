use super::*;
use crate::audio::capture::{find, open};
use cpal::traits::{DeviceTrait, StreamTrait};
use std::sync::Mutex;
use std::time::Instant;

// Independent processes play the interviewer and CoRuby on the exact same endpoint
// while the production capture is running.
// Run explicitly on controlled endpoints. Only marker amplitudes are retained.
const INTERVIEWER: f32 = 730.;
const CORUBY: f32 = 1230.;
const OTHER: f32 = 1870.;
const DIVERTED: f32 = 2670.;
const DEVICE: &str = "CORUBY_TEST_OUTPUT";
const ROLE: &str = "CORUBY_LOOPBACK_TEST_CHILD";

fn play(device: &cpal::Device, frequency: f32) -> cpal::Stream {
    let mut config = device.default_output_config().unwrap().config();
    config.sample_rate = 48_000;
    let mut phase = 0.0_f32;
    let channels = config.channels as usize;
    let stream = device
        .build_output_stream::<f32, _, _>(
            config,
            move |samples, _| {
                for frame in samples.chunks_mut(channels) {
                    frame.fill(0.025 * phase.sin());
                    phase = (phase + frequency * std::f32::consts::TAU / 48_000.) % std::f32::consts::TAU;
                }
            },
            |e| panic!("test output failed: {e}"),
            None,
        )
        .unwrap();
    stream.play().unwrap();
    stream
}

#[derive(Default)]
struct TonePeaks {
    pending: Vec<f32>,
    interviewer: f32,
    coruby: f32,
    other: f32,
    diverted: f32,
    packets: usize,
    windows: usize,
}

impl TonePeaks {
    fn push(&mut self, packet: Packet) {
        let Packet::Them(samples) = packet else { panic!("unexpected microphone packet") };
        self.packets += 1;
        self.pending.extend(samples);
        let length = SAMPLE_RATE as usize / 10;
        while self.pending.len() >= length {
            let amplitude = |frequency: f32| {
                let step = std::f32::consts::TAU * frequency / SAMPLE_RATE as f32;
                let mut i = 0.;
                let mut q = 0.;
                for (index, sample) in self.pending[..length].iter().enumerate() {
                    let (s, c) = (index as f32 * step).sin_cos();
                    i += sample * s;
                    q += sample * c;
                }
                f32::hypot(i, q) * 2. / length as f32
            };
            self.interviewer = self.interviewer.max(amplitude(INTERVIEWER));
            self.coruby = self.coruby.max(amplitude(CORUBY));
            self.other = self.other.max(amplitude(OTHER));
            self.diverted = self.diverted.max(amplitude(DIVERTED));
            self.windows += 1;
            self.pending.drain(..length);
        }
    }
}

#[test]
#[ignore = "plays two brief tones; CORUBY_TEST_OUTPUT must be the only enabled Windows render endpoint"]
fn selected_output_overlapping_two_processes() {
    use std::process::{Command, Stdio};
    const TEST: &str = "selected_output_overlapping_two_processes";
    let id = std::env::var(DEVICE).expect("set CORUBY_TEST_OUTPUT to a specific output");
    let device = find(Some(&id), true, true).unwrap();
    if std::env::var(ROLE).as_deref() == Ok("interviewer") {
        let _interviewer = play(&device, INTERVIEWER);
        let mut end = String::new();
        std::io::stdin().read_line(&mut end).unwrap();
        return;
    }
    if std::env::var_os(ROLE).is_none() {
        let exe = std::env::current_exe().unwrap();
        let mut interviewer = Command::new(&exe)
            .args([TEST, "--ignored", "--nocapture"])
            .env(ROLE, "interviewer")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let child =
            Command::new(&exe).args([TEST, "--ignored", "--nocapture"]).env(ROLE, "CoRuby").status().unwrap();
        drop(interviewer.stdin.take());
        assert!(interviewer.wait().unwrap().success());
        assert!(child.success(), "CoRuby process failed the overlap check");
        return;
    }
    let _coruby = play(&device, CORUBY);
    let (filtered_tx, filtered_rx) = sync_channel(64);
    let (reference_tx, reference_rx) = sync_channel(64);
    let isolation = Isolation::default();
    let _process = ProcessCapture::start(id.clone(), false, filtered_tx, isolation.clone()).unwrap();
    assert_eq!(isolation.status().unwrap(), id);
    let _reference = open(&device, true, reference_tx, Arc::new(Mutex::new(None))).unwrap();
    let mut filtered = TonePeaks::default();
    let mut reference = TonePeaks::default();
    let until = Instant::now() + Duration::from_secs(2);
    while Instant::now() < until {
        for packet in filtered_rx.try_iter() {
            filtered.push(packet);
        }
        for packet in reference_rx.try_iter() {
            reference.push(packet);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    println!(
        "Selected endpoint interviewer {:.5}, CoRuby {:.5}; process capture interviewer {:.5}, CoRuby {:.5}",
        reference.interviewer, reference.coruby, filtered.interviewer, filtered.coruby
    );
    assert!(reference.windows >= 8 && filtered.windows >= 8);
    assert!(
        reference.interviewer > 0.0001 && reference.coruby > 0.0001,
        "both tones must reach the endpoint"
    );
    assert!(filtered.interviewer > reference.interviewer * 0.1, "lost interviewer");
    assert!(filtered.coruby < filtered.interviewer * 0.04, "CoRuby audible in process capture");
}

const MULTI_TEST: &str = "concurrent_outputs_automatically_isolate_selected_endpoint";
const MULTI_ROLE: &str = "CORUBY_TEST_TONE_ROLE";
const START_MEETING: &str = "start selected interviewer";
const END_MEETING: &str = "stop selected interviewer";
const OPEN_SECOND_ROUTE: &str = "open second interviewer output";

fn collect(
    filtered: &std::sync::mpsc::Receiver<Packet>,
    selected: &std::sync::mpsc::Receiver<Packet>,
    other: &std::sync::mpsc::Receiver<Packet>,
    isolation: &Isolation,
    duration: Duration,
) -> [TonePeaks; 3] {
    let mut peaks: [TonePeaks; 3] = Default::default();
    let start = Instant::now();
    let mut revision = None;
    while start.elapsed() < duration {
        let current = isolation.revision();
        if revision != Some(current) {
            eprintln!(
                "After {} ms: isolation revision {current}, {:?}, needs fallback {}",
                start.elapsed().as_millis(),
                isolation.status(),
                isolation.needs_fallback()
            );
            revision = Some(current);
        }
        for (receiver, result) in [filtered, selected, other].into_iter().zip(&mut peaks) {
            for packet in receiver.try_iter() {
                result.push(packet);
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    eprintln!(
        "{} ms: filtered {} packets ({} windows), selected {} packets, other {} packets",
        start.elapsed().as_millis(),
        peaks[0].packets,
        peaks[0].windows,
        peaks[1].packets,
        peaks[2].packets
    );
    peaks
}

fn measure_multiple_outputs(id: String, other_id: String) {
    use std::io::Write;
    let selected = find(Some(&id), true, true).unwrap();
    let other = find(Some(&other_id), true, true).unwrap();
    let (tx, filtered_rx) = sync_channel(256);
    let (selected_tx, selected_rx) = sync_channel(256);
    let (other_tx, other_rx) = sync_channel(256);
    let isolation = Isolation::default();
    let _capture = ProcessCapture::start(id.clone(), false, tx, isolation.clone()).unwrap();
    assert_eq!(isolation.status().unwrap(), id, "isolation should start before an interviewer speaks");
    let _selected_reference = open(&selected, true, selected_tx, Arc::new(Mutex::new(None))).unwrap();
    let _other_reference = open(&other, true, other_tx, Arc::new(Mutex::new(None))).unwrap();
    let _local = play(&selected, CORUBY);
    let measure = |duration| collect(&filtered_rx, &selected_rx, &other_rx, &isolation, duration);

    for round in 1..=2 {
        let [quiet, selected, other] = measure(Duration::from_secs(1));
        assert!(selected.coruby > 0.0001, "CoRuby never reached the selected endpoint");
        assert!(other.other > 0.0001, "unrelated process never reached the other endpoint");
        assert!(selected.other < selected.coruby * 0.04, "test playback routes are mixed");
        assert!(quiet.interviewer < 0.0001, "interviewer continued after leaving");
        assert!(
            quiet.coruby < selected.coruby * 0.04 && quiet.other < other.other * 0.04,
            "idle capture admitted local or unrelated audio"
        );

        println!("{START_MEETING}");
        std::io::stdout().flush().unwrap();
        let [filtered, selected, other] = measure(Duration::from_secs(3));
        println!(
            "Round {round}: endpoint interviewer {:.5}, CoRuby {:.5}; other endpoint {:.5}; captured interviewer {:.5}, CoRuby {:.5}, other {:.5}",
            selected.interviewer,
            selected.coruby,
            other.other,
            filtered.interviewer,
            filtered.coruby,
            filtered.other
        );
        assert!(
            selected.windows >= 8 && filtered.windows >= 8,
            "selected windows {}, filtered windows {}, route {:?}, needs fallback {}",
            selected.windows,
            filtered.windows,
            isolation.status(),
            isolation.needs_fallback()
        );
        assert!(selected.interviewer > 0.0001 && selected.coruby > 0.0001 && other.other > 0.0001);
        assert!(filtered.interviewer > selected.interviewer * 0.1, "lost the interviewer");
        assert!(filtered.coruby < filtered.interviewer * 0.04, "CoRuby reached transcription");
        assert!(
            filtered.other < filtered.interviewer * 0.04,
            "another playback device reached transcription"
        );
        assert_eq!(isolation.status().unwrap(), id);

        if round == 2 {
            // The selected interviewer is already being captured. If that same process
            // begins rendering a second stream elsewhere, its packets lose their scope.
            println!("{OPEN_SECOND_ROUTE}");
            std::io::stdout().flush().unwrap();
            let [filtered, selected, other] = measure(Duration::from_secs(2));
            println!("Interviewer's second output {:.5}, captured {:.5}", other.diverted, filtered.diverted);
            assert!(selected.interviewer > 0.0001 && other.diverted > 0.0001);
            assert!(filtered.diverted < other.diverted * 0.04, "other output leaked during the route change");
        }
        println!("{END_MEETING}");
        std::io::stdout().flush().unwrap();
        // Drain the packet in flight at process exit before measuring the idle interval.
        measure(Duration::from_millis(650));
    }
}

#[test]
#[ignore = "plays markers on CORUBY_TEST_OUTPUT and CORUBY_TEST_OTHER_OUTPUT; choose two distinct controlled Windows outputs"]
fn concurrent_outputs_automatically_isolate_selected_endpoint() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    let selected = std::env::var(DEVICE).expect("set CORUBY_TEST_OUTPUT");
    let other = std::env::var("CORUBY_TEST_OTHER_OUTPUT").expect("set CORUBY_TEST_OTHER_OUTPUT");
    assert_ne!(selected, other);
    eprintln!(
        "Test role {} PID {}",
        std::env::var(MULTI_ROLE).as_deref().unwrap_or("coordinator"),
        std::process::id()
    );
    match std::env::var(MULTI_ROLE).as_deref() {
        Ok("CoRuby") => return measure_multiple_outputs(selected, other),
        Ok(role @ ("interviewer" | "other")) => {
            let (output, frequency) =
                if role == "interviewer" { (&selected, INTERVIEWER) } else { (&other, OTHER) };
            let device = find(Some(output), true, true).unwrap();
            let _tone = play(&device, frequency);
            let mut second = None;
            for command in std::io::stdin().lock().lines() {
                assert_eq!(role, "interviewer");
                assert_eq!(command.unwrap(), OPEN_SECOND_ROUTE);
                assert!(second.is_none());
                second = Some(play(&find(Some(&other), true, true).unwrap(), DIVERTED));
            }
            return;
        }
        Ok(value) => panic!("unknown test role {value}"),
        Err(_) => (),
    }

    // CoRuby, the unrelated renderer, and both successive interviewer processes are siblings.
    // A coordinator outside the capture tree controls their lifetimes through pipes.
    let child = |role: &str| {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args([MULTI_TEST, "--ignored", "--nocapture"]).env(MULTI_ROLE, role);
        command
    };
    let mut unrelated = child("other").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    let mut capture = child("CoRuby").stdout(Stdio::piped()).spawn().unwrap();
    let mut meeting: Option<std::process::Child> = None;
    for line in BufReader::new(capture.stdout.take().unwrap()).lines() {
        let line = line.unwrap();
        match line.as_str() {
            START_MEETING => {
                assert!(meeting.is_none());
                meeting =
                    Some(child("interviewer").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap());
            }
            OPEN_SECOND_ROUTE => {
                writeln!(meeting.as_mut().unwrap().stdin.as_mut().unwrap(), "{OPEN_SECOND_ROUTE}").unwrap();
            }
            END_MEETING => {
                let mut active = meeting.take().unwrap();
                drop(active.stdin.take());
                assert!(active.wait().unwrap().success());
            }
            _ => println!("{line}"),
        }
    }
    if let Some(mut active) = meeting {
        drop(active.stdin.take());
        assert!(active.wait().unwrap().success());
    }
    drop(unrelated.stdin.take());
    assert!(unrelated.wait().unwrap().success());
    assert!(capture.wait().unwrap().success(), "automatic endpoint capture failed");
}
