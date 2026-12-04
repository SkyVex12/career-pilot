import type { CalendarEvent } from "./calendarEvents";

const leadMinutes = [15, 10, 5] as const;
const minuteMs = 60_000;

export type InterviewReminderEvent = {
  provider: CalendarEvent["provider"];
  connection_id: string;
  calendar_id: string;
  instance_id: string;
  start: string;
  end: string;
  all_day: boolean;
  title: string;
  setup_mode: "interview" | "work" | null;
  setup_profile_id: string | null;
};

export type InterviewReminder = {
  key: string;
  fireAtMs: number;
  expiresAtMs: number;
  minutesBefore: (typeof leadMinutes)[number];
  action: "start" | "setup";
};

type ReminderIdentity = Pick<InterviewReminderEvent, "provider" | "connection_id" | "calendar_id" | "instance_id">;

function identityOf(event: ReminderIdentity) {
  return JSON.stringify([event.provider, event.connection_id, event.calendar_id, event.instance_id]);
}

// Provider IDs can contain calendar addresses. Only the opaque key goes to Windows.
export async function calendarReminderKey(event: ReminderIdentity): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identityOf(event)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function calendarReminderAction(event: Pick<InterviewReminderEvent, "setup_mode" | "setup_profile_id">): InterviewReminder["action"] {
  const profileId = event.setup_profile_id;
  const validProfile = typeof profileId === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(profileId);
  return validProfile && (event.setup_mode === "interview" || event.setup_mode === "work") ? "start" : "setup";
}

// The sync API normalizes timed events to ISO instants with an explicit offset.
// Keep date-only and timezone-less values out even if an older cache marked them as timed.
function instant(value: string) {
  return /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
}

/** Build a complete replacement from one successful account-wide calendar snapshot. */
export async function buildInterviewReminderPlan(events: readonly InterviewReminderEvent[], nowMs: number): Promise<InterviewReminder[]> {
  if (!Number.isFinite(nowMs)) throw new RangeError("A calendar reminder plan needs a valid current time.");
  const occurrences = new Map<string, InterviewReminderEvent>();
  for (const event of events) {
    if (!event.connection_id || !event.calendar_id || !event.instance_id) continue;
    occurrences.set(identityOf(event), event);
  }
  const plans = await Promise.all(Array.from(occurrences.values(), async event => {
    if (event.all_day !== false) return [];
    const start = instant(event.start);
    const end = instant(event.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start <= nowMs) return [];
    const key = await calendarReminderKey(event);
    const action = calendarReminderAction(event);
    const reminders: InterviewReminder[] = [];
    for (const minutesBefore of leadMinutes) {
      const fireAtMs = start - minutesBefore * minuteMs;
      // Keep the final lead at its nominal time. Native deduplication can issue it once
      // when a new meeting is first seen (or a quiet session ends) within five minutes.
      if (minutesBefore !== 5 && fireAtMs <= nowMs) continue;
      const expiresAtMs = minutesBefore === 5 ? end : fireAtMs + 5 * minuteMs;
      reminders.push({ key: `${key}-${minutesBefore}`, fireAtMs, expiresAtMs, minutesBefore, action });
    }
    return reminders;
  }));
  return plans.flat().sort((a, b) => a.fireAtMs - b.fireAtMs || a.key.localeCompare(b.key));
}
