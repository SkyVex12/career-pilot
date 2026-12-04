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

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
enum Delivery {
    // Backward compatible with tickets that were scheduled at their nominal reminder time.
    #[default]
    Scheduled,
    PreparedCatchUp,
    CatchUp(i64),
    Parked,
    Consumed,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub(super) struct Ticket {
    pub(super) reminder: Reminder,
    pub(super) token: Uuid,
    #[serde(default)]
    delivery: Delivery,
}

pub(super) type Tickets = BTreeMap<String, Ticket>;

impl Ticket {
    pub(super) fn tag(&self) -> String {
        URL_SAFE_NO_PAD.encode(&self.token.as_bytes()[..12])
    }

    pub(super) fn is_catch_up(&self) -> bool {
        matches!(self.delivery, Delivery::CatchUp(_))
    }

    pub(super) fn delivery_time(&self) -> Option<i64> {
        match self.delivery {
            Delivery::Scheduled => Some(self.reminder.fire_at_ms),
            Delivery::CatchUp(at) => Some(at),
            Delivery::PreparedCatchUp | Delivery::Parked | Delivery::Consumed => None,
        }
    }

    fn already_sent(&self, now: i64) -> bool {
        self.delivery == Delivery::Consumed || self.delivery_time().is_some_and(|at| at <= now)
    }

    pub(super) fn xml(&self) -> String {
        let minutes = self.reminder.minutes_before;
        let (body, button) = match self.reminder.action {
            Action::Setup => ("Please set up this session.", "Set up session"),
            Action::Start => ("Your session is ready.", "Start session"),
        };
        let title = if matches!(self.delivery, Delivery::CatchUp(_)) {
            "Meeting starting soon".to_string()
        } else {
            format!("Meeting in {minutes} minutes")
        };
        // Only the explicit action can start a session. Clicking the body brings the workspace forward.
        format!(
            r#"<toast activationType="protocol" launch="coruby-calendar://open"><visual><binding template="ToastGeneric"><text>{title}</text><text>{body}</text></binding></visual><actions><action content="{button}" activationType="protocol" arguments="{URI_ROOT}{}"/></actions></toast>"#,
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

/// A due, delivered ticket remains usable until expiry, even though the calendar plan
/// only contains upcoming meetings. A consumed ticket remains as a delivery receipt.
pub(super) fn bind(
    previous: &Tickets,
    plan: BTreeMap<String, Reminder>,
    now: i64,
    quiet: bool,
) -> (Tickets, Tickets) {
    let mut saved: Tickets = previous
        .iter()
        .filter(|(_, ticket)| ticket.already_sent(now) && now < ticket.reminder.expires_at_ms)
        .map(|(key, ticket)| (key.clone(), ticket.clone()))
        .collect();
    let mut schedule = Tickets::new();
    for (key, reminder) in plan {
        let previous = previous.get(&key);
        // The time is part of occurrence identity. Repeated refresh, changed setup or a
        // previously clicked action must not reissue a final banner for the same meeting.
        if previous.is_some_and(|ticket| {
            ticket.reminder.fire_at_ms == reminder.fire_at_ms && ticket.already_sent(now)
        }) {
            continue;
        }
        let previous = previous.filter(|ticket| ticket.reminder == reminder);
        let delivery = if quiet {
            Delivery::Parked
        } else if let Some(ticket) =
            previous.filter(|ticket| ticket.delivery_time().is_some_and(|at| at > now))
        {
            ticket.delivery.clone()
        } else if reminder.fire_at_ms > now {
            Delivery::Scheduled
        } else {
            let start = reminder.fire_at_ms.saturating_add(300_000);
            if reminder.minutes_before != 5 || start <= now.saturating_add(1) {
                continue;
            }
            Delivery::CatchUp(now)
        };
        let ticket = Ticket {
            token: previous.map(|ticket| ticket.token).unwrap_or_else(Uuid::new_v4),
            reminder,
            delivery,
        };
        if !quiet {
            schedule.insert(ticket.tag(), ticket.clone());
        }
        saved.insert(key, ticket);
    }
    (saved, schedule)
}

#[derive(Default)]
pub(super) struct ShownCatchUps(BTreeMap<Uuid, (i64, i64)>);

impl ShownCatchUps {
    pub(super) fn restore(&mut self, tickets: &mut Tickets, now: i64) {
        self.0.retain(|_, (_, expires)| *expires > now);
        for ticket in tickets.values_mut() {
            if matches!(ticket.delivery, Delivery::PreparedCatchUp | Delivery::Parked)
                && let Some((at, _)) = self.0.get(&ticket.token)
            {
                ticket.delivery = Delivery::CatchUp(*at);
            }
        }
    }
}

// The same lock serializes Show, action clicks and retries. Persist the action token before
// Windows can present it. A receipt kept until the ledger commits covers a failed final write.
pub(super) fn deliver(
    previous: &Tickets,
    plan: BTreeMap<String, Reminder>,
    now: i64,
    quiet: bool,
    shown: &mut ShownCatchUps,
    mut save: impl FnMut(&Tickets) -> Res<()>,
    reconcile: impl FnOnce(Tickets, &mut dyn FnMut(&Ticket)) -> Res<()>,
) -> Res<()> {
    let mut observed = previous.clone();
    shown.restore(&mut observed, now);
    let (saved, schedule) = bind(&observed, plan, now, quiet);
    let mut prepared = None;
    for ticket in schedule.values().filter(|ticket| ticket.is_catch_up()) {
        let staged = prepared.get_or_insert_with(|| saved.clone());
        let binding = staged.get_mut(&ticket.reminder.key).expect("bound reminder");
        binding.delivery = Delivery::PreparedCatchUp;
    }
    if let Some(staged) = &prepared
        && staged != previous
    {
        save(staged)?;
    }
    reconcile(schedule, &mut |ticket| {
        shown.0.insert(ticket.token, (now, ticket.reminder.expires_at_ms));
    })?;
    if &saved != prepared.as_ref().unwrap_or(previous) {
        save(&saved)?;
    }
    Ok(())
}

pub(super) fn park(tickets: &mut Tickets, now: i64) {
    for ticket in tickets.values_mut() {
        if !ticket.already_sent(now) {
            ticket.delivery = Delivery::Parked;
        }
    }
}

pub(super) fn consume(tickets: &mut Tickets, token: Uuid, now: i64) -> Option<ReminderAction> {
    let key = tickets.iter().find(|(_, t)| t.token == token).map(|(key, _)| key.clone())?;
    let ticket = tickets.get_mut(&key)?;
    let reminder = &ticket.reminder;
    // A click on a prepared binding proves Windows showed the banner even when the
    // follow-up receipt write failed. The same token is still consumed only once.
    let earliest = if matches!(ticket.delivery, Delivery::PreparedCatchUp) {
        reminder.fire_at_ms
    } else {
        ticket.delivery_time()?
    };
    if now < earliest || now >= reminder.expires_at_ms {
        return None;
    }
    let (event_key, _) = key.rsplit_once('-')?;
    let action = ReminderAction {
        event_key: event_key.into(),
        start_ms: reminder.fire_at_ms + i64::from(reminder.minutes_before) * 60_000,
        action: reminder.action.clone(),
    };
    ticket.delivery = Delivery::Consumed;
    Some(action)
}
