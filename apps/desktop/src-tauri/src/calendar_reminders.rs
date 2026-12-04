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

pub(crate) fn sync_session_quiet(_app: &AppHandle) -> Res<()> {
    #[cfg(windows)]
    return native::sync_session_quiet(_app);
    #[cfg(not(windows))]
    Ok(())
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
            if let Err(error) = native::sync_session_quiet(&app) {
                tracing::warn!("Calendar reminders: {error}");
            }
        });
    }
}

#[cfg(windows)]
pub(crate) use native::{clear_feedback, hide_feedback, remove_feedback, show_feedback};

#[cfg(windows)]
pub(crate) use native::{can_schedule as sender_enabled, with_notification_queue};

#[cfg(windows)]
#[path = "calendar_reminder_actions.rs"]
mod actions;

#[cfg(windows)]
mod native {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};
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
    use crate::{AppState, Environment, Res};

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
        retrying: AtomicBool,
        shown_catchups: Mutex<actions::ShownCatchUps>,
        pending: Mutex<Option<(u64, ReminderAction)>>,
        last_feedback: Mutex<Option<ToastNotification>>,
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

    pub(crate) fn with_notification_queue(app: &AppHandle, run: impl FnOnce() -> Res<()>) -> Res<()> {
        app.state::<Queue>().update(run)
    }

    type Plan = BTreeMap<String, Reminder>;

    fn desired(reminders: Vec<Reminder>, now: i64) -> Res<Plan> {
        let mut result = Plan::new();
        for reminder in reminders {
            if reminder.fire_at_ms <= now
                && (reminder.minutes_before != 5 || reminder.fire_at_ms.saturating_add(300_000) <= now)
            {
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

    pub(crate) fn can_schedule(notifier: &ToastNotifier, app_id: &HSTRING) -> windows::core::Result<bool> {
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

    fn reconcile(app_id: &str, group: &str, wanted: Tickets, clear_history: bool) -> Res<()> {
        reconcile_with_receipts(app_id, group, wanted, clear_history, &mut |_| {})
    }

    fn reconcile_with_receipts(
        app_id: &str,
        group: &str,
        mut wanted: Tickets,
        clear_history: bool,
        shown: &mut dyn FnMut(&actions::Ticket),
    ) -> Res<()> {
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
                if wanted.get(&tag).and_then(|t| t.delivery_time()).and_then(windows_time) == Some(delivery) {
                    wanted.remove(&tag);
                } else {
                    notifier.RemoveFromSchedule(&item)?;
                }
            }
            if clear_history {
                ToastNotificationManager::History()?.RemoveGroupWithId(&group, &app_id)?;
            }
            for (tag, ticket) in wanted {
                let Some(fire_at) = ticket.delivery_time() else { continue };
                // WinRT rejects scheduling an alert for an elapsed deadline. A final lead
                // discovered late can still be shown immediately until the meeting starts.
                if ticket.is_catch_up() {
                    if now_ms() < ticket.reminder.fire_at_ms.saturating_add(300_000) {
                        let xml = XmlDocument::new()?;
                        xml.LoadXml(&HSTRING::from(ticket.xml()))?;
                        let toast = ToastNotification::CreateToastNotification(&xml)?;
                        toast.SetGroup(&group)?;
                        toast.SetTag(&HSTRING::from(tag))?;
                        toast.SetExpirationTime(&expiration(ticket.reminder.expires_at_ms)?)?;
                        notifier.Show(&toast)?;
                        shown(&ticket);
                    }
                    continue;
                }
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
    ) -> Res<bool> {
        let mut shown = false;
        let queue = app.state::<Queue>();
        queue.update(|| {
            if crate::session_notifications_blocked(app) || !current() {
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
                notifier.Show(&toast)?;
                *queue.last_feedback.lock().unwrap() = Some(toast);
                Ok(())
            };
            show().map_err(|e| format!("Windows could not show session feedback ({:#x}).", e.code().0))?;
            shown = true;
            Ok(())
        })?;
        Ok(shown)
    }

    pub(crate) fn hide_feedback(app: &AppHandle) -> Res<()> {
        let Some(queue) = app.try_state::<Queue>() else { return Ok(()) };
        queue.update(|| {
            if !crate::session_notifications_blocked(app) {
                return Ok(());
            }
            let mut visible = queue.last_feedback.lock().unwrap();
            if let Some(toast) = visible.as_ref() {
                // Hide retracts the popup on Windows desktop; its buttons remain in Notification Center.
                ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(&app.config().identifier))
                    .and_then(|notifier| notifier.Hide(toast))
                    .map_err(|e| e.to_string())?;
                *visible = None;
            }
            Ok(())
        })
    }

    pub(crate) fn remove_feedback(app: &AppHandle, tag: &str) -> Res<()> {
        let queue = app.state::<Queue>();
        queue.update(|| {
            let tag = HSTRING::from(tag);
            ToastNotificationManager::History()
                .and_then(|history| {
                    history.RemoveGroupedTagWithId(
                        &tag,
                        &HSTRING::from(FEEDBACK_GROUP),
                        &HSTRING::from(&app.config().identifier),
                    )
                })
                .or_else(|e| if e.code() == HRESULT::from_win32(ERROR_NOT_FOUND.0) { Ok(()) } else { Err(e) })
                .map_err(|e| e.to_string())?;
            let mut visible = queue.last_feedback.lock().unwrap();
            if visible.as_ref().and_then(|t| t.Tag().ok()).as_ref() == Some(&tag) {
                *visible = None;
            }
            Ok(())
        })
    }

    pub(crate) fn clear_feedback(app: &AppHandle) -> Res<()> {
        let queue = app.state::<Queue>();
        queue.update(|| {
            *queue.last_feedback.lock().unwrap() = None;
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

    fn signed_in_scope(app: &AppHandle) -> Option<u64> {
        let state = app.state::<AppState>();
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
            if crate::session_notifications::notifications_blocked(app) {
                return Ok(());
            }
            let Some(scope) = signed_in_scope(app) else { return Ok(()) };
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
        if crate::session_notifications::notifications_blocked(app) || signed_in_scope(app) != Some(requested)
        {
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
        let erased = store_path(app).and_then(|path| actions::save(&path, "", &Tickets::new()));
        reconcile(&app.config().identifier, GROUP, Tickets::new(), true).and(erased)
    }

    pub(super) fn sync(app: &AppHandle, reminders: Vec<Reminder>, account_scope: String) -> Res<()> {
        let requested = account_scope.parse::<u64>().map_err(|_| "Invalid account scope.")?;
        let result = app.state::<Queue>().update(|| {
            match ScheduleChange::for_request(signed_in_scope(app), requested) {
                ScheduleChange::Clear => remove_all(app),
                ScheduleChange::Keep => Ok(()),
                ScheduleChange::Replace => {
                    let owner = owner(app)?;
                    let path = store_path(app)?;
                    let previous = actions::read(&path, &owner)?;
                    let now = now_ms();
                    apply_plan(app, &owner, &path, &previous, desired(reminders, now)?, now)
                }
            }
        });
        retry_on_error(app, result)
    }

    fn apply_plan(
        app: &AppHandle,
        owner: &str,
        path: &std::path::Path,
        previous: &Tickets,
        plan: Plan,
        now: i64,
    ) -> Res<()> {
        let quiet = crate::session_notifications::notifications_blocked(app);
        let queue = app.state::<Queue>();
        let mut shown = queue.shown_catchups.lock().map_err(|_| "Calendar reminder receipts unavailable.")?;
        actions::deliver(
            previous,
            plan,
            now,
            quiet,
            &mut shown,
            |tickets| actions::save(path, owner, tickets),
            |schedule, reported| {
                reconcile_with_receipts(&app.config().identifier, GROUP, schedule, quiet, reported)
            },
        )
    }

    pub(super) fn sync_session_quiet(app: &AppHandle) -> Res<()> {
        retry_on_error(app, reconcile_session_state(app))
    }

    fn retry_on_error(app: &AppHandle, result: Res<()>) -> Res<()> {
        if result.is_err()
            && let Some(queue) = app.try_state::<Queue>()
            && !queue.retrying.swap(true, Ordering::AcqRel)
        {
            // Recover a transient WinRT or disk error even if the calendar server is offline.
            // Each attempt rereads the current login, session and tray policy under the queue lock.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                for secs in [1, 3, 8] {
                    tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
                    let retry = app.clone();
                    match tauri::async_runtime::spawn_blocking(move || reconcile_session_state(&retry)).await
                    {
                        Ok(Ok(())) => break,
                        Ok(Err(e)) => tracing::warn!("Calendar reminder retry: {e}"),
                        Err(e) => tracing::warn!("Calendar reminder worker: {e}"),
                    }
                }
                app.state::<Queue>().retrying.store(false, Ordering::Release);
            });
        }
        result
    }

    fn reconcile_session_state(app: &AppHandle) -> Res<()> {
        let Some(queue) = app.try_state::<Queue>() else { return Ok(()) };
        queue.update(|| {
            let quiet = crate::session_notifications::notifications_blocked(app);
            if quiet {
                *queue.pending.lock().map_err(|_| "Reminder unavailable.")? = None;
            }
            if signed_in_scope(app).is_none() {
                return remove_all(app);
            }
            let now = now_ms();
            if quiet {
                // Silence Windows first, including if the ticket store subsequently fails to read.
                reconcile(&app.config().identifier, GROUP, Tickets::new(), true)?;
            }
            let owner = owner(app)?;
            let path = store_path(app)?;
            let mut previous = actions::read(&path, &owner)?;
            if quiet {
                queue
                    .shown_catchups
                    .lock()
                    .map_err(|_| "Reminder receipts unavailable.")?
                    .restore(&mut previous, now);
                actions::park(&mut previous, now);
                actions::save(&path, &owner, &previous)?;
            } else {
                let remaining = previous.values().map(|ticket| ticket.reminder.clone()).collect();
                apply_plan(app, &owner, &path, &previous, desired(remaining, now)?, now)?;
                app.emit_to("main", "copilot://calendar-reminders-resumed", ()).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }

    pub(super) fn clear(app: &AppHandle) -> Res<()> {
        app.state::<Queue>().update(|| remove_all(app))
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
                reminder("past", 900 - 300_000, 5),
            ];
            let schedule = desired(input, 900).unwrap();
            assert_eq!(schedule.len(), 3);
            let (saved, issued) = actions::bind(&Tickets::new(), schedule.clone(), 900, false);
            assert!(issued.keys().all(|key| key.len() <= 16 && !key.contains('@')));
            let moved = desired(vec![reminder("one/private@example.test", 3000, 10)], 900).unwrap();
            assert_eq!(schedule[moved.keys().next().unwrap()].fire_at_ms, 2000);
            let (_, replacement) = actions::bind(&saved, moved, 900, false);
            assert!(replacement.keys().all(|key| !issued.contains_key(key)));
        }

        #[test]
        fn windows_actions_survive_restart_and_match_the_account_time_and_current_intent() {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("actions.json");
            let mut event = reminder("meeting", 3000, 5);
            let setup = desired(vec![event.clone()], 0).unwrap();
            let (saved, scheduled) = actions::bind(&Tickets::new(), setup.clone(), 0, false);
            let ticket = scheduled.values().next().unwrap();
            assert!(ticket.xml().contains("Please set up this session."));
            assert!(ticket.xml().contains("Set up session"));
            assert!(!ticket.xml().contains(&event.key));
            actions::save(&path, "owner", &saved).unwrap();
            assert!(actions::read(&path, "different").unwrap().is_empty());
            let loaded = actions::read(&path, "owner").unwrap();
            assert_eq!(actions::bind(&loaded, setup, 0, false).1.keys().next(), scheduled.keys().next());
            event.action = Action::Start;
            let (mut ready, changed) =
                actions::bind(&loaded, desired(vec![event.clone()], 0).unwrap(), 0, false);
            let start = changed.values().next().unwrap();
            assert!(start.xml().contains("Start session"));
            assert!(!start.xml().contains("Set up session"));
            let uri = format!("{}{}", actions::URI_ROOT, start.token);
            assert_eq!(actions::activation_token(&uri), Some(start.token));
            assert!(actions::activation_token(&format!("{uri}?action=start")).is_none());
            assert!(actions::consume(&mut ready, ticket.token, 3000).is_none());
            assert!(actions::consume(&mut ready, start.token, 2999).is_none());
            assert!(actions::consume(&mut ready, start.token, event.expires_at_ms + 1).is_none());
            let (mut delivered, _) = actions::bind(&ready, Plan::new(), 303001, false);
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
        fn quiet_parks_alerts_and_resumes_only_the_relevant_final_lead_once() {
            let start = 2_000_000;
            let events: Vec<_> = [15, 10, 5]
                .into_iter()
                .map(|lead| reminder("meeting", start - i64::from(lead) * 60_000, lead))
                .collect();
            let before = start - 17 * 60_000;
            let plan = |at| desired(events.clone(), at).unwrap();
            let (mut saved, issued) = actions::bind(&Tickets::new(), plan(before), before, false);
            assert_eq!(issued.len(), 3);
            let during = start - 12 * 60_000;
            actions::park(&mut saved, during);
            let (mut saved, parked) = actions::bind(&saved, plan(during), during, true);
            assert!(parked.is_empty());
            let final_key = &events[2].key;
            assert!(saved[final_key].delivery_time().is_none());
            let token = saved[final_key].token;
            assert!(actions::consume(&mut saved, token, during).is_none());
            let resumed = start - 2 * 60_000;
            let (mut saved, catchup) = actions::bind(&saved, plan(resumed), resumed, false);
            let only = catchup.values().next().unwrap();
            assert_eq!(catchup.len(), 1);
            assert!(only.xml().contains("Meeting starting soon"));
            assert!(only.xml().contains("Set up session"));
            assert_eq!(only.reminder.minutes_before, 5);
            assert_eq!(only.token, token);
            let later = resumed + 100;
            assert!(actions::bind(&saved, plan(later), later, false).1.is_empty());
            assert_eq!(actions::consume(&mut saved, token, later).unwrap().start_ms, start);
            actions::park(&mut saved, later);
            assert!(actions::bind(&saved, plan(later), later, false).1.is_empty());
            assert!(actions::consume(&mut saved, token, later).is_none());
            let (quiet, _) = actions::bind(&Tickets::new(), plan(before), before, true);
            assert!(actions::bind(&quiet, plan(start), start, false).1.is_empty());
            let early = start - 6 * 60_000;
            let (_, future) = actions::bind(&quiet, plan(early), early, false);
            assert_eq!(future.len(), 1);
            assert_eq!(future.values().next().unwrap().delivery_time(), Some(start - 5 * 60_000));
        }

        #[test]
        fn an_already_delivered_final_lead_does_not_fire_again_after_quiet_and_restart() {
            let fire = 500_000;
            let mut last = reminder("prepared", fire, 5);
            last.action = Action::Start;
            let early = desired(vec![last.clone()], fire - 90).unwrap();
            let (mut saved, scheduled) = actions::bind(&Tickets::new(), early, fire - 90, false);
            assert!(scheduled.values().next().unwrap().xml().contains("Start session"));
            actions::park(&mut saved, fire + 5_000);
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("reminders");
            actions::save(&path, "first", &saved).unwrap();
            let loaded = actions::read(&path, "first").unwrap();
            let now = fire + 10_000;
            let plan = desired(vec![last], now).unwrap();
            assert!(actions::bind(&loaded, plan.clone(), now, false).1.is_empty());
            let (_, another_owner) = actions::bind(&actions::read(&path, "other").unwrap(), plan, now, false);
            assert_eq!(another_owner.len(), 1);
            assert!(another_owner.values().next().unwrap().is_catch_up());
        }

        #[test]
        fn a_current_login_updates_its_parked_plan_but_a_retired_login_cannot_replace_it() {
            let current = 24;
            let earlier = 23;
            let fire = 2_000_000;
            assert_eq!(ScheduleChange::for_request(Some(current), earlier), ScheduleChange::Keep);
            assert_eq!(ScheduleChange::for_request(Some(current), current), ScheduleChange::Replace);
            assert_eq!(ScheduleChange::for_request(None, current), ScheduleChange::Clear);
            let shown = reminder("already seen", fire, 5);
            let added = reminder("new before meeting", fire + 1_000, 5);
            let (mut old, _) = actions::bind(
                &Tickets::new(),
                desired(vec![shown.clone()], fire - 5).unwrap(),
                fire - 5,
                false,
            );
            let now = fire + 5_000;
            actions::park(&mut old, now);
            let plan = desired(vec![shown.clone(), added.clone()], now).unwrap();
            let (parked, queued) = actions::bind(&old, plan.clone(), now, true);
            assert!(queued.is_empty());
            let (_, resumed) = actions::bind(&parked, plan, now + 500, false);
            assert_eq!(resumed.len(), 1);
            assert_eq!(resumed.values().next().unwrap().reminder.key, added.key);
        }

        #[test]
        fn catchup_delivery_survives_binding_show_and_receipt_write_failures() {
            let now = 500_000;
            let reminder = reminder("fault-test", now - 1_000, 5);
            let plan = || desired(vec![reminder.clone()], now).unwrap();
            let mut disk = Tickets::new();
            let mut shown = actions::ShownCatchUps::default();

            // No Windows operation (including Show) is allowed until the action is on disk.
            assert!(
                actions::deliver(
                    &disk,
                    plan(),
                    now,
                    false,
                    &mut shown,
                    |_| Err("unwritable".into()),
                    |_, _| panic!("unbound Windows action")
                )
                .is_err()
            );

            // WinRT failed on the first presentation; retain its token for the next attempt.
            let before = disk.clone();
            assert!(
                actions::deliver(
                    &before,
                    plan(),
                    now,
                    false,
                    &mut shown,
                    |value| {
                        disk = value.clone();
                        Ok(())
                    },
                    |_, _| Err("Windows unavailable".into())
                )
                .is_err()
            );
            let token = disk[&reminder.key].token;

            // Windows did present it, but the final receipt could not be committed.
            assert!(
                actions::deliver(
                    &disk,
                    plan(),
                    now + 1,
                    false,
                    &mut shown,
                    |_| Err("receipt temporarily unwritable".into()),
                    |due, acknowledge| {
                        assert_eq!(due.len(), 1);
                        let ticket = due.values().next().unwrap();
                        assert_eq!(ticket.token, token);
                        acknowledge(ticket);
                        Ok(())
                    }
                )
                .is_err()
            );
            let mut clicked = disk.clone();
            assert!(actions::consume(&mut clicked, token, now + 2).is_some());
            assert!(actions::consume(&mut clicked, token, now + 2).is_none());

            let before = disk.clone();
            actions::deliver(
                &before,
                plan(),
                now + 3,
                false,
                &mut shown,
                |value| {
                    disk = value.clone();
                    Ok(())
                },
                |due, _| {
                    assert!(due.is_empty());
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(disk[&reminder.key].token, token);
            assert!(actions::bind(&disk, plan(), now + 4, false).1.is_empty());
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
            // A retired login has no valid scope; pausing notifications retains its account scope.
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
                false,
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
                false,
            );
            let moved_tag = moved.keys().next().unwrap().clone();
            reconcile(APP_ID, &managed.0, moved, false).unwrap();
            assert_eq!(entries(&managed), [(moved_tag, windows_time(later).unwrap().UniversalTime)]);
            reconcile(APP_ID, &managed.0, Tickets::new(), true).unwrap();
            assert!(entries(&managed).is_empty());
            assert_eq!(entries(&other).len(), 1);

            // Use a simulated session clock a week ahead. Every OS trigger stays safely in the
            // future while the real notifier proves queue removal and selective restoration.
            let lead_plan = |at| {
                desired(
                    [15_u8, 10, 5]
                        .into_iter()
                        .map(|lead| reminder("quiet-meeting", future - i64::from(lead) * 60_000, lead))
                        .collect(),
                    at,
                )
                .unwrap()
            };
            let before = future - 17 * 60_000;
            let (mut persisted, all) = actions::bind(&Tickets::new(), lead_plan(before), before, false);
            reconcile(APP_ID, &managed.0, all, false).unwrap();
            assert_eq!(entries(&managed).len(), 3);
            actions::park(&mut persisted, before);
            let (parked, none) = actions::bind(&persisted, lead_plan(before), before, true);
            reconcile(APP_ID, &managed.0, none, true).unwrap();
            assert!(entries(&managed).is_empty());
            assert_eq!(entries(&other).len(), 1);
            let after = future - 6 * 60_000;
            let (_, remaining) = actions::bind(&parked, lead_plan(after), after, false);
            let final_tag = remaining.keys().next().unwrap().clone();
            reconcile(APP_ID, &managed.0, remaining, false).unwrap();
            assert_eq!(
                entries(&managed),
                [(final_tag, windows_time(future - 5 * 60_000).unwrap().UniversalTime)]
            );
            assert_eq!(entries(&other).len(), 1);
        }
    }
}
