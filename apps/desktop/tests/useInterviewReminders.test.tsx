import { webcrypto } from "node:crypto";
import { emit } from "@tauri-apps/api/event";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InterviewReminderEvent } from "../src/interviewReminders";
import { accountOf } from "../src/profiles";
import { useInterviewReminders } from "../src/useInterviewReminders";
import { SETTINGS, settingsView } from "./fixtures";
import { ipc } from "./ipc";

const host = vi.hoisted(() => ({ native: true }));
vi.mock("../src/api", async importOriginal => ({
  ...await importOriginal<typeof import("../src/api")>(),
  get inTauri() { return host.native; },
}));

const endpoint = "/calendars/interview-reminders";
const route = /^\/calendars\/interview-reminders$/;
const nativeCommand = "sync_calendar_interview_reminders";
const account = accountOf(settingsView({ signed_in_as: "me@example.test" }));
const otherAccount = accountOf(settingsView({ signed_in_as: "other@example.test" }));
const events = (instance_id = "private/invitation"): InterviewReminderEvent[] => [{
  provider: "outlook", connection_id: "private-account", calendar_id: "team@example.test", instance_id,
  start: new Date(Date.now() + 60 * 60_000).toISOString(), all_day: false,
  title: "Private recruiting discussion", setup_mode: "interview",
}];
const plans = () => ipc.calls.filter(call => call.cmd === nativeCommand).map(call => call.args);
const reads = () => ipc.calls.filter(call => call.cmd === "api_call" && call.args.path === endpoint);

function pendingSnapshot() {
  let resolve!: (result: { items: InterviewReminderEvent[] }) => void;
  const promise = new Promise<{ items: InterviewReminderEvent[] }>(done => { resolve = done; });
  return { promise, resolve };
}

async function notify(name: string) {
  await act(async () => { window.dispatchEvent(new Event(name)); });
}

beforeEach(() => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  host.native = true;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["visible", "hidden"] as const)("sends complete future alerts on a %s launch without waking the server", async visibility => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
  const [event] = events();
  ipc.api("GET", route, () => ({ items: [event] }));
  renderHook(() => useInterviewReminders(account));
  await waitFor(() => expect(plans()).toHaveLength(1));
  expect(reads().map(call => call.args)).toEqual([{ method: "GET", path: endpoint, body: null, refresh: true, wake: false }]);
  expect(plans()).toEqual([{ account, reminders: [15, 10, 5].map(minutesBefore => ({
    key: expect.stringMatching(new RegExp(`^[a-f0-9]{64}-${minutesBefore}$`)),
    fireAtMs: Date.parse(event.start) - minutesBefore * 60_000, minutesBefore,
  })) }]);
});

it.each([
  { platform: "MacIntel", native: true, account },
  { platform: "Win32", native: false, account },
  { platform: "Win32", native: true, account: null },
])("stays idle on $platform with native=$native, account=$account", async ({ platform, native, account }) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  host.native = native;
  renderHook(() => useInterviewReminders(account));
  await notify("online");
  await notify("copilot:calendar-changed");
  expect(reads()).toHaveLength(0);
  expect(plans()).toHaveLength(0);
});

it("throttles refocus after success, preserves schedules on read failure, and applies a later empty snapshot", async () => {
  let response: "connected" | "offline" | "removed" = "connected";
  ipc.api("GET", route, () => {
    if (response === "offline") throw Error("No connection");
    return { items: response === "removed" ? [] : events() };
  });
  renderHook(() => useInterviewReminders(account));
  await waitFor(() => expect(plans()).toHaveLength(1));
  await notify("focus");
  expect(reads()).toHaveLength(1);
  response = "offline";
  await notify("copilot:calendar-changed");
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(plans()).toHaveLength(1);
  response = "removed";
  await notify("online");
  await waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1]).toEqual({ account, reminders: [] });
});

