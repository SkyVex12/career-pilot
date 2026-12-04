import { describe, expect, it } from "vitest";
import { buildInterviewReminderPlan, calendarReminderKey, type InterviewReminderEvent } from "../src/interviewReminders";

const minute = 60_000;
const start = Date.parse("2026-12-03T15:00:00Z");
const now = start - 60 * minute;
const profile = "8fe85bab-9031-4f63-8b1a-f5941afd4a47";
const event: InterviewReminderEvent = {
  provider: "google", connection_id: "personal-account", calendar_id: "private@example.test",
  instance_id: "occurrence/#1", title: "Technical interview with Northwind",
  start: new Date(start).toISOString(), end: new Date(start + 30 * minute).toISOString(),
  all_day: false, setup_mode: null, setup_profile_id: null,
};

describe("calendar reminders", () => {
  it("produces a chronological 15, 10 and 5 minute plan without exposing calendar or invitation data", async () => {
    const plan = await buildInterviewReminderPlan([event], now);
    const digest = plan[0].key.split("-")[0];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await calendarReminderKey(event)).toBe(digest);
    expect(plan).toEqual([15, 10, 5].map(minutesBefore => ({
      key: `${digest}-${minutesBefore}`, fireAtMs: start - minutesBefore * minute, minutesBefore, action: "setup",
      expiresAtMs: minutesBefore === 5 ? Date.parse(event.end) : start - (minutesBefore - 5) * minute,
    })));
    const wire = JSON.stringify(plan);
    for (const field of [event.connection_id, event.calendar_id, event.instance_id, event.title]) {
      expect(wire).not.toContain(field);
    }
  });

  it.each([
    ["Catch up", "interview", profile, "start"], ["Project review", "work", profile, "start"],
    ["Interview", null, null, "setup"], ["Weekly review", null, null, "setup"],
    ["Design review", "work", null, "setup"], ["Planning", null, profile, "setup"],
    ["Status", "work", "wrong", "setup"], ["", null, null, "setup"],
  ] as const)("schedules %s with the action supported by its setup and profile", async (title, setup_mode, setup_profile_id, action) => {
    const plan = await buildInterviewReminderPlan([{ ...event, title, setup_mode, setup_profile_id }], now);
    expect(plan.map(entry => entry.action)).toEqual([action, action, action]);
    expect(JSON.stringify(plan)).not.toContain(profile);
  });

  it("schedules reminders for a CoRuby interview before any external calendar is connected", async () => {
    const local: InterviewReminderEvent = { ...event, provider: "coruby", calendar_id: "local",
      title: "Panel with hiring team", setup_mode: "interview" };
    expect((await buildInterviewReminderPlan([local], now)).map(item => item.minutesBefore)).toEqual([15, 10, 5]);
  });

  it.each([
    [16, [15, 10, 5]], [15, [10, 5]], [12, [10, 5]], [10, [5]], [5, [5]], [3, [5]], [0, []], [-10, []],
  ] as const)("plans only still-future alerts when refreshed %i minutes before the interview", async (remaining, leads) => {
    const plan = await buildInterviewReminderPlan([event], start - remaining * minute);
    expect(plan.map(entry => entry.minutesBefore)).toEqual(leads);
  });

  it("skips all-day events, invalid instants and incomplete identities", async () => {
    const invalid = [
      { all_day: true }, { start: "2026-12-03" }, { start: "2026-12-03T10:00:00" }, { start: "invalid" },
      { end: event.start }, { end: "2026-12-03T14:59:00Z" }, { end: "invalid" }, { end: "2026-12-04" },
      { connection_id: "" }, { calendar_id: "" }, { instance_id: "" },
    ];
    expect(await buildInterviewReminderPlan(invalid.map((data, i) => ({ ...event, instance_id: String(i), ...data })), now)).toEqual([]);
    await expect(buildInterviewReminderPlan([event], NaN)).rejects.toThrow("current time");
  });

  it("uses provider instants across the repeated hour at the end of daylight saving", async () => {
    const dst = { ...event, start: "2026-11-01T01:30:00-05:00" };
    const standard = { ...event, instance_id: "second", start: "2026-11-01T01:30:00-06:00" };
    const plan = await buildInterviewReminderPlan([standard, dst], Date.parse("2026-11-01T05:00:00Z"));
    expect(plan.filter(entry => entry.minutesBefore === 15).map(entry => new Date(entry.fireAtMs).toISOString()))
      .toEqual(["2026-11-01T06:15:00.000Z", "2026-11-01T07:15:00.000Z"]);
  });

  it("distinguishes providers, accounts, calendars, and recurring instances, including IDs containing separators", async () => {
    const variants: InterviewReminderEvent[] = [event,
      { ...event, provider: "outlook" }, { ...event, connection_id: "another-account" },
      { ...event, calendar_id: "other" }, { ...event, instance_id: "occurrence/#2" },
      { ...event, calendar_id: "foo/bar", instance_id: "baz" }, { ...event, calendar_id: "foo", instance_id: "bar/baz" },
    ];
    const plan = await buildInterviewReminderPlan([...variants, event], now);
    expect(plan).toHaveLength(3 * variants.length);
    expect(new Set(plan.map(entry => entry.key)).size).toBe(plan.length);
    expect(await buildInterviewReminderPlan([...variants].reverse(), now)).toEqual(plan);
  });

  it("updates the time and action under stable keys and drops cancelled occurrences", async () => {
    const cancelled = { ...event, instance_id: "cancelled" };
    const original = await buildInterviewReminderPlan([event, cancelled], now);
    const originalEvent = await buildInterviewReminderPlan([event], now);
    const moved = { ...event, title: "New title", setup_mode: "work" as const, setup_profile_id: profile,
      start: new Date(start + 90 * minute).toISOString(), end: new Date(start + 120 * minute).toISOString() };
    const replacement = await buildInterviewReminderPlan([moved], now);
    expect(replacement.map(entry => entry.key)).toEqual(originalEvent.map(entry => entry.key));
    expect(replacement.map(entry => entry.fireAtMs)).toEqual(originalEvent.map(entry => entry.fireAtMs + 90 * minute));
    expect(original.filter(entry => !replacement.some(current => current.key === entry.key))).toHaveLength(3);
    expect(replacement.map(item => item.action)).toEqual(["start", "start", "start"]);
    expect(await buildInterviewReminderPlan([], now)).toEqual([]);
  });
});
