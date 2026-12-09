//! The live check runs only on a disposable GitHub-hosted Mac via macos-audio-smoke.py.
use copilot_client::audio::{SAMPLE_RATE, check};

// At 16 kHz, a 50 ms window contains exactly 33 periods of the playback check's 660 Hz tone.
const WINDOW: usize = SAMPLE_RATE as usize / 20;
fn has_test_tone(window: &[f32]) -> bool {
    let radians = std::f64::consts::TAU * f64::from(check::TONE_HZ) / f64::from(SAMPLE_RATE);
    let (mut energy, mut sine, mut cosine) = (0.0, 0.0, 0.0);
    for (index, sample) in window.iter().copied().enumerate() {
        let value = f64::from(sample);
        let (s, c) = (index as f64 * radians).sin_cos();
        sine += s * value;
        cosine += c * value;
        energy += value * value;
    }
    let length = window.len() as f64;
    energy > length * 1e-8 && 2.0 * (sine * sine + cosine * cosine) > 0.75 * length * energy
}

#[test]
fn recognizes_the_generated_tone_and_rejects_silence_and_other_pitches() {
    let samples = check::tone(250, SAMPLE_RATE);
    assert!(has_test_tone(&samples[WINDOW..2 * WINDOW]));
    assert!(!has_test_tone(&[0.0; WINDOW]));
    let other = (0..WINDOW)
        .map(|i| (std::f32::consts::TAU * 880.0 * i as f32 / SAMPLE_RATE as f32).sin())
        .collect::<Vec<_>>();
    assert!(!has_test_tone(&other));
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a disposable hosted Mac with real output and recording consent"]
fn real_output_tone() {
    use copilot_client::audio::capture::{DeviceSource, output_devices, play_tone};
    use copilot_client::audio::source::{AudioSource, CaptureError, Packet};
    use std::sync::mpsc::{RecvTimeoutError, sync_channel};
    use std::time::{Duration, Instant};

    assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
    assert_eq!(std::env::var("RUNNER_ENVIRONMENT").as_deref(), Ok("github-hosted"));
    // Separate the outcome marker from the test harness's optional inline test name.
    println!();
    let Some(device) = output_devices().into_iter().find(|device| device.is_default) else {
        println!("AUDIO_SMOKE_UNAVAILABLE: hosted Mac has no default audio output");
        return;
    };
    let (tx, rx) = sync_channel(64);
    let mut source = DeviceSource::for_check(None, Some(device.id.clone()), false, true);
    if let Err(error) = source.start(tx) {
        match &error {
            CaptureError::NoDevice(_) => println!("AUDIO_SMOKE_UNAVAILABLE: {error}"),
            CaptureError::Device(reason)
                if reason.contains("macos_audio_permission:system_audio")
                    || reason.starts_with("macOS is still checking system audio access.")
                    || reason == "No display is available for system audio capture." =>
            {
                println!("AUDIO_SMOKE_UNAVAILABLE: {error}");
            }
            _ => panic!("System audio failed to start on the hosted output: {error}"),
        }
        return;
    }

    let playback = std::thread::spawn(move || play_tone(Some(&device.id)));
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut samples = Vec::with_capacity(WINDOW);
    let mut matched = 0;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(remaining) {
            Ok(Packet::Them(packet)) => {
                for sample in packet {
                    samples.push(sample);
                    if samples.len() == WINDOW {
                        if has_test_tone(&samples) {
                            matched += 1;
                        } else {
                            matched = 0;
                        }
                        samples.clear();
                        if matched == 4 {
                            break;
                        }
                    }
                }
                if matched == 4 {
                    break;
                }
            }
            Ok(Packet::Me(_)) => panic!("The output-only check unexpectedly opened a microphone"),
            Err(RecvTimeoutError::Timeout) => break,
            Err(RecvTimeoutError::Disconnected) => panic!("The output capture stopped unexpectedly"),
        }
    }
    let played = playback.join().expect("playback thread panicked");
    source.stop();
    if let Some(reason) = source.errors.lock().unwrap().as_ref() {
        panic!("The output stream returned an error: {reason}");
    }
    played.expect("Playback failed on the hosted output");
    assert_eq!(matched, 4, "Capture and playback started but no matching 660 Hz signal was measured");
    println!("AUDIO_SMOKE_VERIFIED: measured at least 200 ms of the generated 660 Hz tone");
}
