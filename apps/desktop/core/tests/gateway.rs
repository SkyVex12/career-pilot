//! The client against the real gateway: `python -m copilot_gateway.offline`, the gateway's own
//! code with scripted STT and Claude (no keys, no network). The fake audio source speaks the
//! way the offline STT listens: words as UTF-8 in pcm16-sized frames, with the speech flags
//! the VAD would set.
//!
//! Needs the Python workspace (`uv sync`). The restart test also needs Valkey on
//! localhost:6379 (`docker compose up -d`); without it, that test says so and passes.

mod support;

use std::sync::Arc;
use std::time::Duration;

use copilot_client::audio::OutFrame;
use copilot_client::auth::{StaticTokens, Token};
use copilot_client::net::client::{
    self, Adopt, ClientConfig, ClientEvent, ClientHandle, Command, ConnectionState, StartParams,
};
use copilot_client::net::close::StopReason;
use copilot_client::protocol::audio::{CHANNEL_ME, CHANNEL_THEM, FLAG_SPEECH_END, FLAG_SPEECH_START};
use copilot_client::protocol::{
    Channel, ClientMessage, Mode, Pass, QuestionForce, QuestionForceKind, QuestionType, ServerMessage,
};
use support::{Gateway, TOKEN, free_port};
use tokio::sync::mpsc::UnboundedReceiver;
use uuid::Uuid;

fn start_params() -> StartParams {
    StartParams {
        spoken_language: None,
        mode: Mode::Interview,
        job_id: None,
        interview_id: None,
        meeting_title: None,
        employer_id: None,
        agenda: None,
        material_ids: vec![],
        platform: "zoom".into(),
        client_version: "test".into(),
        store_transcript: true,
        answer_style: Some(copilot_protocol::AnswerStyle::Paragraph),
        response_length: Some(copilot_protocol::ResponseLength::Concise),
        no_call: false,
    }
}

/// Words as the offline STT hears them: UTF-8, padded with zeros to whole 100 ms frames
/// (`copilot_gateway.testing.text_frame_audio`), as pcm16 samples.
fn text_audio(text: &str) -> Vec<i16> {
    let mut bytes = format!(" {text}").into_bytes();
    let size = bytes.len().div_ceil(3200).max(1) * 3200;
    bytes.resize(size, 0);
    bytes.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)).collect()
}

struct Call {
    handle: ClientHandle,
    events: UnboundedReceiver<ClientEvent>,
    task: tokio::task::JoinHandle<StopReason>,
    seen: Vec<ClientEvent>,
    capture_ms: u32,
}

impl Call {
    fn start(url: &str, tokens: Arc<StaticTokens>, ping: Option<Duration>) -> Self {
        let mut config = ClientConfig::new(url, start_params());
        if let Some(p) = ping {
            config.ping_interval = p;
        }
        let (tx, events) = tokio::sync::mpsc::unbounded_channel();
        let (handle, task) = client::spawn(config, tokens, tx);
        Self { handle, events, task, seen: Vec::new(), capture_ms: 0 }
    }

    /// The other side says `text`: a start frame with the words, then the empty end frame.
    fn say_start(&mut self, text: &str) {
        let audio = text_audio(text);
        self.capture_ms += 100;
        let ms = (audio.len() / 16) as u32;
        self.handle.send_frame(OutFrame {
            channel: CHANNEL_THEM,
            flags: FLAG_SPEECH_START,
            capture_ms: self.capture_ms,
            audio,
        });
        self.capture_ms += ms;
    }

    fn say_end(&mut self) {
        self.handle.send_frame(OutFrame {
            channel: CHANNEL_THEM,
            flags: FLAG_SPEECH_END,
            capture_ms: self.capture_ms,
            audio: vec![],
        });
    }

    fn say(&mut self, text: &str) {
        self.say_start(text);
        self.say_end();
    }

    /// The user says `text` on the mic: the start frame with the words, then the end frame.
    fn me_says(&mut self, text: &str) {
        let audio = text_audio(text);
        self.capture_ms += 300;
        let ms = (audio.len() / 16) as u32;
        self.handle.send_frame(OutFrame {
            channel: CHANNEL_ME,
            flags: FLAG_SPEECH_START,
            capture_ms: self.capture_ms,
            audio,
        });
        self.capture_ms += ms;
        self.handle.send_frame(OutFrame {
            channel: CHANNEL_ME,
            flags: FLAG_SPEECH_END,
            capture_ms: self.capture_ms,
            audio: vec![],
        });
    }

