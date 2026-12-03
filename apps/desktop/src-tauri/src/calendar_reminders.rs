use serde::{Deserialize, Serialize};
use tauri::{AppHandle, WebviewWindow};

use crate::Res;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Setup,
    Start,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct Reminder {
    key: String,
    fire_at_ms: i64,
    minutes_before: u8,
    expires_at_ms: i64,
    action: Action,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReminderAction {
    event_key: String,
    start_ms: i64,
    action: Action,
}

#[tauri::command]
pub(crate) fn take_calendar_reminder_action(
    window: WebviewWindow,
    account_scope: String,
) -> Res<Option<ReminderAction>> {
    if window.label() != "main" {
        return Err("Open reminder actions from the main workspace.".into());
    }
    #[cfg(windows)]
    {
        use tauri::Manager;
        native::take(window.app_handle(), &account_scope)
    }
    #[cfg(not(windows))]
    {
        let _ = account_scope;
        Ok(None)
    }
}

pub(crate) fn handle_launch(_app: &AppHandle, _args: &[String]) {
    #[cfg(windows)]
    if let [_, flag, url] = _args
        && flag == "--calendar-reminder"
        && let Some(token) = actions::activation_token(url)
        && let Err(error) = native::activate(_app, token)
    {
        tracing::warn!("Calendar reminder action: {error}");
    }
}

#[tauri::command]
pub(crate) async fn sync_calendar_interview_reminders(
    window: WebviewWindow,
    reminders: Vec<Reminder>,
    account_scope: String,
) -> Res<()> {
    if window.label() != "main" {
        return Err("Manage calendar reminders from the main workspace.".into());
    }
    #[cfg(windows)]
    {
        use tauri::Manager;
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || native::sync(&app, reminders, account_scope))
            .await
            .map_err(|_| "Windows calendar reminders are unavailable.".to_owned())?
    }
    #[cfg(not(windows))]
    {
        let _ = (reminders, account_scope);
        Ok(())
    }
}

pub(crate) fn clear(_app: &AppHandle) {
    #[cfg(windows)]
    if let Err(error) = native::clear(_app) {
        tracing::warn!("Calendar reminders: {error}");
    }
}

/// Covers tray changes while the workspace is hidden, and stale notifications on signed-out launch.
pub(crate) fn setup(_app: &AppHandle) {
    #[cfg(windows)]
    {
        use tauri::Manager;
        _app.manage(native::Queue::default());
        handle_launch(_app, &std::env::args().collect::<Vec<_>>());
        let app = _app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = native::clear_if_inactive(&app) {
                tracing::warn!("Calendar reminders: {error}");
            }
        });
    }
}

#[cfg(windows)]
pub(crate) use native::{clear_feedback, show_feedback};

#[cfg(windows)]
#[path = "calendar_reminder_actions.rs"]
mod actions;

#[cfg(windows)]
mod native {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    use tauri::{AppHandle, Emitter, Manager};
    use uuid::Uuid;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{DateTime, IReference, PropertyValue};
    use windows::UI::Notifications::{
        NotificationSetting, ScheduledToastNotification, ToastNotification, ToastNotificationManager,
        ToastNotifier,
    };
    use windows::Win32::Foundation::{E_INVALIDARG, ERROR_NOT_FOUND};
    use windows::Win32::System::Com::{CO_MTA_USAGE_COOKIE, CoDecrementMTAUsage, CoIncrementMTAUsage};
    use windows::core::{HRESULT, HSTRING, Interface};

    use super::{
        Reminder, ReminderAction,
        actions::{self, Tickets},
    };
    use crate::{AppState, Environment, Res, background};

    const GROUP: &str = "coruby-interview";
    const WINDOWS_LIMIT: usize = 4096;
    const WINDOWS_EPOCH_MS: i64 = 11_644_473_600_000;
    // windows-rs caches activation factories across reconciliations. The implicit MTA must live
    // as long as those calls do, including when Tauri dispatches them on different worker threads.
    struct MtaLease(CO_MTA_USAGE_COOKIE);
    // The Windows MTA usage cookie is process-wide and may be released on a different thread.
    unsafe impl Send for MtaLease {}
    impl MtaLease {
        fn acquire() -> windows::core::Result<Self> {
            unsafe { CoIncrementMTAUsage().map(Self) }
        }
    }
    impl Drop for MtaLease {
        fn drop(&mut self) {
            let _ = unsafe { CoDecrementMTAUsage(self.0) };
        }
    }

