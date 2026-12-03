//! The URI in a Windows toast is a one-use, locally issued ticket. Calendar content stays in CoRuby.
use std::collections::BTreeMap;
use std::path::Path;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Action, Reminder, ReminderAction};
use crate::Res;

pub(super) const URI_ROOT: &str = "coruby-calendar://reminder/";
const STORE_ERROR: &str = "CoRuby could not save Windows reminder actions.";

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub(super) struct Ticket {
    pub(super) reminder: Reminder,
    pub(super) token: Uuid,
}

pub(super) type Tickets = BTreeMap<String, Ticket>;

impl Ticket {
    pub(super) fn tag(&self) -> String {
        URL_SAFE_NO_PAD.encode(&self.token.as_bytes()[..12])
    }

    pub(super) fn xml(&self) -> String {
        let minutes = self.reminder.minutes_before;
        let (body, button) = match self.reminder.action {
            Action::Setup => ("Please set up this session.", "Set up session"),
            Action::Start => ("Your session is ready.", "Start session"),
        };
        // Only the explicit action can start a session. Clicking the body brings the workspace forward.
        format!(
            r#"<toast activationType="protocol" launch="coruby-calendar://open"><visual><binding template="ToastGeneric"><text>Meeting in {minutes} minutes</text><text>{body}</text></binding></visual><actions><action content="{button}" activationType="protocol" arguments="{URI_ROOT}{}"/></actions></toast>"#,
            self.token
        )
    }
}

pub(super) fn activation_token(url: &str) -> Option<Uuid> {
    let raw = url.strip_prefix(URI_ROOT)?;
    let token = Uuid::parse_str(raw).ok()?;
    (raw == token.hyphenated().to_string()).then_some(token)
}

#[derive(Deserialize)]
struct SavedTickets {
    owner: String,
    tickets: Tickets,
}

pub(super) fn read(path: &Path, owner: &str) -> Res<Tickets> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice::<SavedTickets>(&bytes)
            .ok()
            .filter(|saved| saved.owner == owner)
            .map(|saved| saved.tickets)
            .unwrap_or_default()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Tickets::new()),
        Err(_) => Err(STORE_ERROR.into()),
    }
}

pub(super) fn save(path: &Path, owner: &str, tickets: &Tickets) -> Res<()> {
    if tickets.is_empty() {
        return match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(STORE_ERROR.into()),
        };
    }
    let parent = path.parent().ok_or(STORE_ERROR)?;
    std::fs::create_dir_all(parent).map_err(|_| STORE_ERROR)?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| STORE_ERROR)?;
    #[derive(Serialize)]
    struct Snapshot<'a> {
        owner: &'a str,
        tickets: &'a Tickets,
    }
    serde_json::to_writer(file.as_file_mut(), &Snapshot { owner, tickets }).map_err(|_| STORE_ERROR)?;
    file.persist(path).map_err(|_| STORE_ERROR)?;
    Ok(())
}

/// Keep delivered tickets while their banners can be clicked. Replace a ticket whenever the
/// associated time or intent changes, so Windows also replaces its scheduled banner.
pub(super) fn bind(previous: &Tickets, plan: BTreeMap<String, Reminder>, now: i64) -> (Tickets, Tickets) {
    let mut saved: Tickets = previous
        .iter()
        .filter(|(_, ticket)| {
            let fire = ticket.reminder.fire_at_ms;
            fire <= now && now <= fire.saturating_add(300_000)
        })
        .map(|(k, t)| (k.clone(), t.clone()))
        .collect();
    let mut schedule = Tickets::new();
    for (key, reminder) in plan {
        let token = previous
            .get(&key)
            .filter(|entry| entry.reminder == reminder)
            .map(|entry| entry.token)
            .unwrap_or_else(Uuid::new_v4);
        let ticket = Ticket { reminder, token };
        schedule.insert(ticket.tag(), ticket.clone());
        saved.insert(key, ticket);
    }
    (saved, schedule)
}

pub(super) fn consume(tickets: &mut Tickets, token: Uuid, now: i64) -> Option<ReminderAction> {
    let key = tickets.iter().find(|(_, t)| t.token == token).map(|(key, _)| key.clone())?;
    let reminder = &tickets.get(&key)?.reminder;
    if now < reminder.fire_at_ms || now > reminder.fire_at_ms.saturating_add(300_000) {
        return None;
    }
    let (event_key, _) = key.rsplit_once('-')?;
    let action = ReminderAction {
        event_key: event_key.into(),
        start_ms: reminder.fire_at_ms + i64::from(reminder.minutes_before) * 60_000,
        action: reminder.action.clone(),
    };
    tickets.remove(&key);
    Some(action)
}