    async fn wait<T>(&mut self, what: &str, secs: u64, mut pick: impl FnMut(&ClientEvent) -> Option<T>) -> T {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
        loop {
            match tokio::time::timeout_at(deadline, self.events.recv()).await {
                Ok(Some(e)) => {
                    let found = pick(&e);
                    self.seen.push(e);
                    if let Some(v) = found {
                        return v;
                    }
                }
                Ok(None) => panic!("client stopped while waiting for {what}; saw {}", self.summary()),
                Err(_) => panic!("timed out waiting for {what}; saw {}", self.summary()),
            }
        }
    }

    fn summary(&self) -> String {
        let items: Vec<String> = self
            .seen
            .iter()
            .map(|e| match e {
                ClientEvent::Server { message } => format!("{}#{}", message.type_name(), message.seq()),
                ClientEvent::Connection(s) => format!("{s:?}"),
                ClientEvent::Closed { code, .. } => format!("closed {code:?}"),
                ClientEvent::Warning { message } => format!("warning {message}"),
            })
            .collect();
        items.join(", ")
    }

    async fn live(&mut self) -> (Uuid, bool) {
        self.wait("live", 15, |e| match e {
            ClientEvent::Connection(ConnectionState::Live { session_id, resumed }) => {
                Some((*session_id, *resumed))
            }
            _ => None,
        })
        .await
    }

    async fn server(&mut self, what: &str, pred: impl Fn(&ServerMessage) -> bool) -> ServerMessage {
        self.wait(what, 15, |e| match e {
            ClientEvent::Server { message } if pred(message) => Some(message.clone()),
            _ => None,
        })
        .await
    }

    async fn question(&mut self) -> (Uuid, String) {
        match self.server("question.detected", |m| matches!(m, ServerMessage::QuestionDetected(_))).await {
            ServerMessage::QuestionDetected(q) => (q.question_id, q.text),
            _ => unreachable!(),
        }
    }

    async fn answer_done(&mut self, qid: Uuid, pass: Pass) {
        self.server(
            "answer.done",
            |m| matches!(m, ServerMessage::AnswerDone(d) if d.question_id == qid && d.pass == pass),
        )
        .await;
    }

    async fn stopped(self) -> (StopReason, Vec<ClientEvent>, Self) {
        let mut me = self;
        let reason =
            tokio::time::timeout(Duration::from_secs(15), &mut me.task).await.expect("client stops").unwrap();
        while let Ok(e) = me.events.try_recv() {
            me.seen.push(e);
        }
        let seen = me.seen.clone();
        (reason, seen, me)
    }

    fn server_messages(&self) -> Vec<&ServerMessage> {
        self.seen
            .iter()
            .filter_map(|e| match e {
                ClientEvent::Server { message } => Some(message),
                _ => None,
            })
            .collect()
    }
}

fn tokens(t: &str) -> Arc<StaticTokens> {
    Arc::new(StaticTokens::one(t))
}