    #[derive(Default)]
    pub(super) struct Queue {
        lease: Mutex<Option<MtaLease>>,
        pending: Mutex<Option<(u64, ReminderAction)>>,
    }
    impl Queue {
        fn update(&self, apply: impl FnOnce() -> Res<()>) -> Res<()> {
            let mut lease = self.lease.lock().map_err(|_| "Calendar reminders are unavailable.")?;
            if lease.is_none() {
                *lease = Some(MtaLease::acquire().map_err(|e| e.to_string())?);
            }
            apply()
        }
    }

    type Plan = BTreeMap<String, Reminder>;

    fn desired(reminders: Vec<Reminder>, now: i64) -> Res<Plan> {
        let mut result = Plan::new();
        for reminder in reminders {
            if reminder.fire_at_ms <= now {
                continue;
            }
            let Some((key, lead)) = reminder.key.rsplit_once('-') else {
                return Err("Invalid calendar reminder.".into());
            };
            let next_reminder = reminder.fire_at_ms.saturating_add(300_000);
            let valid_expiry = match reminder.minutes_before {
                5 => reminder.expires_at_ms > next_reminder,
                10 | 15 => reminder.expires_at_ms == next_reminder,
                _ => false,
            };
            if key.len() != 64
                || !key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || lead != reminder.minutes_before.to_string()
                || !valid_expiry
                || windows_time(reminder.fire_at_ms.saturating_add(900_000)).is_none()
                || windows_time(reminder.expires_at_ms).is_none()
            {
                return Err("Invalid calendar reminder.".into());
            }
            result.insert(reminder.key.clone(), reminder);
        }
        if result.len() > WINDOWS_LIMIT {
            let mut items: Vec<_> = result.into_iter().collect();
            items.sort_unstable_by(|a, b| a.1.fire_at_ms.cmp(&b.1.fire_at_ms).then_with(|| a.0.cmp(&b.0)));
            return Ok(items.into_iter().take(WINDOWS_LIMIT).collect());
        }
        Ok(result)
    }

    fn windows_time(ms: i64) -> Option<DateTime> {
        Some(DateTime { UniversalTime: ms.checked_add(WINDOWS_EPOCH_MS)?.checked_mul(10_000)? })
    }

