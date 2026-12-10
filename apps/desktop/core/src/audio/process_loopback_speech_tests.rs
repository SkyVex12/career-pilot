//! Manual Windows acceptance on an explicitly named output. Audio stays in memory. The
//! built-in desktop recognizer transcribes the actual filtered audio with a small test
//! grammar. The reference endpoint only supplies a level to start the interruption.
use super::*;
use crate::audio::capture::{find, open};
use crate::audio::{playback, resample::Resampler, to_i16};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Instant;

const QUESTION: &str = "How would you shard the ledger table";
const ANSWER: &str = "The red umbrella stands beside the painted window and keeps the rain outside";
const START: &str = "begin interviewer";

fn helper(id: &str) {
    let audio = include_bytes!("../../tests/fixtures/me.wav");
    let mut source = hound::WavReader::new(std::io::Cursor::new(audio)).unwrap();
    let mut resampler = Resampler::new(16_000, 1, 24_000);
    let mut converted = Vec::new();
    let samples: Vec<i16> = source.samples().map(|s| s.unwrap()).collect();
    resampler.process(&to_f32(&samples), &mut converted);
    let mut output = playback::HelperOutput::open(id).unwrap();
    let mut due = Instant::now();
    for chunk in converted.chunks(480) {
        output.push(&to_i16(chunk)).unwrap();
        due += Duration::from_millis(20);
        std::thread::sleep(due.saturating_duration_since(Instant::now()));
    }
    std::thread::sleep(Duration::from_millis(100));
}

fn recognize(samples: &[f32]) -> String {
    // The grammar contains all three utterances so either playback source can fail the test.
    // System.Speech runs locally and never uses an account or a cloud recognition provider.
    let script = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() | Where-Object { $_.Culture.Name -eq 'en-US' } | Select-Object -First 1
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new([System.Speech.Recognition.RecognizerInfo]$installed)
$choices = [System.Speech.Recognition.Choices]::new([string[]]@(
    'How would you shard the ledger table',
    'The red umbrella stands beside the painted window and keeps the rain outside',
    'Sure', 'At Acme I moved the ledger to a new store', 'Sure at Acme I moved the ledger to a new store'
))
$engine.LoadGrammar([System.Speech.Recognition.Grammar]::new([System.Speech.Recognition.GrammarBuilder]::new($choices)))
$stream = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($stream)
$stream.Position = 0
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$engine.SetInputToAudioStream($stream, $format)
while (($phrase = $engine.Recognize()) -ne $null) { Write-Output $phrase.Text }
"#;
    let mut recognizer = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let pcm = to_i16(samples).into_iter().flat_map(i16::to_le_bytes).collect::<Vec<_>>();
    recognizer.stdin.take().unwrap().write_all(&pcm).unwrap();
    let result = recognizer.wait_with_output().unwrap();
    assert!(result.status.success(), "Windows offline recognizer failed");
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

fn measure(id: &str, read_answer: bool) {
    let device = find(Some(id), true, true).unwrap();
    let (filtered_tx, filtered_rx) = sync_channel(64);
    let (reference_tx, reference_rx) = sync_channel(64);
    let isolation = Isolation::default();
    let _process = ProcessCapture::start(id.to_owned(), false, filtered_tx, isolation.clone()).unwrap();
    assert_eq!(isolation.status().unwrap(), id);
    let _reference = open(&device, true, reference_tx, Arc::new(Mutex::new(None))).unwrap();
    let local_output = id.to_owned();
    let local = std::thread::spawn(move || {
        if read_answer {
            playback::speak(&local_output, ANSWER, "", &playback::ReadingControl::new(0.9)).unwrap();
        } else {
            helper(&local_output);
        }
    });
    let mut start_interviewer = None;
    let mut overlapped = false;
    let mut samples = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline {
        for packet in reference_rx.try_iter() {
            if let Packet::Them(data) = packet
                && start_interviewer.is_none()
                && data.iter().any(|s| s.abs() > 0.008)
            {
                // First prove the actual selected endpoint is carrying CoRuby speech. The
                // independent interviewer then interrupts that already playing sentence.
                println!("{START}");
                std::io::stdout().flush().unwrap();
                start_interviewer = Some(Instant::now());
            }
        }
        for packet in filtered_rx.try_iter() {
            if let Packet::Them(data) = packet {
                if start_interviewer.is_some() && !local.is_finished() && data.iter().any(|s| s.abs() > 0.008)
                {
                    overlapped = true;
                }
                samples.extend(data);
            }
        }
        if start_interviewer.is_some_and(|at| at.elapsed() >= Duration::from_secs(6)) {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    local.join().unwrap();
    assert!(start_interviewer.is_some(), "CoRuby speech never reached the selected endpoint");
    assert!(overlapped, "the interviewer did not arrive during CoRuby playback");
    // End silence also closes the utterance on systems which emit no idle loopback packets.
    samples.resize(samples.len() + SAMPLE_RATE as usize, 0.);
    let transcript = recognize(&samples);
    println!("{} filtered transcript: {transcript}", if read_answer { "Narration" } else { "Helper only" });
    assert_eq!(transcript.to_lowercase(), QUESTION.to_lowercase());
}

#[test]
#[ignore = "renders overlapping sentences on CORUBY_TEST_OUTPUT with Windows English recognition installed"]
fn windows_interviewer_interrupts_narration_and_helper() {
    const TEST: &str = "windows_interviewer_interrupts_narration_and_helper";
    const ROLE: &str = "CORUBY_SPEECH_TEST_ROLE";
    let output = std::env::var("CORUBY_TEST_OUTPUT").unwrap();
    match std::env::var(ROLE).as_deref() {
        Ok("CoRuby") => {
            measure(&output, true);
            measure(&output, false);
            return;
        }
        Ok("interviewer") => {
            for command in std::io::stdin().lock().lines() {
                assert_eq!(command.unwrap(), START);
                playback::speak(&output, QUESTION, "", &playback::ReadingControl::new(1.05)).unwrap();
            }
            return;
        }
        Ok(role) => panic!("unknown speech test role {role}"),
        Err(_) => (),
    }
    // An independent meeting app never owns CoRuby or its playback. Start it silently,
    // then let it speak while the selected endpoint is already carrying each local voice.
    let exe = std::env::current_exe().unwrap();
    let mut interviewer = Command::new(&exe)
        .args([TEST, "--ignored", "--nocapture"])
        .env(ROLE, "interviewer")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut capture = Command::new(&exe)
        .args([TEST, "--ignored", "--nocapture"])
        .env(ROLE, "CoRuby")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    for line in BufReader::new(capture.stdout.take().unwrap()).lines() {
        let line = line.unwrap();
        if line == START {
            std::thread::sleep(Duration::from_millis(240));
            writeln!(interviewer.stdin.as_mut().unwrap(), "{START}").unwrap();
        } else {
            println!("{line}");
        }
    }
    drop(interviewer.stdin.take());
    assert!(interviewer.wait().unwrap().success());
    assert!(capture.wait().unwrap().success());
}
