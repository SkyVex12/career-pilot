import { StrictMode } from "react";
import { webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, expect, it, vi } from "vitest";
import { CalendarEventActions } from "../src/CalendarEventActions";
import { calendarReminderKey } from "../src/interviewReminders";
import { useCalendarReminderAction, type ReminderMeeting } from "../src/useCalendarReminderAction";
import { ipc } from "./ipc";

const start = Date.now() + 900_000;
const event: ReminderMeeting = {
  provider: "google", connection_id: "personal", calendar_id: "primary", instance_id: "abc", title: "Review",
  all_day: false, start: new Date(start).toISOString(), end: new Date(start + 3_600_000).toISOString(),
  setup_mode: "work", setup_profile_id: "988d157b-d3c1-4fea-a65c-0db5421effaa",
};
const scope = { accountScope: "account", profile: event.setup_profile_id };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("takes a cold or live click once when ready, using a fresh matching occurrence from this account", async () => {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Win32");
  vi.stubGlobal("crypto", webcrypto);
  const eventKey = await calendarReminderKey(event);
  const opens = vi.fn(), failure = vi.fn();
  let pending: { eventKey: string; startMs: number; action: string } | null = { eventKey, startMs: start, action: "setup" };
  ipc.handle("take_calendar_reminder_action", () => { const value = pending; pending = null; return value; });
  ipc.api("GET", /^\/calendars\/reminders$/, () => ({ items: [{ ...event, instance_id: "other" }, event] }));
  function Surface({ ready }: { ready: boolean }) {
    useCalendarReminderAction(scope.accountScope, ready, opens, failure);
    return null;
  }
  const { rerender } = render(<StrictMode><Surface ready={false} /></StrictMode>);
  expect(ipc.calls.some(c => c.cmd === "take_calendar_reminder_action")).toBe(false);
  rerender(<StrictMode><Surface ready /></StrictMode>);
  await waitFor(() => expect(opens).toHaveBeenCalledWith(event, "setup"));
  expect(opens).toHaveBeenCalledTimes(1);
  pending = { eventKey, startMs: start + 1, action: "start" };
  await act(async () => { await emit("copilot://calendar-reminder-action"); });
  await waitFor(() => expect(ipc.apiCalls("GET")).toHaveLength(2));
  expect(opens).toHaveBeenCalledTimes(1);
  pending = { eventKey, startMs: start, action: "start" };
  await act(async () => { await emit("copilot://calendar-reminder-action"); });
  await waitFor(() => expect(opens).toHaveBeenCalledWith(event, "start"));
  expect(opens).toHaveBeenCalledTimes(2);
  expect(failure).not.toHaveBeenCalled();
  expect(ipc.calls.filter(call => call.cmd === "api_call").every(call => call.args.accountScope === scope.accountScope)).toBe(true);
});

it("offers the existing guest and private-material choices before starting from a notification", async () => {
  const onStart = vi.fn();
  const context = { mode: "meeting", employer_id: "acme", guests: [{ email: "guest@example.test" }] };
  ipc.api("GET", /^\/calendars\/google\/context$/, () => ({ call_context: context, auto_import_materials: true, supports_call_materials: true }));
  render(<StrictMode><CalendarEventActions showLabels startFromReminder workspaceScope={scope} event={event} onStart={onStart} onEdit={vi.fn()} /></StrictMode>);
  fireEvent.click(await screen.findByRole("button", { name: "Start with guests" }));
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(event.title, context));
  expect(onStart).toHaveBeenCalledTimes(1);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  expect(ipc.calls.filter(call => call.cmd === "api_call").every(call => JSON.stringify(call.args.workspaceScope) === JSON.stringify(scope))).toBe(true);
});

it("opens occurrence setup when a clicked meeting no longer has a saved setup", async () => {
  const onStart = vi.fn(), onEdit = vi.fn();
  ipc.api("GET", /^\/calendars\/google\/context$/, () => ({ call_context: null, supports_series_setup: true, setup_version: "v3" }));
  render(<CalendarEventActions startFromReminder workspaceScope={scope} event={event} onStart={onStart} onEdit={onEdit} />);
  await waitFor(() => expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ instance_id: event.instance_id, context: null, scope: "occurrence" })));
  expect(onStart).not.toHaveBeenCalled();
});
