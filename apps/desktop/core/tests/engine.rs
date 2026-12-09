//! The whole client, end to end, with a fake audio source instead of devices: real speech
//! played in real time through the tick clock, AEC, Silero VAD, the framers and the client,
//! into the real gateway (offline runner). The offline STT reads audio bytes as text, so real
//! speech gives a garbled transcript; what this checks is that speech, and only speech,
//! reaches the gateway at the right times and the UI sees it.

mod support;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use copilot_client::audio::aec::WebRtcAec;
use copilot_client::audio::source::FakeSource;
use copilot_client::audio::vad::{ChannelVad, Silero, VadParams};
use copilot_client::auth::StaticTokens;
use copilot_client::engine::{AudioParts, Engine, UiEvent};
use copilot_client::net::client::{ClientConfig, ConnectionState, StartParams};
use copilot_client::net::close::StopReason;
use copilot_client::protocol::{Channel, Mode, Pass, ServerMessage};
use support::{Gateway, TOKEN};

fn load(name: &str) -> Vec<f32> {
    let path = format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    hound::WavReader::open(path).unwrap().samples::<i16>().map(|s| f32::from(s.unwrap()) / 32768.0).collect()
}

fn session_config(url: String) -> ClientConfig {
    ClientConfig::new(
        url,
        StartParams {
            spoken_language: None,
            mode: Mode::Interview,
            job_id: None,
            interview_id: None,
            meeting_title: None,
            interview_role: None,
            interview_company: None,
            employer_id: None,
            agenda: None,
            material_ids: vec![],
            calendar_material_id: None,
            platform: "test".into(),
            client_version: "test".into(),
            store_transcript: false,
            answer_style: None,
            response_length: None,
            no_call: false,
        },
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_denied_audio_request_never_contacts_the_gateway() {
    use copilot_client::audio::aec::NoEchoCancellation;
    use copilot_client::audio::source::{AudioSource, CaptureError, Packet};
    use copilot_client::audio::vad::SpeechModel;
    use std::sync::mpsc::{Receiver, SyncSender};

    struct Denied {
        waiting: Option<tokio::sync::oneshot::Sender<()>>,
        decision: Receiver<()>,
    }

    impl AudioSource for Denied {
        fn start(&mut self, _: SyncSender<Packet>) -> Result<(), CaptureError> {
            self.waiting.take().unwrap().send(()).unwrap();
            self.decision.recv_timeout(Duration::from_secs(5)).unwrap();
            Err(CaptureError::Device("permission denied".into()))
        }
        fn stop(&mut self) {}
    }

    struct Silent;
    impl SpeechModel for Silent {
        fn probability(&mut self, _: &[f32]) -> f32 {
            0.0
        }
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = session_config(format!("ws://{}/v1/session", listener.local_addr().unwrap()));
    let (waiting, requested) = tokio::sync::oneshot::channel();
    let (release, decision) = std::sync::mpsc::channel();
    let start = tokio::task::spawn_blocking(move || {
        let vad = || ChannelVad::new(Box::new(Silent), VadParams::default());
        let audio = AudioParts {
            source: Box::new(Denied { waiting: Some(waiting), decision }),
            aec: Box::new(NoEchoCancellation),
            them_vad: vad(),
            me_vad: vad(),
        };
        Engine::start(config, Arc::new(StaticTokens::one(TOKEN)), audio, Arc::new(|_| {}))
    });
    requested.await.unwrap();
    let connected = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
    release.send(()).unwrap();
    assert!(matches!(start.await.unwrap(), Err(CaptureError::Device(_))));
    assert!(connected.is_err(), "a session connected while capture permission was pending");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn microphone_only_preserves_near_speech_across_device_switch_and_gateway_resume() {
    use copilot_client::audio::aec::NoEchoCancellation;
    use copilot_client::audio::source::{AudioSource, CaptureError, Packet};
    use copilot_client::audio::vad::SpeechModel;
    use copilot_protocol::audio::{CHANNEL_ME, decode_frame};
    use futures_util::{SinkExt, StreamExt};
    use std::sync::mpsc::SyncSender;
    use tokio_tungstenite::tungstenite::{Message, protocol::CloseFrame};

    struct Device {
        restricted: bool,
        source: FakeSource,
    }
    impl AudioSource for Device {
        fn microphone_only(&self) -> bool {
            self.restricted
        }
        fn use_microphone_only(&mut self) -> Result<(), CaptureError> {
            self.restricted = true;
            Ok(())
        }
        fn start(&mut self, tx: SyncSender<Packet>) -> Result<(), CaptureError> {
            assert!(self.restricted, "a replacement must only open the microphone");
            self.source.start(tx)
        }
        fn stop(&mut self) {
            self.source.stop();
        }
    }
    let device = |marker, restricted| {
        // Supply deliberately stray far-end packets to verify the recording/transport boundary.
        let mut source = FakeSource::new(vec![0.875; 1600], vec![marker; 1600]);
        source.loop_audio = true;
        Box::new(Device { restricted, source })
    };
    struct Speaking;
    impl SpeechModel for Speaking {
        fn probability(&mut self, _: &[f32]) -> f32 {
            1.0 // Even a false positive on silence must never produce "them" frames.
        }
    }
    let vad = || ChannelVad::new(Box::new(Speaking), VadParams::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = session_config(format!("ws://{}", listener.local_addr().unwrap()));
    let parts = AudioParts {
        source: device(0.25, true),
        aec: Box::new(NoEchoCancellation),
        them_vad: vad(),
        me_vad: vad(),
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let observed = events.clone();
    let engine = Engine::start(
        config,
        Arc::new(StaticTokens::one(TOKEN)),
        parts,
        Arc::new(move |e| observed.lock().unwrap().push(e)),
    )
    .unwrap();
    let sid = uuid::Uuid::now_v7();
    tokio::time::timeout(Duration::from_secs(12), async {
        for (resumed, marker) in [(false, 0.25), (true, 0.5)] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            let request = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let request: serde_json::Value = serde_json::from_str(&request).unwrap();
            let reply = if resumed {
                assert_eq!(request["type"], "session.resume");
                assert_eq!(request["session_id"], sid.to_string());
                engine.reconfigure_audio(Some(device(marker, false)), None).unwrap();
                serde_json::json!({"type":"status","seq":2,"component":"stt","state":"ok","message":"Ready"})
            } else {
                assert_eq!(request["type"], "session.start");
                assert_eq!(request["mode"], "interview");
                assert_ne!(request["no_call"], true);
                serde_json::json!({"type":"session.ready","seq":1,"session_id":sid,"me_audio":true,
                    "server_time":"2026-12-08T12:00:00Z","limits":{"max_minutes":60}})
            };
            ws.send(Message::text(reply.to_string())).await.unwrap();
            let expected = copilot_client::audio::to_i16(&[marker])[0];
            loop {
                let message = ws.next().await.unwrap().unwrap();
                let Message::Binary(bytes) = message else { continue };
                let (header, pcm) = decode_frame(&bytes).unwrap();
                assert_eq!(header.channel, CHANNEL_ME);
                if pcm.as_chunks::<2>().0.iter().any(|sample| i16::from_le_bytes(*sample) == expected) {
                    break;
                }
            }
            let code = if resumed { 1000 } else { 1001 };
            ws.close(Some(CloseFrame { code: code.into(), reason: "test".into() })).await.unwrap();
            let _ = ws.next().await;
        }
        assert_eq!(engine.finish().await, Some(StopReason::Ended));
    })
    .await
    .expect("mic speech reached both gateway connections");
    assert_eq!(engine.stats().resumes, 1);
    let events = events.lock().unwrap();
    assert_eq!(
        events.iter().filter(|e| matches!(e, UiEvent::AudioCapture { microphone_only: true })).count(),
        1
    );
    assert!(!events.iter().any(|e| matches!(e, UiEvent::Vad { channel: Channel::Them, .. })));
    assert_eq!(engine.levels().unwrap().them_rms, 0.0);
}

#[tokio::test(flavor = "multi_thread")]
async fn speech_from_the_fake_source_reaches_the_gateway() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let them = load("them.wav");
    // No headphones: the mic hears the far end 60 ms late.
    let headset = FakeSource::with_echo(them.clone(), vec![], 60, 0.5);
    let vad = || ChannelVad::new(Box::new(Silero::new().unwrap()), VadParams::default());
    let parts = AudioParts {
        source: Box::new(FakeSource::new(vec![], vec![])),
        aec: Box::new(WebRtcAec::new()),
        them_vad: vad(),
        me_vad: vad(),
    };
    let events: Arc<Mutex<Vec<UiEvent>>> = Arc::default();
    let sink = {
        let events = events.clone();
        Arc::new(move |e: UiEvent| events.lock().unwrap().push(e))
    };
    let config = session_config(gw.url());
    let engine = Engine::start(config, Arc::new(StaticTokens::one(TOKEN)), parts, sink).unwrap();

    // Start on a quiet device, then move to a headset during the live session. Only the
    // replacement supplies speech, so the transcript below must have come through the switch.
    let session_id = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(id) = engine.session_id() {
                break id;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("gateway accepted the live session");
    engine.reconfigure_audio(Some(Box::new(headset)), None).unwrap();

    // The desktop already waits for completion before Quit asks to end this call.
    let cleanup_engine = engine.clone();
    let cleanup = tokio::spawn(async move { cleanup_engine.finish().await });

    // Play the clip (about 9 s), then a typed question to check answers render.
    tokio::time::sleep(Duration::from_millis(them.len() as u64 / 16 + 1_000)).await;
    engine.force_question(Some("How would you shard the ledger table?".into())).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let stats = engine.stats();
    assert_eq!(engine.session_id(), Some(session_id));
    assert_eq!((stats.connects, stats.new_sessions, stats.resumes), (1, 1, 0));
    assert_eq!(engine.end().await, Some(StopReason::Ended));
    assert_eq!(cleanup.await.unwrap(), Some(StopReason::Ended));
    assert_eq!(
        engine.stats().close_codes.last(),
        Some(&Some(1000)),
        "Quit must wait for the gateway end acknowledgement even with another completion waiter"
    );

    let events = events.lock().unwrap();
    let vad = |ch: Channel, speaking: bool| {
        events.iter().filter(|e| matches!(e, UiEvent::Vad { channel, speaking: s, .. } if *channel == ch && *s == speaking)).count()
    };
    assert_eq!((vad(Channel::Them, true), vad(Channel::Them, false)), (2, 2), "two questions heard");
    assert_eq!(vad(Channel::Me, true), 0, "the echo was not taken for the user");
    let partials = events
        .iter()
        .filter(|e| matches!(e, UiEvent::Server { message: ServerMessage::TranscriptPartial(_) }))
        .count();
    assert!(partials >= 2, "the gateway transcribed the speech frames ({partials} partials)");
    assert!(events.iter().any(|e| matches!(e, UiEvent::Connection { state: ConnectionState::Live { .. } })));
    let latency = events
        .iter()
        .rev()
        .filter_map(|e| match e {
            UiEvent::Latency { question } if question.fast_first_word_ms.is_some() => Some(question.clone()),
            _ => None,
        })
        .next()
        .expect("a latency record for the typed question");
    assert!(latency.fast_first_word_ms.unwrap() < 2_000);
    assert!(events.iter().any(
        |e| matches!(e, UiEvent::Server { message: ServerMessage::AnswerDone(d) } if d.pass == Pass::Fast)
    ));
    // Speech only: about 9 s of clip, a few seconds of it speech, all sent as frames.
    assert!(stats.frames_sent > 20 && stats.frames_dropped == 0, "{stats:?}");
}
