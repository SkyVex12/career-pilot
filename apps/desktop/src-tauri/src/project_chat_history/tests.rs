use super::*;

fn turn(at: u64) -> SavedTurn {
    let id = Uuid::now_v7();
    SavedTurn {
        connector_id: Uuid::now_v7(),
        turn_id: id,
        job_id: id,
        attempt: 0,
        revision: 1,
        writer: Uuid::now_v7(),
        started_at: at,
        source: Source::Meeting,
        agent: "Codex".into(),
        project: "Billing".into(),
        question: "When does validation happen?".into(),
        status: Status::Queued,
        answer: None,
        error: None,
        model: Some("test-model".into()),
        effort: Some("low".into()),
    }
}

#[test]
fn partials_and_retries_replace_one_turn_without_regression() {
    let profile = tempfile::tempdir().unwrap();
    let dir = profile.path();
    let session = Uuid::now_v7();
    let queued = turn(1000);
    assert!(save(dir, session, false, queued.clone()).unwrap());
    assert!(!save(dir, session, false, queued.clone()).unwrap());
    let mut partial = queued.clone();
    partial.revision += 1;
    partial.status = Status::Running;
    partial.answer = Some("First lines".into());
    assert!(save(dir, session, false, partial.clone()).unwrap());
    let shorter = SavedTurn { answer: Some("Fir".into()), revision: 8, ..partial.clone() };
    assert!(!save(dir, session, false, shorter).unwrap());
    assert!(!save(dir, session, false, queued.clone()).unwrap());
    let first_failure = SavedTurn {
        status: Status::Failed,
        error: Some("Network unavailable".into()),
        revision: 4,
        ..queued
    };
    assert!(save(dir, session, false, first_failure.clone()).unwrap());
    let rows = list(dir, session).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].answer.as_deref(), Some("First lines"));
    assert!(!save(dir, session, false, partial.clone()).unwrap());
    let retry = SavedTurn {
        attempt: 1,
        job_id: Uuid::now_v7(),
        revision: 1,
        status: Status::Completed,
        answer: Some("Final result".into()),
        started_at: 1010,
        error: None,
        ..partial
    };
    assert!(save(dir, session, false, retry).unwrap());
    assert!(!save(dir, session, false, first_failure).unwrap());
    let rows = list(dir, session).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].started_at, 1000);
    assert_eq!(rows[0].answer.as_deref(), Some("Final result"));
    assert_eq!(groups(dir).unwrap()[0].count, 1);
}

#[test]
fn group_index_keeps_standalone_meetings_recordings_and_profiles_separate() {
    let profile = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let dir = profile.path();
    let meeting = Uuid::now_v7();
    let standalone = Uuid::now_v7();
    let without_chat = Uuid::now_v7();
    fs::create_dir(dir.join(without_chat.to_string())).unwrap();
    assert!(groups(dir).unwrap().is_empty());
    assert!(list(dir, without_chat).unwrap().is_empty());
    assert!(!dir.join(without_chat.to_string()).join(MEETING).exists());
    save(dir, meeting, false, turn(2200)).unwrap();
    let mut first = turn(1200);
    first.question = "First question".into();
    save(dir, meeting, false, first).unwrap();
    save(dir, standalone, true, turn(1900)).unwrap();
    assert!(save(dir, meeting, true, turn(2300)).is_err());
    let groups = groups(dir).unwrap();
    assert_eq!(groups.len(), 2);
    let linked = groups.iter().find(|g| g.session_id == meeting).unwrap();
    assert!(!linked.standalone);
    assert_eq!((linked.started_at, linked.count, linked.question.as_str()), (1200, 2, "First question"));
    assert!(groups.iter().any(|g| g.session_id == standalone && g.standalone));
    assert_eq!(list(dir, meeting).unwrap()[0].started_at, 1200);
    assert!(list(other.path(), meeting).unwrap().is_empty());
}

