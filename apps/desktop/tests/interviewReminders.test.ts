import { describe, expect, it } from "vitest";
import { buildInterviewReminderPlan, type InterviewReminderEvent } from "../src/interviewReminders";

const minute = 60_000;
const start = Date.parse("2026-12-03T15:00:00Z");
const now = start - 60 * minute;
const event: InterviewReminderEvent = {
  provider: "google", connection_id: "personal-account", calendar_id: "private@example.test",
  instance_id: "occurrence/#1", title: "Technical interview with Northwind",
  start: new Date(start).toISOString(), all_day: false, setup_mode: null,
};

describe("interview reminders", () => {
  it("produces a chronological 15, 10 and 5 minute plan without exposing calendar or invitation data", async () => {
    const plan = await buildInterviewReminderPlan([event], now);
    const digest = plan[0].key.split("-")[0];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan).toEqual([15, 10, 5].map(minutesBefore => ({
      key: `${digest}-${minutesBefore}`, fireAtMs: start - minutesBefore * minute, minutesBefore,
    })));
    const wire = JSON.stringify(plan);
    for (const field of [event.connection_id, event.calendar_id, event.instance_id, event.title]) {
      expect(wire).not.toContain(field);
    }
  });

  it.each([
    ["Catch up", "interview", true], ["Interview prep", "interview", true],
    ["Technical INTERVIEW – Systems", null, true], ["Panel interviews", null, true],
    ["Interviewer planning", null, false], ["Preinterview tests", null, false],
    ["Interview preparation", null, false], ["Interview: debrief", null, false],
    ["Prep for the interview", null, false], ["Weekly review", null, false],
    ["Interview with Northwind", "work", false],
  ] as const)("classifies %s using its saved setup when present", async (title, setup_mode, expected) => {
    expect(await buildInterviewReminderPlan([{ ...event, title, setup_mode }], now)).toHaveLength(expected ? 3 : 0);
  });

  it("schedules reminders for a CoRuby interview before any external calendar is connected", async () => {
    const local: InterviewReminderEvent = { ...event, provider: "coruby", calendar_id: "local",
      title: "Panel with hiring team", setup_mode: "interview" };
    expect((await buildInterviewReminderPlan([local], now)).map(item => item.minutesBefore)).toEqual([15, 10, 5]);
  });

  it.each([
    [16, [15, 10, 5]], [15, [10, 5]], [12, [10, 5]], [10, [5]], [5, []], [0, []], [-10, []],
  ] as const)("plans only still-future alerts when refreshed %i minutes before the interview", async (remaining, leads) => {
    const plan = await buildInterviewReminderPlan([event], start - remaining * minute);
    expect(plan.map(entry => entry.minutesBefore)).toEqual(leads);
  });

  it("skips all-day events, invalid instants and incomplete identities", async () => {
    const invalid = [
      { all_day: true }, { start: "2026-12-03" }, { start: "2026-12-03T10:00:00" }, { start: "invalid" },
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

  it("replaces moved times under the same keys and omits cancelled or reclassified occurrences on the next snapshot", async () => {
    const cancelled = { ...event, instance_id: "cancelled" };
    const original = await buildInterviewReminderPlan([event, cancelled], now);
    const originalEvent = await buildInterviewReminderPlan([event], now);
    const moved = { ...event, title: "New title", setup_mode: "interview" as const, start: new Date(start + 90 * minute).toISOString() };
    const replacement = await buildInterviewReminderPlan([moved], now);
    expect(replacement.map(entry => entry.key)).toEqual(originalEvent.map(entry => entry.key));
    expect(replacement.map(entry => entry.fireAtMs)).toEqual(originalEvent.map(entry => entry.fireAtMs + 90 * minute));
    expect(original.filter(entry => !replacement.some(current => current.key === entry.key))).toHaveLength(3);
    expect(await buildInterviewReminderPlan([{ ...event, setup_mode: "work" }], now)).toEqual([]);
    expect(await buildInterviewReminderPlan([], now)).toEqual([]);
  });
});