it("rearms only remaining alerts on tray resume if the calendar is unavailable", async () => {
  const [event] = events();
  let offline = false;
  ipc.api("GET", route, () => {
    if (offline) throw Error("No connection");
    return { items: [event] };
  });
  renderHook(() => useInterviewReminders(account));
  await waitFor(() => expect(plans()).toHaveLength(1));
  const original = plans()[0].reminders as { minutesBefore: number }[];
  offline = true;
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(event.start) - 11 * 60_000);
  await act(async () => { await emit("copilot://background", {}); });
  await waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1]).toEqual({ account, reminders: original.filter(entry => entry.minutesBefore < 11) });
});

it("clears the scheduling-error indicator when Windows accepts a later reconciliation", async () => {
  let denied = true;
  ipc.api("GET", route, () => ({ items: [] }));
  ipc.handle(nativeCommand, () => { if (denied) throw Error("Notifications unavailable"); });
  const { result } = renderHook(() => useInterviewReminders(account));
  await waitFor(() => expect(result.current).toBe(true));
  denied = false;
  await notify("online");
  await waitFor(() => expect(result.current).toBe(false));
  expect(plans()).toHaveLength(2);
});

it("discards an earlier account’s pending response when a different account signs in", async () => {
  const old = pendingSnapshot();
  ipc.api("GET", route, () => reads().length === 1 ? old.promise : { items: [] });
  const { rerender } = renderHook(useInterviewReminders, { initialProps: account });
  await waitFor(() => expect(reads()).toHaveLength(1));
  rerender(otherAccount);
  await act(async () => old.resolve({ items: [] }));
  await waitFor(() => expect(plans()).toEqual([{ account: otherAccount, reminders: [] }]));
  expect(reads()).toHaveLength(2);
});

it("discards a pending snapshot on sign-out without submitting another schedule", async () => {
  const old = pendingSnapshot();
  ipc.api("GET", route, () => old.promise);
  const initialProps: { id: string | null } = { id: account };
  const { rerender } = renderHook(({ id }) => useInterviewReminders(id), { initialProps });
  await waitFor(() => expect(reads()).toHaveLength(1));
  rerender({ id: null });
  await act(async () => old.resolve({ items: [] }));
  expect(reads()).toHaveLength(1);
  expect(plans()).toHaveLength(0);
});

it("reads the replacement after a mutation during a request and never submits the obsolete plan", async () => {
  const old = pendingSnapshot();
  ipc.api("GET", route, () => reads().length === 1 ? old.promise : { items: events() });
  renderHook(() => useInterviewReminders(account));
  await waitFor(() => expect(reads()).toHaveLength(1));
  await notify("copilot:calendar-changed");
  await act(async () => old.resolve({ items: [] }));
  await waitFor(() => expect(plans()).toEqual([{ account, reminders: expect.arrayContaining([
    expect.objectContaining({ minutesBefore: 15 }),
  ]) }]));
  expect(reads()).toHaveLength(2);
});

it("never hands an old deployment’s plan to Windows when the same email switches deployments during hashing", async () => {
  ipc.api("GET", route, () => ({ items: reads().length === 1 ? events() : [] }));
  let complete!: (value: ArrayBuffer) => void;
  const hashing = vi.spyOn(webcrypto.subtle, "digest").mockImplementationOnce(() => new Promise<ArrayBuffer>(resolve => { complete = resolve; }));
  const otherDeployment = accountOf(settingsView({ signed_in_as: "me@example.test",
    settings: { ...SETTINGS, cloud_api_url: "https://another.example.test" } }));
  const { rerender } = renderHook(useInterviewReminders, { initialProps: account });
  await waitFor(() => expect(hashing).toHaveBeenCalledOnce());
  rerender(otherDeployment);
  await act(async () => complete(new ArrayBuffer(32)));
  await waitFor(() => expect(plans()).toEqual([{ account: otherDeployment, reminders: [] }]));
});