#[test]
fn deleting_clears_text_and_prevents_a_late_flush_from_resurrecting_it() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = tmp.path();
    let id = Uuid::now_v7();
    let turn = turn(1000);
    save(profile, id, true, turn.clone()).unwrap();
    let group = profile.join(id.to_string()).join(STANDALONE);
    assert!(delete(profile, id).unwrap());
    assert!(list(profile, id).unwrap().is_empty());
    assert!(groups(profile).unwrap().is_empty());
    assert_eq!(fs::read_dir(&group).unwrap().count(), 1);
    let delayed = SavedTurn {
        revision: 9,
        status: Status::Completed,
        answer: Some("Do not restore".into()),
        ..turn.clone()
    };
    assert!(!save(profile, id, true, delayed).unwrap());
    let future = SavedTurn { started_at: cutoff(&group).unwrap() + 1, turn_id: Uuid::now_v7(), ..turn };
    assert!(save(profile, id, true, future).unwrap());
    assert_eq!(list(profile, id).unwrap().len(), 1);
}

#[test]
fn invalid_or_oversized_data_never_replaces_a_saved_question() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = tmp.path();
    let id = Uuid::now_v7();
    let initial = turn(1000);
    let huge = SavedTurn { answer: Some("x".repeat(16001)), status: Status::Completed, ..initial.clone() };
    assert!(save(profile, id, false, huge.clone()).is_err());
    assert!(!profile.join(id.to_string()).exists());
    save(profile, id, false, initial.clone()).unwrap();
    assert!(save(profile, id, false, huge).is_err());
    assert_eq!(list(profile, id).unwrap(), vec![initial]);
    let group = profile.join(id.to_string()).join(MEETING);
    let path = entries(&group).unwrap().remove(0).path;
    fs::write(&path, vec![0; MAX_BYTES as usize + 1]).unwrap();
    assert!(list(profile, id).is_err());
}

#[test]
fn account_purge_removes_chats_preferences_and_rejects_pending_writes() {
    let all = tempfile::tempdir().unwrap();
    let account = "a".repeat(64);
    let other = "b".repeat(64);
    let first_profile = all.path().join(&account).join("me");
    let second_profile = all.path().join(&other).join("me");
    fs::create_dir_all(&first_profile).unwrap();
    fs::create_dir_all(&second_profile).unwrap();
    let session = Uuid::now_v7();
    save(&first_profile, session, false, turn(10)).unwrap();
    set_preference(&first_profile, Destination::Server).unwrap();
    save(&second_profile, session, false, turn(10)).unwrap();
    let store = RecordingStore::default();
    let deleting = store.purge_account(all.path(), &account).unwrap();
    assert!(!first_profile.exists());
    assert!(
        store.with_history_folder(&first_profile, || save(&first_profile, session, false, turn(20))).is_err()
    );
    assert!(
        store
            .with_history_folder(&second_profile, || save(&second_profile, session, false, turn(20)))
            .unwrap()
    );
    assert_eq!(list(&second_profile, session).unwrap().len(), 2);
    drop(deleting);
    assert!(!all.path().join(account).exists());
}

#[test]
fn server_archiving_requires_an_explicit_profile_choice_and_never_migrates_existing_turns() {
    let profile = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let id = Uuid::now_v7();
    assert_eq!(preference(profile.path()).unwrap(), Destination::Local);
    assert_eq!(fs::read_dir(profile.path()).unwrap().count(), 0);
    save(profile.path(), id, false, turn(1000)).unwrap();
    assert!(set_preference(profile.path(), Destination::Server).unwrap());
    assert!(!set_preference(profile.path(), Destination::Server).unwrap());
    assert_eq!(preference(profile.path()).unwrap(), Destination::Server);
    assert_eq!(preference(other.path()).unwrap(), Destination::Local);
    assert_eq!(list(profile.path(), id).unwrap().len(), 1);
    assert!(set_preference(profile.path(), Destination::Local).unwrap());
    assert_eq!(groups(profile.path()).unwrap()[0].count, 1);
}
