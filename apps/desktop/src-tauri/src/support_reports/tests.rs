use super::{journal::Reports, model::*, *};
use serde_json::json;
use tempfile::tempdir;

#[test]
fn retries_keep_exact_snapshot_and_do_not_consume_new_events() {
    let dir = tempdir().unwrap();
    let reports = Reports::new(dir.path());
    reports.bind(Some(3), "local origin", Some("fake login secret"));
    let a = reports.scoped(3).unwrap();
    reports.recorder().code(Code::Session(Session::StartFailed));
    let sent = a.prepare("0.4.14".into()).unwrap();
    let bytes = serde_json::to_value(&sent).unwrap();
    assert_eq!(bytes["events"][0]["code"], "start_failed");
    reports.recorder().code(Code::Network(Network::Reconnecting));
    let another = Reports::new(dir.path());
    another.bind(Some(9), "local origin", Some("fake login secret"));
    let restored = another.scoped(9).unwrap();
    assert_eq!(bytes, serde_json::to_value(restored.prepare("0.4.15".into()).unwrap()).unwrap());
    restored.acknowledge(Uuid::new_v4()).unwrap();
    assert_eq!(restored.prepare("0.4.15".into()).unwrap().submission_id, sent.submission_id);
    restored.acknowledge(sent.submission_id).unwrap();
    let next = restored.prepare("0.4.15".into()).unwrap();
    assert_ne!(next.submission_id, sent.submission_id);
    assert_eq!(serde_json::to_value(next).unwrap()["events"][0]["code"], "reconnecting");
}

#[test]
fn ring_rotates_and_in_flight_handles_cannot_cross_accounts() {
    let dir = tempdir().unwrap();
    let reports = Reports::new(dir.path());
    reports.bind(Some(10), "local origin", Some("first person"));
    let old = reports.recorder_for_revision(10);
    for line in 1..=40 {
        old.event(Event::ui(Ui::RenderError, "main", Some(line), None, None));
    }
    let a = reports.scoped(10).unwrap();
    reports.bind(None, "", None);
    assert!(reports.scoped(10).is_none());
    reports.recorder().code(Code::Network(Network::RequestFailed));
    reports.bind(Some(12), "local origin", Some("second person"));
    // A pending command can finish with its original recorder. Looking one up after
    // the account switch must not attribute a failure to either login.
    old.code(Code::Project(Project::FolderDenied));
    reports.recorder_for_revision(10).code(Code::Project(Project::StorageUnavailable));
    let b = reports.scoped(12).unwrap();
    let clean = b.prepare("0.4.14".into()).unwrap();
    assert!(clean.events.iter().all(|e| matches!(e.code, Code::Audio(Audio::StateSnapshot))));
    let events = a.prepare("0.4.14".into()).unwrap().events;
    assert!(events.len() <= MAX_EVENTS);
    assert!(events[0].line.unwrap() > 1);
    assert!(events.iter().any(|e| matches!(e.code, Code::Project(Project::FolderDenied))));
    assert!(!events.iter().any(|e| matches!(e.code, Code::Project(Project::StorageUnavailable))));
    for file in std::fs::read_dir(dir.path()).unwrap() {
        let file = file.unwrap();
        assert_eq!(file.file_name().len(), 64 + 5);
        let raw = std::fs::read_to_string(file.path()).unwrap();
        assert!(!raw.contains("person") && !raw.contains("local origin"));
    }
}

