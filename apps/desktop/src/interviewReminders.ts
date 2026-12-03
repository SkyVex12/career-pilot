import type { CalendarEvent } from "./calendarEvents";

const leadMinutes = [15, 10, 5] as const;
const minuteMs = 60_000;

export type InterviewReminderEvent = {
  provider: CalendarEvent["provider"];
  connection_id: string;
  calendar_id: string;
  instance_id: string;
  start: string;
  all_day: boolean;
  title: string;
  setup_mode: "interview" | "work" | null;
};

export type InterviewReminder = {
  key: string;
  fireAtMs: number;
  minutesBefore: (typeof leadMinutes)[number];
};

// Preparation and debrief appointments often mention an interview in their titles.
const interviewWord = /\binterviews?\b/i;
const relatedMeeting = /\binterviews?[\s:–—-]+(?:prep(?:aration)?|debrief|feedback|training|practice|scheduling)\b|\b(?:prep(?:aration)?|debrief|feedback|training|practice)\s+(?:for|after|on)\s+(?:(?:an?|the|my|our)\s+)?interviews?\b/i;

function isInterview(event: InterviewReminderEvent) {
  if (event.setup_mode != null) return event.setup_mode === "interview";
  return interviewWord.test(event.title) && !relatedMeeting.test(event.title);
}

// The sync API normalizes timed events to ISO instants with an explicit offset.
// Keep date-only and timezone-less values out even if an older cache marked them as timed.
function instant(value: string) {
  return /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
}

/** Build a complete replacement from one successful account-wide interview reminder snapshot. */
export async function buildInterviewReminderPlan(events: readonly InterviewReminderEvent[], nowMs: number): Promise<InterviewReminder[]> {
  if (!Number.isFinite(nowMs)) throw new RangeError("An interview reminder plan needs a valid current time.");
  const occurrences = new Map<string, InterviewReminderEvent>();
  for (const event of events) {
    if (!event.connection_id || !event.calendar_id || !event.instance_id) continue;
    const identity = JSON.stringify([event.provider, event.connection_id, event.calendar_id, event.instance_id]);
    occurrences.set(identity, event);
  }
  const plans = await Promise.all(Array.from(occurrences, async ([identity, event]) => {
    if (event.all_day !== false || !isInterview(event)) return [];
    const start = instant(event.start);
    if (!Number.isFinite(start) || start - 5 * minuteMs <= nowMs) return [];
    // Provider IDs can contain calendar addresses. Only this opaque key leaves the renderer.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
    const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const reminders: InterviewReminder[] = [];
    for (const minutesBefore of leadMinutes) {
      const fireAtMs = start - minutesBefore * minuteMs;
      if (fireAtMs > nowMs) reminders.push({ key: `${key}-${minutesBefore}`, fireAtMs, minutesBefore });
    }
    return reminders;
  }));
  return plans.flat().sort((a, b) => a.fireAtMs - b.fireAtMs || a.key.localeCompare(b.key));
}