    fn now_ms() -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
    }

    fn expiration(ms: i64) -> windows::core::Result<IReference<DateTime>> {
        PropertyValue::CreateDateTime(windows_time(ms).expect("validated expiration time"))?.cast()
    }

    fn can_schedule(notifier: &ToastNotifier, app_id: &HSTRING) -> windows::core::Result<bool> {
        match notifier.Setting() {
            Ok(setting) => return Ok(setting == NotificationSetting::Enabled),
            Err(e) if e.code() != HRESULT::from_win32(ERROR_NOT_FOUND.0) => return Err(e),
            _ => {}
        }
        // A fresh unpackaged Win32 sender must show one notification before Windows delivers
        // scheduled toasts. As in the Windows Community Toolkit, suppress, expire and remove it.
        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from(
            r#"<toast><visual><binding template="ToastGeneric"><text>Calendar reminders</text></binding></visual><audio silent="true"/></toast>"#,
        ))?;
        let seed = ToastNotification::CreateToastNotification(&xml)?;
        let tag = HSTRING::from("reminder-init");
        let group = HSTRING::from("coruby-init");
        seed.SetGroup(&group)?;
        seed.SetTag(&tag)?;
        seed.SetSuppressPopup(true)?;
        seed.SetExpirationTime(&expiration(now_ms() + 15_000)?)?;
        notifier.Show(&seed)?;
        ToastNotificationManager::History()?.RemoveGroupedTagWithId(&tag, &group, app_id)?;
        Ok(notifier.Setting()? == NotificationSetting::Enabled)
    }

    fn expired_trigger(error: &windows::core::Error, fire_at: i64, now: i64) -> bool {
        error.code() == E_INVALIDARG && fire_at <= now
    }

    fn reconcile(app_id: &str, group: &str, mut wanted: Tickets, clear_history: bool) -> Res<()> {
        let mut disabled = false;
        let update = || -> windows::core::Result<()> {
            // The Tauri-installed Start Menu shortcut has this explicit AppUserModelID.
            let app_id = HSTRING::from(app_id);
            let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id)?;
            if !wanted.is_empty() && !can_schedule(&notifier, &app_id)? {
                disabled = true;
                wanted.clear();
            }
            let scheduled = notifier.GetScheduledToastNotifications()?;
            let group = HSTRING::from(group);
            for index in 0..scheduled.Size()? {
                let item = scheduled.GetAt(index)?;
                if item.Group()? != group {
                    continue;
                }
                let tag = item.Tag()?.to_string();
                let delivery = item.DeliveryTime()?;
                if wanted.get(&tag).and_then(|t| windows_time(t.reminder.fire_at_ms)) == Some(delivery) {
                    wanted.remove(&tag);
                } else {
                    notifier.RemoveFromSchedule(&item)?;
                }
            }
            if clear_history {
                ToastNotificationManager::History()?.RemoveGroupWithId(&group, &app_id)?;
            }
            for (tag, ticket) in wanted {
                let fire_at = ticket.reminder.fire_at_ms;
                if fire_at <= now_ms() {
                    continue;
                }
                let xml = XmlDocument::new()?;
                xml.LoadXml(&HSTRING::from(ticket.xml()))?;
                let toast = match ScheduledToastNotification::CreateScheduledToastNotification(
                    &xml,
                    windows_time(fire_at).expect("validated delivery time"),
                ) {
                    Ok(toast) => toast,
                    Err(error) if expired_trigger(&error, fire_at, now_ms()) => continue,
                    Err(error) => return Err(error),
                };
                toast.SetGroup(&group)?;
                toast.SetTag(&HSTRING::from(tag))?;
                toast.SetExpirationTime(&expiration(ticket.reminder.expires_at_ms)?)?;
                // Windows delivers scheduled toasts even after the app exits and applies the
                // user's system notification / Do Not Disturb settings at delivery time.
                if let Err(error) = notifier.AddToSchedule(&toast)
                    && !expired_trigger(&error, fire_at, now_ms())
                {
                    return Err(error);
                }
            }
            Ok(())
        };
        update().map_err(|e| format!("Windows could not update calendar reminders ({:#x}).", e.code().0))?;
        if disabled {
            return Err("Enable notifications for CoRuby in Windows Settings.".into());
        }
        Ok(())
    }

    const FEEDBACK_GROUP: &str = "coruby-feedback";

    pub(crate) fn show_feedback(
        app: &AppHandle,
        xml: &str,
        tag: &str,
        expires: i64,
        current: impl FnOnce() -> bool,
    ) -> Res<()> {
        app.state::<Queue>().update(|| {
            if !current() {
                return Ok(());
            }
            let show = || -> windows::core::Result<()> {
                let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
                    &app.config().identifier,
                ))?;
                let document = XmlDocument::new()?;
                document.LoadXml(&HSTRING::from(xml))?;
                let toast = ToastNotification::CreateToastNotification(&document)?;
                toast.SetGroup(&HSTRING::from(FEEDBACK_GROUP))?;
                toast.SetTag(&HSTRING::from(tag))?;
                toast.SetExpirationTime(&expiration(expires)?)?;
                notifier.Show(&toast)
            };
            show().map_err(|e| format!("Windows could not show session feedback ({:#x}).", e.code().0))
        })
    }

    pub(crate) fn clear_feedback(app: &AppHandle) -> Res<()> {
        app.state::<Queue>().update(|| {
            ToastNotificationManager::History()
                .and_then(|history| {
                    history.RemoveGroupWithId(
                        &HSTRING::from(FEEDBACK_GROUP),
                        &HSTRING::from(&app.config().identifier),
                    )
                })
                .map_err(|e| e.to_string())
        })
    }

    fn active_scope(app: &AppHandle) -> Option<u64> {
        let state = app.state::<AppState>();
        if background::suggestions_paused(app) {
            return None;
        }
        state.startup_credits.with_login(|scope| {
            let revision = scope?;
            let environment = state.settings.lock().unwrap().environment;
            let signed_in = match environment {
                Environment::Local => state.dev_tokens.is_set(),
                Environment::Cloud => state.signed_in().is_some(),
            };
            signed_in.then_some(revision)
        })
    }

    #[derive(Debug, PartialEq)]
    enum ScheduleChange {
        Clear,
        Keep,
        Replace,
    }

    impl ScheduleChange {
        fn for_request(active: Option<u64>, requested: u64) -> Self {
            match active {
                None => Self::Clear,
                Some(current) if current == requested => Self::Replace,
                Some(_) => Self::Keep,
            }
        }
    }

    fn store_path(app: &AppHandle) -> Res<PathBuf> {
        app.path()
            .app_local_data_dir()
            .map(|dir| dir.join("calendar-reminder-actions.json"))
            .map_err(|_| "CoRuby could not access reminder actions.".into())
    }

    fn owner(app: &AppHandle) -> Res<String> {
        use copilot_client::auth::TokenProvider;
        use sha2::{Digest, Sha256};
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap().clone();
        let api = settings.active_urls().1;
        match settings.environment {
            Environment::Local => state.dev_tokens.stored_login_id(),
            Environment::Cloud => state.signed_in().map(|(who, provider, _)| {
                format!("{:x}", Sha256::digest(format!("{api}\\n{provider}\\n{who}").as_bytes()))
            }),
        }
        .ok_or_else(|| "Sign in to manage meeting reminders.".into())
    }

    pub(super) fn activate(app: &AppHandle, token: Uuid) -> Res<()> {
        let Some(queue) = app.try_state::<Queue>() else { return Ok(()) };
        queue.update(|| {
            let Some(scope) = active_scope(app) else { return Ok(()) };
            let path = store_path(app)?;
            let owner = owner(app)?;
            let mut tickets = actions::read(&path, &owner)?;
            let Some(action) = actions::consume(&mut tickets, token, now_ms()) else { return Ok(()) };
            actions::save(&path, &owner, &tickets)?;
            *queue.pending.lock().map_err(|_| "Reminder unavailable.")? = Some((scope, action));
            app.emit_to("main", "copilot://calendar-reminder-action", ()).map_err(|e| e.to_string())
        })
    }

    pub(super) fn take(app: &AppHandle, requested: &str) -> Res<Option<ReminderAction>> {
        let requested: u64 = requested.parse().map_err(|_| "Invalid account scope.")?;
        if active_scope(app) != Some(requested) {
            return Ok(None);
        }
        let queue = app.state::<Queue>();
        let mut pending = queue.pending.lock().map_err(|_| "Reminder unavailable.")?;
        if pending.as_ref().is_some_and(|(scope, _)| *scope == requested) {
            return Ok(pending.take().map(|(_, action)| action));
        }
        Ok(None)
    }

    fn remove_all(app: &AppHandle) -> Res<()> {
        *app.state::<Queue>().pending.lock().map_err(|_| "Reminder unavailable.")? = None;
        let erased = actions::save(&store_path(app)?, "", &Tickets::new());
        reconcile(&app.config().identifier, GROUP, Tickets::new(), true).and(erased)
    }

    pub(super) fn sync(app: &AppHandle, reminders: Vec<Reminder>, account_scope: String) -> Res<()> {
        let requested = account_scope.parse::<u64>().map_err(|_| "Invalid account scope.")?;
        let app_id = &app.config().identifier;
        app.state::<Queue>().update(|| match ScheduleChange::for_request(active_scope(app), requested) {
            ScheduleChange::Clear => remove_all(app),
            ScheduleChange::Keep => Ok(()),
            ScheduleChange::Replace => {
                let now = now_ms();
                let plan = desired(reminders, now)?;
                let path = store_path(app)?;
                let owner = owner(app)?;
                let previous = actions::read(&path, &owner)?;
                let (saved, schedule) = actions::bind(&previous, plan, now);
                if saved != previous {
                    actions::save(&path, &owner, &saved)?;
                }
                reconcile(app_id, GROUP, schedule, false)
            }
        })
    }

    pub(super) fn clear(app: &AppHandle) -> Res<()> {
        app.state::<Queue>().update(|| remove_all(app))
    }

    pub(super) fn clear_if_inactive(app: &AppHandle) -> Res<()> {
        app.state::<Queue>().update(|| {
            if active_scope(app).is_none() {
                remove_all(app)?;
            }
            Ok(())
        })
    }

    #[cfg(test)]
    mod tests {
        use super::super::Action;
        use super::*;
        use sha2::{Digest, Sha256};

        fn reminder(key: &str, fire_at_ms: i64, minutes_before: u8) -> Reminder {
            Reminder {
                key: format!("{:x}-{minutes_before}", Sha256::digest(key)),
                fire_at_ms,
                minutes_before,
                expires_at_ms: fire_at_ms.saturating_add(if minutes_before == 5 {
                    3_900_000
                } else {
                    300_000
                }),
                action: Action::Setup,
            }
        }

        #[test]
        fn account_and_lead_are_isolated_without_persisting_event_identifiers() {
            let input = vec![
                reminder("one/private@example.test", 2000, 10),
                reminder("one/private@example.test", 2000, 10),
                reminder("two/private@example.test", 2000, 10),
                reminder("one/private@example.test", 1000, 15),
                reminder("past", 900, 5),
            ];
            let schedule = desired(input, 900).unwrap();
            assert_eq!(schedule.len(), 3);
            let (saved, issued) = actions::bind(&Tickets::new(), schedule.clone(), 900);
            assert!(issued.keys().all(|key| key.len() <= 16 && !key.contains('@')));
            let moved = desired(vec![reminder("one/private@example.test", 3000, 10)], 900).unwrap();
            assert_eq!(schedule[moved.keys().next().unwrap()].fire_at_ms, 2000);
            let (_, replacement) = actions::bind(&saved, moved, 900);
            assert!(replacement.keys().all(|key| !issued.contains_key(key)));
        }

        #[test]
        fn windows_actions_survive_restart_and_match_the_account_time_and_current_intent() {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("actions.json");
            let mut event = reminder("meeting", 3000, 5);
            let setup = desired(vec![event.clone()], 0).unwrap();
            let (saved, scheduled) = actions::bind(&Tickets::new(), setup.clone(), 0);
            let ticket = scheduled.values().next().unwrap();
            assert!(ticket.xml().contains("Please set up this session."));
            assert!(ticket.xml().contains("Set up session"));
            assert!(!ticket.xml().contains(&event.key));
            actions::save(&path, "owner", &saved).unwrap();
            assert!(actions::read(&path, "different").unwrap().is_empty());
            let loaded = actions::read(&path, "owner").unwrap();
            assert_eq!(actions::bind(&loaded, setup, 0).1.keys().next(), scheduled.keys().next());
            event.action = Action::Start;
            let (mut ready, changed) = actions::bind(&loaded, desired(vec![event.clone()], 0).unwrap(), 0);
            let start = changed.values().next().unwrap();
            assert!(start.xml().contains("Start session"));
            assert!(!start.xml().contains("Set up session"));
            let uri = format!("{}{}", actions::URI_ROOT, start.token);
            assert_eq!(actions::activation_token(&uri), Some(start.token));
            assert!(actions::activation_token(&format!("{uri}?action=start")).is_none());
            assert!(actions::consume(&mut ready, ticket.token, 3000).is_none());
            assert!(actions::consume(&mut ready, start.token, 2999).is_none());
            assert!(actions::consume(&mut ready, start.token, event.expires_at_ms + 1).is_none());
            let (mut delivered, _) = actions::bind(&ready, Plan::new(), 303001);
            let intent = actions::consume(&mut delivered, start.token, 303001).unwrap();
            assert_eq!(intent.event_key, event.key.split('-').next().unwrap());
            assert_eq!(intent.start_ms, 303000);
            assert_eq!(intent.action, Action::Start);
            actions::save(&path, "owner", &delivered).unwrap();
            assert!(
                actions::consume(&mut actions::read(&path, "owner").unwrap(), start.token, 3501).is_none()
            );
        }

        #[test]
        fn invalid_or_overflowing_windows_dates_do_not_replace_pending_reminders() {
            assert!(desired(vec![reminder("a", 2000, 6)], 1000).is_err());
            assert!(desired(vec![reminder("a", i64::MAX, 5)], 1000).is_err());
            assert_eq!(windows_time(0).unwrap().UniversalTime, 116_444_736_000_000_000);
        }

        #[test]
        fn a_deadline_crossed_during_scheduling_does_not_hide_other_errors() {
            let late = windows::core::Error::from_hresult(E_INVALIDARG);
            assert!(expired_trigger(&late, 2000, 2001));
            assert!(!expired_trigger(&late, 2000, 1999));
            let denied = windows::core::Error::from_hresult(windows::Win32::Foundation::E_ACCESSDENIED);
            assert!(!expired_trigger(&denied, 2000, 2001));
        }

        #[test]
        fn sign_in_changes_clear_old_reminders_and_late_updates_preserve_the_new_schedule() {
            use crate::startup_credits::StartupCredits;
            use copilot_client::auth::MemorySecretStore;
            let login = StartupCredits::default();
            let old = login.active_revision().unwrap();
            assert_eq!(ScheduleChange::for_request(Some(old), old), ScheduleChange::Replace);
            login.begin_change(&MemorySecretStore::default());
            assert_eq!(ScheduleChange::for_request(login.active_revision(), old), ScheduleChange::Clear);
            login.finish_change();
            let new = login.active_revision().unwrap();
            assert_eq!(ScheduleChange::for_request(Some(new), old), ScheduleChange::Keep);
            assert_eq!(ScheduleChange::for_request(Some(new), new), ScheduleChange::Replace);
            // While paused or signed out there is no active reminder scope.
            assert_eq!(ScheduleChange::for_request(None, new), ScheduleChange::Clear);
        }

        #[test]
        fn nearest_triggers_win_when_the_windows_queue_is_full() {
            let input = (0..=WINDOWS_LIMIT).map(|i| reminder(&i.to_string(), 1000 + i as i64, 5)).collect();
            let plan = desired(input, 0).unwrap();
            assert_eq!(plan.len(), WINDOWS_LIMIT);
            assert_eq!(plan.values().map(|r| r.fire_at_ms).max(), Some(999 + WINDOWS_LIMIT as i64));
        }

        #[test]
        #[ignore = "requires CoRuby's installed Windows Start Menu shortcut"]
        fn installed_windows_scheduler_reconciles_only_the_requested_group() {
            const APP_ID: &str = "com.copilot.desktop";
            let _lease = MtaLease::acquire().unwrap();
            struct TestGroup(String);
            impl Drop for TestGroup {
                fn drop(&mut self) {
                    let _ = reconcile(APP_ID, &self.0, Tickets::new(), true);
                }
            }
            fn entries(group: &TestGroup) -> Vec<(String, i64)> {
                let notifier =
                    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID)).unwrap();
                let list = notifier.GetScheduledToastNotifications().unwrap();
                (0..list.Size().unwrap())
                    .map(|i| list.GetAt(i).unwrap())
                    .filter(|item| item.Group().unwrap() == group.0.as_str())
                    .map(|item| (item.Tag().unwrap().to_string(), item.DeliveryTime().unwrap().UniversalTime))
                    .collect()
            }
            let managed = TestGroup(format!("ruby-test-{:x}", std::process::id()));
            let other = TestGroup(format!("ruby-keep-{:x}", std::process::id()));
            let future = now_ms() + 7 * 86_400_000;
            let (_, plan) = actions::bind(
                &Tickets::new(),
                desired(vec![reminder("sample", future, 5)], now_ms()).unwrap(),
                now_ms(),
            );
            let tag = plan.keys().next().unwrap().clone();
            reconcile(APP_ID, &other.0, plan.clone(), false).unwrap();
            reconcile(APP_ID, &managed.0, plan.clone(), false).unwrap();
            reconcile(APP_ID, &managed.0, plan, false).unwrap();
            assert_eq!(entries(&managed), [(tag.clone(), windows_time(future).unwrap().UniversalTime)]);
            let later = future + 3_600_000;
            let (_, moved) = actions::bind(
                &Tickets::new(),
                desired(vec![reminder("sample", later, 5)], now_ms()).unwrap(),
                now_ms(),
            );
            let moved_tag = moved.keys().next().unwrap().clone();
            reconcile(APP_ID, &managed.0, moved, false).unwrap();
            assert_eq!(entries(&managed), [(moved_tag, windows_time(later).unwrap().UniversalTime)]);
            reconcile(APP_ID, &managed.0, Tickets::new(), true).unwrap();
            assert!(entries(&managed).is_empty());
            assert_eq!(entries(&other).len(), 1);
        }
    }
}
