use super::*;
use crate::audio::capture::{find, open};
use cpal::traits::{DeviceTrait, StreamTrait};
use std::sync::Mutex;
use std::time::Instant;

// The parent process plays the interviewer. The child is CoRuby, playing another tone
// on the exact same endpoint while its production process-loopback capture is running.
// Run explicitly on a controlled endpoint. Only two amplitudes are retained per stream.
const INTERVIEWER: f32 = 730.;
const CORUBY: f32 = 1230.;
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
    windows: usize,
}

impl TonePeaks {
    fn push(&mut self, packet: Packet) {
        let Packet::Them(samples) = packet else { panic!("unexpected microphone packet") };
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
            self.windows += 1;
            self.pending.drain(..length);
        }
    }
}

#[test]
#[ignore = "plays two brief tones; CORUBY_TEST_OUTPUT must be the only enabled Windows render endpoint"]
fn selected_output_overlapping_two_processes() {
    let id = std::env::var(DEVICE).expect("set CORUBY_TEST_OUTPUT to a specific output");
    let device = find(Some(&id), true, true).unwrap();
    if std::env::var_os(ROLE).is_none() {
        let _interviewer = play(&device, INTERVIEWER);
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["selected_output_overlapping_two_processes", "--ignored", "--nocapture"])
            .env(ROLE, "1")
            .status()
            .unwrap();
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

#[test]
#[ignore = "plays two tones; set CORUBY_TEST_OUTPUT and CORUBY_TEST_OTHER_OUTPUT to distinct controlled endpoints"]
fn concurrent_outputs_keep_ordinary_transcription_on_the_chosen_endpoint() {
    use crate::audio::capture::DeviceSource;
    use crate::audio::source::AudioSource;

    let id = std::env::var(DEVICE).unwrap();
    let other_id = std::env::var("CORUBY_TEST_OTHER_OUTPUT").unwrap();
    assert_ne!(id, other_id);
    let selected = find(Some(&id), true, true).unwrap();
    let other = find(Some(&other_id), true, true).unwrap();
    let isolation = Isolation::default();
    let mut capture = DeviceSource::live(None, Some(id), None, isolation.clone());
    let (tx, rx) = sync_channel(256);
    capture.start(tx).unwrap();
    assert!(isolation.status().unwrap_err().contains("another playback device"));
    let _selected_audio = play(&selected, INTERVIEWER);
    let _other_audio = play(&other, CORUBY);
    let until = Instant::now() + Duration::from_secs(2);
    let mut peaks = TonePeaks::default();
    while Instant::now() < until {
        if let Ok(packet @ Packet::Them(_)) = rx.recv_timeout(Duration::from_millis(50)) {
            peaks.push(packet);
        }
    }
    capture.stop();
    println!("Selected-output marker {:.5}, other-output marker {:.5}", peaks.interviewer, peaks.coruby);
    assert!(peaks.windows >= 8 && peaks.interviewer > 0.0001);
    assert!(peaks.coruby < peaks.interviewer * 0.04);
}

#[test]
#[ignore = "plays two brief tones on CORUBY_TEST_OUTPUT; validates application scope on a multi-output PC"]
fn selected_application_excludes_sibling_audio_and_stops_on_exit() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    const TEST: &str = "selected_application_excludes_sibling_audio_and_stops_on_exit";
    const MEETING_PID: &str = "CORUBY_TEST_MEETING_PID";
    let id = std::env::var(DEVICE).unwrap();
    let device = find(Some(&id), true, true).unwrap();
    if std::env::var_os("CORUBY_TEST_PLAY_MEETING").is_some() {
        let _meeting = play(&device, INTERVIEWER);
        let mut stop = String::new();
        std::io::stdin().read_line(&mut stop).unwrap();
        return;
    }
    if let Ok(pid) = std::env::var(MEETING_PID) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let app = loop {
            let list = application::meeting_applications(Some(&id)).unwrap();
            if let Some(app) =
                list.into_iter().find(|app| app.id.split_once(':').is_some_and(|(p, _)| p == pid))
            {
                break app;
            }
            assert!(Instant::now() < deadline, "meeting audio session did not become available");
            std::thread::sleep(Duration::from_millis(30));
        };
        let (tx, rx) = sync_channel(256);
        let isolation = Isolation::default();
        let _capture =
            ProcessCapture::start_for_scope(id.clone(), false, tx, isolation.clone(), Some(app.id)).unwrap();
        assert_eq!(isolation.status().unwrap(), id);
        let _local = play(&device, CORUBY);
        let mut peaks = TonePeaks::default();
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until {
            if let Ok(packet) = rx.recv_timeout(Duration::from_millis(50)) {
                peaks.push(packet);
            }
        }
        println!("App scope interviewer {:.5}, CoRuby {:.5}", peaks.interviewer, peaks.coruby);
        assert!(peaks.windows >= 8 && peaks.interviewer > 0.0001);
        assert!(peaks.coruby < peaks.interviewer * 0.04);
        println!("exit selected meeting");
        std::io::stdout().flush().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while !isolation.needs_fallback() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(isolation.status().unwrap_err().contains("selected meeting application closed"));
        return;
    }

    // Siblings, just like an independently launched meeting app and CoRuby. Selecting a
    // parent or a child of CoRuby itself must always fail.
    let mut meeting = Command::new(std::env::current_exe().unwrap())
        .args([TEST, "--ignored", "--nocapture"])
        .env("CORUBY_TEST_PLAY_MEETING", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut capture = Command::new(std::env::current_exe().unwrap())
        .args([TEST, "--ignored", "--nocapture"])
        .env(MEETING_PID, meeting.id().to_string())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    for line in BufReader::new(capture.stdout.take().unwrap()).lines().map_while(std::result::Result::ok) {
        if line == "exit selected meeting" {
            drop(meeting.stdin.take());
        }
        println!("{line}");
    }
    drop(meeting.stdin.take());
    assert!(meeting.wait().unwrap().success());
    assert!(capture.wait().unwrap().success());
}