#[test]
fn wire_contains_allowlisted_metadata_and_no_renderer_strings() {
    let mut event = Event::ui(
        Ui::WindowError,
        "private window title",
        Some(42),
        Some(1_000_001),
        Some(ExceptionClass::TypeError),
    );
    let serialized = serde_json::to_value(&event).unwrap();
    assert_eq!(serialized["surface"], "other");
    assert_eq!(serialized["line"], 42);
    assert!(serialized.get("column").is_none());
    assert_eq!(serialized["exception_class"], "TypeError");
    assert!(serde_json::from_value::<ExceptionClass>(json!("private credentials")).is_err());
    let mut forged = serialized;
    forged["token"] = json!("secret");
    event = serde_json::from_value(forged).unwrap();
    let mut audio = Event::new(Code::Audio(Audio::StreamStartFailed));
    audio.native_domain = Some(Domain::Screencapturekit);
    audio.native_code = Some(-3801);
    audio.mic_authorization = Some(Mic::Granted);
    audio.screen_preflight = Some(false);
    let snapshot = Snapshot {
        schema_version: 1,
        submission_id: Uuid::new_v4(),
        platform: Platform::Macos,
        app_version: "0.4.14".into(),
        arch: Arch::Aarch64,
        os_version: Some("14.1.2".into()),
        signing: Some(Signing::AdHoc),
        events: vec![
            audio,
            event,
            Event::new(Code::Project(Project::StorageUnavailable)),
            Event::new(Code::Project(Project::FolderDenied)),
            Event::new(Code::Project(Project::FolderUnavailable)),
            Event::new(Code::Project(Project::NoReadableText)),
            Event::new(Code::Project(Project::ScanInterrupted)),
            Event::new(Code::Agent(Agent::LaunchOptionRejected)),
        ],
    };
    assert!(snapshot.validate());
    let bytes = serde_json::to_vec(&snapshot).unwrap();
    let text = std::str::from_utf8(&bytes).unwrap();
    assert!(!text.contains("secret") && !text.contains("private") && !text.contains("token"));
    assert!(text.contains("stream_start_failed") && text.contains("screencapturekit"));
    let serialized = serde_json::to_value(&snapshot).unwrap();
    let project_events = &serialized["events"].as_array().unwrap()[2..];
    for (event, code) in project_events.iter().zip([
        "storage_unavailable",
        "folder_denied",
        "folder_unavailable",
        "no_readable_text",
        "scan_interrupted",
    ]) {
        assert_eq!(event["component"], "project");
        assert_eq!(event["code"], code);
        assert!(event["at"].is_string());
        assert_eq!(event.as_object().unwrap().len(), 3);
    }
    let launch_rejection = snapshot.events.last().unwrap();
    assert_eq!(
        serialized["events"].as_array().unwrap().last().unwrap(),
        &json!({ "component": "agent", "code": "launch_option_rejected", "at": launch_rejection.at })
    );
    assert!(bytes.len() < 12 * 1024);
    println!("SUPPORT_WIRE_FIXTURE={text}");
}

#[test]
fn invalid_local_snapshot_cannot_be_uploaded_as_freeform_metadata() {
    let mut snapshot = Snapshot::new("0.4.14".into(), vec![]);
    snapshot.os_version = Some("private hostname".into());
    assert!(!snapshot.validate());
    snapshot.os_version = None;
    snapshot.app_version = "0.4.14-token123".into();
    assert!(!snapshot.validate());
    snapshot.app_version = "0.0.0-ci".into();
    assert!(snapshot.validate());
}

#[test]
fn panic_and_rotated_login_survive_restart_without_carrying_panic_text() {
    let dir = tempdir().unwrap();
    let reports = Reports::new(dir.path());
    let first = "a".repeat(64);
    let next = "b".repeat(64);
    reports.bind(Some(1), "origin", Some(&first));
    reports.try_panic();
    reports.rotate(&first, &next);
    drop(reports);
    let fresh = Reports::new(dir.path());
    fresh.bind(Some(0), "origin", Some(&next));
    let snapshot = fresh.scoped(0).unwrap().prepare("0.4.14".into()).unwrap();
    let json = serde_json::to_value(snapshot).unwrap();
    let event = json["events"][0].as_object().unwrap();
    assert_eq!(event["component"], "runtime");
    assert_eq!(event["code"], "panic");
    assert_eq!(event.len(), 3);
}