#[tokio::test(flavor = "multi_thread")]
async fn repeated_startup_errors_back_off_until_the_session_is_ready() {
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let sid = Uuid::now_v7();
    let server = tokio::spawn(async move {
        for _ in 0..3 {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let start = ws.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(start.contains("session.start"));
            let start: serde_json::Value = serde_json::from_str(&start).unwrap();
            assert_eq!(start["answer_style"], "paragraph");
            assert_eq!(start["response_length"], "concise");
            ws.send(Message::text(
                r#"{"type":"error","seq":1,"code":"unavailable","message":"Preparing context","fatal":true}"#,
            ))
            .await
            .unwrap();
            ws.close(Some(CloseFrame { code: CloseCode::Library(4500), reason: "unavailable".into() }))
                .await
                .unwrap();
            let _ = ws.next().await;
        }
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        let _ = ws.next().await;
        ws.send(Message::text(
            serde_json::json!({
                "type": "session.ready", "seq": 1, "session_id": sid,
                "server_time": "2026-11-24T00:00:00Z", "limits": { "max_minutes": 120 }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ws.next().await;
    });
    let mut call = Call::start(&url, tokens(TOKEN), None);
    assert_eq!(call.live().await, (sid, false));
    let retries: Vec<_> = call
        .seen
        .iter()
        .filter_map(|event| match event {
            ClientEvent::Connection(ConnectionState::Reconnecting { attempt, in_ms, .. }) => {
                Some((*attempt, *in_ms))
            }
            _ => None,
        })
        .collect();
    assert_eq!(retries.len(), 3);
    for ((attempt, delay), (expected_attempt, base)) in retries.iter().zip([(1, 250), (2, 500), (3, 1000)]) {
        assert_eq!(*attempt, expected_attempt);
        assert!((base..=base * 6 / 5).contains(delay), "delay {delay} for attempt {attempt}");
    }
    call.handle.command(Command::Shutdown).await;
    assert_eq!(call.task.await.unwrap(), StopReason::Ended);
    server.await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_with_questions_answers_and_a_dropped_socket() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let mut call = Call::start(&gw.url(), tokens(TOKEN), Some(Duration::from_millis(300)));
    let (sid, resumed) = call.live().await;
    assert!(!resumed);

    // The spoken behavioral question gets a primary answer. Request its independent expansion.
    call.say("Tell me about a time you scaled a system?");
    let (q1, text) = call.question().await;
    assert_eq!(text, "Tell me about a time you scaled a system?");
    call.server(
        "a fast delta",
        |m| matches!(m, ServerMessage::AnswerDelta(d) if d.question_id == q1 && d.pass == Pass::Fast),
    )
    .await;
    call.answer_done(q1, Pass::Fast).await;
    // A fast answer may finish before the detector confirms its provisional question.
    let confirmed = |m: &ServerMessage| matches!(m, ServerMessage::QuestionDetected(q) if q.question_id == q1 && !q.speculative);
    if !call.server_messages().into_iter().any(confirmed) {
        call.server("first question confirmation", confirmed).await;
    }
    call.handle
        .send(ClientMessage::AnswerExpand(copilot_client::protocol::AnswerExpand { question_id: q1 }))
        .await;
    call.answer_done(q1, Pass::Deep).await;

    // The user answers: session.ready asked for the mic's audio, and the gateway's own STT
    // stream sends the words back on the "me" channel.
    assert!(
        call.server_messages()
            .iter()
            .any(|m| matches!(m, ServerMessage::SessionReady(r) if r.me_audio == Some(true)))
    );
    call.me_says("We sharded the ledger by account");
    let mine = call
        .server(
            "the user's own words",
            |m| matches!(m, ServerMessage::TranscriptFinal(f) if f.channel == Channel::Me),
        )
        .await;
    let ServerMessage::TranscriptFinal(mine) = mine else { unreachable!() };
    assert_eq!(mine.text, "We sharded the ledger by account");

    // A typed question also supports expansion after its primary answer.
    tokio::time::sleep(Duration::from_millis(1_100)).await; // question.force: at most 1/s
    call.handle
        .send(ClientMessage::QuestionForce(QuestionForce {
            text: Some("How would you shard the ledger table?".into()),
            kind: None,
            note_id: None,
        }))
        .await;
    let (q2, text) = call.question().await;
    assert_eq!(text, "How would you shard the ledger table?");
    call.answer_done(q2, Pass::Fast).await;
    call.handle
        .send(ClientMessage::AnswerExpand(copilot_client::protocol::AnswerExpand { question_id: q2 }))
        .await;
    call.answer_done(q2, Pass::Deep).await;
    call.handle
        .send(ClientMessage::AnswerFeedback(copilot_client::protocol::AnswerFeedback {
            question_id: q2,
            rating: copilot_client::protocol::AnswerFeedbackRating::Up,
            reason: None,
        }))
        .await;

    // The hotkey: no text, so the gateway answers what it heard.
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    call.handle
        .send(ClientMessage::QuestionForce(QuestionForce { text: None, kind: None, note_id: None }))
        .await;
    let (q3, _) = call.question().await;
    call.answer_done(q3, Pass::Fast).await;

    // The network drops mid-question: the start frame went out, the end frame waits in the
    // ring. After the resume the ring is resent and the gateway drops the duplicate.
    call.say_start("What is a system you designed?");
    tokio::time::sleep(Duration::from_millis(200)).await;
    call.handle.command(Command::DropConnection).await;
    call.say_end();
    let (sid2, resumed) = call.live().await;
    assert_eq!((sid2, resumed), (sid, true));
    let (q4, text) = call.question().await;
    assert_eq!(text, "What is a system you designed?", "words heard once, not twice");
    call.answer_done(q4, Pass::Fast).await;

    call.handle.command(Command::End { summarize: true }).await;
    let (reason, _, call) = call.stopped().await;
    assert_eq!(reason, StopReason::Ended);

    // Every server message processed once, in order, with no gap across the resume.
    let seqs: Vec<u64> = call.server_messages().iter().map(|m| m.seq()).collect();
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>());
    assert!(
        !call.server_messages().iter().any(|m| matches!(m, ServerMessage::ServerError(_))),
        "{}",
        call.summary()
    );
    let stats = call.handle.stats();
    assert_eq!((stats.connects, stats.resumes, stats.new_sessions), (2, 1, 1));
    assert!(stats.frames_resent >= 2, "{stats:?}");
    assert!(stats.pings_sent >= 3, "{stats:?}");
    assert_eq!(stats.close_codes.last(), Some(&Some(1000)));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_respond_button_gets_a_reply_typed_respond() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let mut call = Call::start(&gw.url(), tokens(TOKEN), None);
    call.live().await;
    call.handle
        .send(ClientMessage::QuestionForce(QuestionForce {
            text: Some("Can you send me the migration numbers by Friday?".into()),
            kind: Some(QuestionForceKind::Respond),
            note_id: None,
        }))
        .await;
    let detected =
        call.server("question.detected", |m| matches!(m, ServerMessage::QuestionDetected(_))).await;
    let ServerMessage::QuestionDetected(q) = detected else { unreachable!() };
    assert_eq!(q.question_type, QuestionType::Respond);
    call.answer_done(q.question_id, Pass::Fast).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_connection_stops_without_reconnecting() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let mut a = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid, _) = a.live().await;
    // This client's own newer connection takes the session: the old one gets 4410.
    let code = client::end_session(&gw.url(), &StaticTokens::one(TOKEN), sid).await.unwrap();
    assert_eq!(code, Some(1000));
    let (reason, _, a) = a.stopped().await;
    assert_eq!(reason, StopReason::Replaced);
    let stats = a.handle.stats();
    assert_eq!(stats.close_codes, vec![Some(4410)]);
    assert_eq!(stats.connects, 1, "no reconnect after 4410");
}

impl Call {
    /// Take over a running call, as "Open" in History does after the app lost it.
    fn adopt(url: &str, adopt: Adopt) -> Self {
        let mut config = ClientConfig::new(url, start_params());
        config.adopt = Some(adopt);
        let (tx, events) = tokio::sync::mpsc::unbounded_channel();
        let (handle, task) = client::spawn(config, tokens(TOKEN), tx);
        Self { handle, events, task, seen: Vec::new(), capture_ms: adopt.capture_offset_ms }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_call_is_taken_over_and_keeps_its_audio() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let mut a = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid, _) = a.live().await;
    a.say("Tell me about a time you scaled a system?");
    a.question().await;

    // Another run of the app takes it over, continuing the frame numbers (two "them" frames
    // so far): the first client is replaced, the second is live in the same call.
    let adopt =
        Adopt { session_id: sid, next_frame: [2, 0], me_audio: true, capture_offset_ms: a.capture_ms };
    let mut b = Call::adopt(&gw.url(), adopt);
    assert_eq!(b.live().await, (sid, true));
    assert_eq!(a.stopped().await.0, StopReason::Replaced);
    // It gets the whole call replayed (the first question too), and its own audio is not
    // dropped as a repeat: a new question is heard.
    b.say("How would you design a rate limiter?");
    let mut heard = vec![b.question().await.1];
    if !heard[0].contains("rate limiter") {
        heard.push(b.question().await.1);
    }
    // (The offline detector may join it to the earlier turn; the new words are what count.)
    assert!(heard.last().unwrap().ends_with("How would you design a rate limiter?"), "{heard:?}");
    assert_eq!(heard[0], "Tell me about a time you scaled a system?", "the call is replayed");
    b.handle.command(Command::End { summarize: true }).await;
    assert_eq!(b.stopped().await.0, StopReason::Ended);

    // A call that is no longer running: stop, and never start a new one in its place.
    let gone = Call::adopt(&gw.url(), adopt);
    let (reason, _, gone) = gone.stopped().await;
    assert_eq!(reason, StopReason::Ended);
    let stats = gone.handle.stats();
    assert_eq!((stats.connects, stats.new_sessions), (1, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_older_than_the_minimum_stops_with_4426_and_does_not_reconnect() {
    let gw = Gateway::start_with(0, &[TOKEN], None, &["--min-client-version", "0.2.0"]);
    let mut config = ClientConfig::new(
        gw.url(),
        StartParams { spoken_language: None, client_version: "desktop-0.1.5".into(), ..start_params() },
    );
    config.ping_interval = Duration::from_secs(30);
    let (tx, events) = tokio::sync::mpsc::unbounded_channel();
    let (handle, task) = client::spawn(config, tokens(TOKEN), tx);
    let call = Call { handle, events, task, seen: Vec::new(), capture_ms: 0 };
    let (reason, seen, call) = call.stopped().await;
    assert_eq!(reason, StopReason::Outdated);
    let stats = call.handle.stats();
    assert_eq!(stats.close_codes, vec![Some(4426)]);
    assert_eq!(stats.connects, 1, "no reconnect after 4426");
    assert!(seen.iter().any(|e| matches!(e, ClientEvent::Server { message: ServerMessage::ServerError(err) } if err.code == "client_outdated")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_session_gets_4409_until_the_other_is_ended() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let mut a = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid_a, _) = a.live().await;

    let b = Call::start(&gw.url(), tokens(TOKEN), None);
    let (reason, _, b) = b.stopped().await;
    assert_eq!(reason, StopReason::SessionActive);
    assert_eq!(b.handle.stats().close_codes, vec![Some(4409)]);

    // "End the other session": resume it and send session.end.
    assert_eq!(client::end_session(&gw.url(), &StaticTokens::one(TOKEN), sid_a).await.unwrap(), Some(1000));
    assert_eq!(a.stopped().await.0, StopReason::Replaced);
    let mut c = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid_c, _) = c.live().await;
    assert_ne!(sid_c, sid_a);
    c.handle.command(Command::End { summarize: true }).await;
    assert_eq!(c.stopped().await.0, StopReason::Ended);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_token_is_refreshed_once() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let good = Token { access_token: TOKEN.into(), expires_at: None };
    let bad = Token { access_token: "stale-token-000000000".into(), expires_at: None };
    let provider = Arc::new(StaticTokens::new(vec![bad.clone(), good]));
    let mut call = Call::start(&gw.url(), provider.clone(), None);
    call.live().await;
    assert_eq!(call.handle.stats().close_codes, vec![Some(4401)]);
    assert_eq!(call.handle.stats().token_refreshes, 1);
    call.handle.command(Command::End { summarize: true }).await;
    assert_eq!(call.stopped().await.0, StopReason::Ended);

    // A refresh that yields another bad token stops instead of looping.
    let call = Call::start(&gw.url(), Arc::new(StaticTokens::new(vec![bad])), None);
    let (reason, _, call) = call.stopped().await;
    assert_eq!(reason, StopReason::Unauthorized);
    assert_eq!(call.handle.stats().close_codes, vec![Some(4401), Some(4401)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_expiring_is_answered_with_auth_refresh() {
    // The gateway warns two minutes before expiry; this token expires in 125 s.
    let gw = Gateway::start(0, &["expiring-token-0123456:125", TOKEN], None);
    let provider = Arc::new(StaticTokens::new(vec![
        Token { access_token: "expiring-token-0123456".into(), expires_at: None },
        Token { access_token: TOKEN.into(), expires_at: None },
    ]));
    let mut call = Call::start(&gw.url(), provider, None);
    call.live().await;
    call.server("auth.expiring", |m| matches!(m, ServerMessage::AuthExpiring(_))).await;
    // The gateway accepted the new token: the session goes on, typed questions still work.
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    call.handle
        .send(ClientMessage::QuestionForce(QuestionForce {
            text: Some("What is your biggest strength?".into()),
            kind: None,
            note_id: None,
        }))
        .await;
    let (q, _) = call.question().await;
    call.answer_done(q, Pass::Fast).await;
    assert_eq!(call.handle.stats().token_refreshes, 1);
    call.handle.command(Command::End { summarize: true }).await;
    let (reason, _, call) = call.stopped().await;
    assert_eq!(reason, StopReason::Ended);
    assert_eq!(call.handle.stats().close_codes, vec![Some(1000)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_gateway_restart_without_session_state_starts_a_new_session() {
    // In-process fake Valkey: the restarted gateway has no record of the session, so the
    // resume closes with 4408 and the client starts over.
    let port = free_port();
    let mut gw = Gateway::start(port, &[TOKEN], None);
    let mut call = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid, _) = call.live().await;
    gw.kill();
    let _gw = Gateway::start(port, &[TOKEN], None);
    let (sid2, resumed) = call.live().await;
    assert!(!resumed);
    assert_ne!(sid2, sid);
    call.say("Tell me about a time you scaled a system?");
    let (q, _) = call.question().await;
    call.answer_done(q, Pass::Fast).await;
    call.handle.command(Command::End { summarize: true }).await;
    let (_, _, call) = call.stopped().await;
    assert!(call.handle.stats().close_codes.contains(&Some(4408)), "{:?}", call.handle.stats());
}

fn valkey_up() -> bool {
    std::net::TcpStream::connect_timeout(&"127.0.0.1:6379".parse().unwrap(), Duration::from_millis(300))
        .is_ok()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_gateway_restart_mid_call_resumes_the_session() {
    if !valkey_up() {
        eprintln!("skipped: no Valkey on localhost:6379 (run `docker compose up -d`)");
        return;
    }
    let valkey = "redis://127.0.0.1:6379/15";
    let port = free_port();
    let mut gw = Gateway::start(port, &[TOKEN], Some(valkey));
    let mut call = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid, _) = call.live().await;
    call.say("Tell me about a time you scaled a system?");
    let (q1, _) = call.question().await;
    call.answer_done(q1, Pass::Fast).await;

    // The gateway dies; the interviewer asks while it is down. The question waits in the
    // ring, and the client keeps retrying on its backoff.
    gw.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    call.say("How would you shard the ledger table?");
    tokio::time::sleep(Duration::from_secs(2)).await;
    let _gw = Gateway::start(port, &[TOKEN], Some(valkey));

    let (sid2, resumed) = call.live().await;
    assert_eq!((sid2, resumed), (sid, true));
    let (q2, text) = call.question().await;
    assert_eq!(text, "How would you shard the ledger table?");
    call.answer_done(q2, Pass::Fast).await;
    call.handle.command(Command::End { summarize: true }).await;
    let (reason, _, call) = call.stopped().await;
    assert_eq!(reason, StopReason::Ended);
    let seqs: Vec<u64> = call.server_messages().iter().map(|m| m.seq()).collect();
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>(), "no gap or repeat across the restart");
}

/// A guest seat (ARCHITECTURE.md, "Guest seats"): the offline gateway admits the guest on the
/// call; the guest's client follows it from `/v1/seat`, sends a note only the host gets, and
/// stops when the call ends. The host's connection is never touched.
#[tokio::test(flavor = "multi_thread")]
async fn a_guest_follows_the_call_and_sends_the_host_a_note() {
    use copilot_client::engine::UiEvent;
    use copilot_client::net::seat::{self, SeatParams};

    const GUEST: &str = "guest-token-0123456789";
    let seat_id = Uuid::now_v7();
    let gw =
        Gateway::start_with(0, &[TOKEN], None, &["--guest-token", GUEST, "--seat", &seat_id.to_string()]);
    let mut call = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid, _) = call.live().await;
    call.say("Tell me about a time you scaled a system?");
    let (q1, _) = call.question().await;
    call.server("the first answer", |m| matches!(m, ServerMessage::AnswerDone(d) if d.question_id == q1))
        .await;

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<UiEvent>();
    let sink: copilot_client::engine::EventSink = Arc::new(move |e| {
        let _ = tx.send(e);
    });
    let params = SeatParams {
        url: gw.url().replace("/v1/session", "/v1/seat"),
        session_id: sid,
        seat_id,
        client_version: "test".into(),
    };
    let (guest, task) = seat::spawn(params, tokens(GUEST), sink);
    let mut seen: Vec<String> = Vec::new();
    let mut next = async |what: &str, pick: &dyn Fn(&UiEvent) -> bool| -> UiEvent {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            match tokio::time::timeout_at(deadline, rx.recv()).await {
                Ok(Some(e)) => {
                    seen.push(format!("{e:?}").chars().take(80).collect());
                    if pick(&e) {
                        return e;
                    }
                }
                _ => panic!("guest: no {what}; saw {seen:#?}"),
            }
        }
    };
    next("live", &|e| matches!(e, UiEvent::Connection { state: ConnectionState::Live { .. } })).await;
    let snap =
        next("the snapshot", &|e| matches!(e, UiEvent::Server { message: ServerMessage::SeatSnapshot(_) }))
            .await;
    let UiEvent::Server { message: ServerMessage::SeatSnapshot(snap) } = snap else { unreachable!() };
    assert!(
        snap.messages.iter().any(|m| m.get("question_id").and_then(|v| v.as_str()) == Some(&q1.to_string()))
    );

    // Live: the next question reaches the guest too.
    call.say("What would you do differently next time?");
    let (q2, _) = call.question().await;
    next("the live question", &|e| {
        matches!(e, UiEvent::Server { message: ServerMessage::QuestionDetected(q) } if q.question_id == q2)
    })
    .await;

    // A note: the host gets it; the guest gets the result.
    let command_id = guest.note("Mention the latency cut".into());
    let note = call.server("the note", |m| matches!(m, ServerMessage::SeatNote(_))).await;
    let ServerMessage::SeatNote(note) = note else { unreachable!() };
    assert_eq!((note.text.as_str(), note.note_id), ("Mention the latency cut", command_id));
    next("the note's result", &|e| {
        matches!(e, UiEvent::Server { message: ServerMessage::SeatCommandResult(r) } if r.command_id == command_id)
    })
    .await;

    // The call ends: the guest stops, as ended.
    call.handle.command(Command::End { summarize: true }).await;
    let reason = tokio::time::timeout(Duration::from_secs(15), task).await.expect("the seat stops").unwrap();
    assert_eq!(reason, StopReason::Ended);
}

#[tokio::test(flavor = "multi_thread")]
async fn language_commands_are_acknowledged_and_resume_keeps_the_same_call() {
    let gw = Gateway::start(0, &[TOKEN], None);
    let mut call = Call::start(&gw.url(), tokens(TOKEN), None);
    let (sid, _) = call.live().await;
    for (language, rejected) in [("xx", true), ("en", false)] {
        let request_id = Uuid::now_v7();
        call.handle
            .send(ClientMessage::SessionSetLanguage(copilot_client::protocol::SessionSetLanguage {
                spoken_language: language.into(),
                request_id,
            }))
            .await;
        let event = call.server("language confirmation", |message| {
            matches!(message, ServerMessage::SessionLanguage(m) if m.request_id == Some(request_id))
        }).await;
        let ServerMessage::SessionLanguage(ack) = event else { unreachable!() };
        assert_eq!(ack.spoken_language, "en");
        assert_eq!(ack.error.is_some(), rejected);
    }
    assert!(call.server_messages().iter().any(|message| {
        matches!(message, ServerMessage::SessionReady(r) if r.language_switching == Some(true) && r.spoken_language.as_deref() == Some("en"))
    }));
    call.handle.command(Command::DropConnection).await;
    assert_eq!(call.live().await, (sid, true));
    let restored = call
        .server(
            "resumed language",
            |message| matches!(message, ServerMessage::SessionLanguage(m) if m.request_id.is_none()),
        )
        .await;
    let ServerMessage::SessionLanguage(language) = restored else { unreachable!() };
    assert_eq!(language.spoken_language, "en");
    call.say("How would you shard a database?");
    let (question, _) = call.question().await;
    call.answer_done(question, Pass::Fast).await;
    call.handle.command(Command::End { summarize: false }).await;
    assert_eq!(call.stopped().await.0, StopReason::Ended);
}
