use super::*;
use windows::{
    Data::Xml::Dom::XmlDocument,
    UI::Notifications::{ToastNotification, ToastNotificationManager},
    core::HSTRING,
};

const GROUP: &str = "coruby-test";
const TAG: &str = "settings";

pub(super) fn show(app: &AppHandle) -> Res<()> {
    crate::calendar_reminders::with_notification_queue(app, || {
        if is_quiet(app) {
            return Err("Notifications will resume after your session ends.".into());
        }
        if crate::background::suggestions_paused(app) {
            return Err("Resume notifications to send a test.".into());
        }
        let app_id = HSTRING::from(&app.config().identifier);
        let notifier =
            ToastNotificationManager::CreateToastNotifierWithId(&app_id).map_err(|e| e.to_string())?;
        if !crate::calendar_reminders::sender_enabled(&notifier, &app_id).map_err(|e| e.to_string())? {
            return Err("Windows has disabled notifications for CoRuby. Check System notifications in Windows Settings.".into());
        }
        let show = || -> windows::core::Result<()> {
            let xml = XmlDocument::new()?;
            xml.LoadXml(&HSTRING::from(r#"<toast><visual><binding template="ToastGeneric"><text>CoRuby notification test</text><text>Your session notifications are enabled.</text></binding></visual></toast>"#))?;
            let toast = ToastNotification::CreateToastNotification(&xml)?;
            toast.SetGroup(&HSTRING::from(GROUP))?;
            toast.SetTag(&HSTRING::from(TAG))?;
            notifier.Show(&toast)
        };
        show().map_err(|e| format!("Windows could not show the notification: {e}"))
    })
}

pub(super) fn withdraw(app: &AppHandle) -> Res<()> {
    crate::calendar_reminders::with_notification_queue(app, || {
        if !is_quiet(app) {
            return Ok(());
        }
        ToastNotificationManager::History()
            .and_then(|h| {
                h.RemoveGroupedTagWithId(
                    &HSTRING::from(TAG),
                    &HSTRING::from(GROUP),
                    &HSTRING::from(&app.config().identifier),
                )
            })
            .map_err(|e| e.to_string())
    })
}
