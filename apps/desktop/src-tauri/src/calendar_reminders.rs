use serde::Deserialize;
use tauri::{AppHandle, WebviewWindow};

use crate::Res;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct Reminder {
    key: String,
    fire_at_ms: i64,
    minutes_before: u8,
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
mod native {
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    use tauri::{AppHandle, Manager};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{DateTime, IReference, PropertyValue};
    use windows::UI::Notifications::{
        NotificationSetting, ScheduledToastNotification, ToastNotification, ToastNotificationManager,
        ToastNotifier,
    };
    use windows::Win32::Foundation::{E_INVALIDARG, ERROR_NOT_FOUND};
    use windows::Win32::System::Com::{CO_MTA_USAGE_COOKIE, CoDecrementMTAUsage, CoIncrementMTAUsage};
    use windows::core::{HRESULT, HSTRING, Interface};

    use super::Reminder;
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
    pub(super) struct Queue(Mutex<Option<MtaLease>>);
    impl Queue {
        fn update(&self, apply: impl FnOnce() -> Res<()>) -> Res<()> {
            let mut lease = self.0.lock().map_err(|_| "Calendar reminders are unavailable.")?;
            if lease.is_none() {
                *lease = Some(MtaLease::acquire().map_err(|e| e.to_string())?);
            }
            apply()
        }
    }

    type Plan = BTreeMap<String, (i64, u8)>;

    fn desired(reminders: Vec<Reminder>, now: i64) -> Res<Plan> {
        let mut result = Plan::new();
        for reminder in reminders {
            if reminder.fire_at_ms <= now {
                continue;
            }
            if reminder.key.is_empty()
                || reminder.key.len() > 32_768
                || !matches!(reminder.minutes_before, 5 | 10 | 15)
                || windows_time(reminder.fire_at_ms.saturating_add(300_000)).is_none()
            {
                return Err("Invalid calendar reminder.".into());
            }
            // Windows stores only an opaque tag, its trigger time and the lead time. The account,
            // event identifiers, title, attendees and link never enter Windows notification storage.
            let hash = Sha256::new()
                .chain_update(reminder.key.as_bytes())
                .chain_update([reminder.minutes_before])
                .finalize();
            let tag = URL_SAFE_NO_PAD.encode(&hash[..11]);
            result.insert(tag, (reminder.fire_at_ms, reminder.minutes_before));
        }
        if result.len() > WINDOWS_LIMIT {
            let mut items: Vec<_> = result.into_iter().collect();
            // Keep the nearest reminders when a large calendar exceeds Windows' per-app limit.
            items.sort_unstable_by(|a, b| a.1.0.cmp(&b.1.0).then_with(|| a.0.cmp(&b.0)));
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

    fn reconcile(app_id: &str, group: &str, mut wanted: Plan, clear_history: bool) -> Res<()> {
        let update = || -> windows::core::Result<()> {
            // The Tauri-installed Start Menu shortcut has this explicit AppUserModelID.
            let app_id = HSTRING::from(app_id);
            let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id)?;
            if !wanted.is_empty() && !can_schedule(&notifier, &app_id)? {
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
                if wanted.get(&tag).and_then(|(ms, _)| windows_time(*ms)) == Some(delivery) {
                    wanted.remove(&tag);
                } else {
                    notifier.RemoveFromSchedule(&item)?;
                }
            }
            if clear_history {
                ToastNotificationManager::History()?.RemoveGroupWithId(&group, &app_id)?;
            }
            for (tag, (fire_at, minutes)) in wanted {
                if fire_at <= now_ms() {
                    continue;
                }
                let xml = XmlDocument::new()?;
                xml.LoadXml(&HSTRING::from(format!(
                    "<toast><visual><binding template=\"ToastGeneric\"><text>Interview in {minutes} minutes</text></binding></visual></toast>"
                )))?;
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
                toast.SetExpirationTime(&expiration(fire_at + 300_000)?)?;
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
        update().map_err(|e| format!("Windows could not update calendar reminders ({:#x}).", e.code().0))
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

    pub(super) fn sync(app: &AppHandle, reminders: Vec<Reminder>, account_scope: String) -> Res<()> {
        let requested = account_scope.parse::<u64>().map_err(|_| "Invalid account scope.")?;
        let app_id = &app.config().identifier;
        app.state::<Queue>().update(|| match ScheduleChange::for_request(active_scope(app), requested) {
            ScheduleChange::Clear => reconcile(app_id, GROUP, Plan::new(), true),
            ScheduleChange::Keep => Ok(()),
            ScheduleChange::Replace => reconcile(app_id, GROUP, desired(reminders, now_ms())?, false),
        })
    }

    pub(super) fn clear(app: &AppHandle) -> Res<()> {
        app.state::<Queue>().update(|| reconcile(&app.config().identifier, GROUP, Plan::new(), true))
    }

    pub(super) fn clear_if_inactive(app: &AppHandle) -> Res<()> {
        app.state::<Queue>().update(|| {
            if active_scope(app).is_none() {
                reconcile(&app.config().identifier, GROUP, Plan::new(), true)?;
            }
            Ok(())
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn reminder(key: &str, fire_at_ms: i64, minutes_before: u8) -> Reminder {
            Reminder { key: key.into(), fire_at_ms, minutes_before }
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
            assert!(schedule.keys().all(|key| key.len() <= 16 && !key.contains('@')));
            let moved = desired(vec![reminder("one/private@example.test", 3000, 10)], 900).unwrap();
            assert_eq!(schedule[moved.keys().next().unwrap()], (2000, 10));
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
            assert_eq!(plan.values().map(|(time, _)| time).max(), Some(&(999 + WINDOWS_LIMIT as i64)));
        }

        #[test]
        #[ignore = "requires CoRuby's installed Windows Start Menu shortcut"]
        fn installed_windows_scheduler_reconciles_only_the_requested_group() {
            const APP_ID: &str = "com.copilot.desktop";
            let _lease = MtaLease::acquire().unwrap();
            struct TestGroup(String);
            impl Drop for TestGroup {
                fn drop(&mut self) {
                    let _ = reconcile(APP_ID, &self.0, Plan::new(), true);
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
            let plan = desired(vec![reminder("sample", future, 5)], now_ms()).unwrap();
            let tag = plan.keys().next().unwrap().clone();
            reconcile(APP_ID, &other.0, plan.clone(), false).unwrap();
            reconcile(APP_ID, &managed.0, plan.clone(), false).unwrap();
            reconcile(APP_ID, &managed.0, plan, false).unwrap();
            assert_eq!(entries(&managed), [(tag.clone(), windows_time(future).unwrap().UniversalTime)]);
            let later = future + 3_600_000;
            let moved = desired(vec![reminder("sample", later, 5)], now_ms()).unwrap();
            reconcile(APP_ID, &managed.0, moved, false).unwrap();
            assert_eq!(entries(&managed), [(tag, windows_time(later).unwrap().UniversalTime)]);
            reconcile(APP_ID, &managed.0, Plan::new(), true).unwrap();
            assert!(entries(&managed).is_empty());
            assert_eq!(entries(&other).len(), 1);
        }
    }
}
