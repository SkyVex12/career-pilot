import { webcrypto } from "node:crypto";
import { emit } from "@tauri-apps/api/event";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InterviewReminderEvent } from "../src/interviewReminders";
import { useInterviewReminders } from "../src/useInterviewReminders";
import { useProfiles } from "../src/profiles";
import { ipc } from "./ipc";

const host = vi.hoisted(() => ({ native: true }));
vi.mock("../src/api", async importOriginal => ({
  ...await importOriginal<typeof import("../src/api")>(),
  get inTauri() { return host.native; },
}));

const endpoint = "/calendars/reminders";
const route = /^\/calendars\/reminders$/;
const nativeCommand = "sync_calendar_interview_reminders";
const accountScope = "7";
const nextLoginScope = "8";
const events = (instance_id = "private/invitation"): InterviewReminderEvent[] => [{
  provider: "outlook", connection_id: "private-account", calendar_id: "team@example.test", instance_id,
  start: new Date(Date.now() + 60 * 60_000).toISOString(), end: new Date(Date.now() + 90 * 60_000).toISOString(), all_day: false,
  title: "Private recruiting discussion", setup_mode: "interview",
  setup_profile_id: "8fe85bab-9031-4f63-8b1a-f5941afd4a47",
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

it.each([
  { visibility: "visible", scope: accountScope },
  { visibility: "hidden", scope: "0" },
] as const)("sends complete future alerts on a $visibility launch under login revision $scope", async ({ visibility, scope }) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
  const [event] = events();
  ipc.api("GET", route, () => ({ items: [event] }));
  renderHook(() => useInterviewReminders(scope));
  await waitFor(() => expect(plans()).toHaveLength(1));
  expect(reads().map(call => call.args)).toEqual([{ method: "GET", path: endpoint, body: null, refresh: true, wake: false, accountScope: scope }]);
  expect(plans()).toEqual([{ accountScope: scope, reminders: [15, 10, 5].map(minutesBefore => ({
    key: expect.stringMatching(new RegExp(`^[a-f0-9]{64}-${minutesBefore}$`)),
    fireAtMs: Date.parse(event.start) - minutesBefore * 60_000, minutesBefore, action: "start",
    expiresAtMs: minutesBefore === 5 ? Date.parse(event.end) : Date.parse(event.start) - (minutesBefore - 5) * 60_000,
  })) }]);
});

it.each([
  { platform: "MacIntel", native: true, scope: accountScope },
  { platform: "Win32", native: false, scope: accountScope },
  { platform: "Win32", native: true, scope: null },
])("stays idle on $platform with native=$native, scope=$scope", async ({ platform, native, scope }) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  host.native = native;
  renderHook(() => useInterviewReminders(scope));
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
  renderHook(() => useInterviewReminders(accountScope));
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
  expect(plans()[1]).toEqual({ accountScope, reminders: [] });
});

it("rearms only remaining alerts on tray resume if the calendar is unavailable", async () => {
  const [event] = events();
  let offline = false;
  ipc.api("GET", route, () => {
    if (offline) throw Error("No connection");
    return { items: [event] };
  });
  renderHook(() => useInterviewReminders(accountScope));
  await waitFor(() => expect(plans()).toHaveLength(1));
  const original = plans()[0].reminders as { minutesBefore: number }[];
  offline = true;
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(event.start) - 11 * 60_000);
  await act(async () => { await emit("copilot://background", {}); });
  await waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1]).toEqual({ accountScope, reminders: original.filter(entry => entry.minutesBefore < 11) });
});

it("refreshes background meetings without waking a sleeping server", async () => {
  const { setInterval: original } = window;
  let refresh: (() => void) | undefined;
  vi.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
    if (delay === 120_000 && typeof handler === "function") {
      refresh = () => handler();
    }
    return original.call(window, handler, delay, ...args);
  });
  const [event] = events();
  ipc.api("GET", route, () => ({ items: reads().length === 1 ? [] : [event] }));
  renderHook(() => useInterviewReminders(accountScope));
  await waitFor(() => expect(plans()).toHaveLength(1));
  expect(refresh).toBeTypeOf("function");
  await act(async () => refresh?.());
  await waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1].reminders).toHaveLength(3);
  expect(reads()[1].args.wake).toBe(false);
});

it("reconciles the final lead after a session ends even while offline", async () => {
  const [event] = events();
  const start = Date.parse(event.start);
  let offline = false;
  ipc.api("GET", route, () => {
    if (offline) throw Error("Offline");
    return { items: [event] };
  });
  renderHook(() => useInterviewReminders(accountScope));
  await waitFor(() => expect(plans()).toHaveLength(1));
  offline = true;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start - 2 * 60_000);
  await act(async () => { await emit("copilot://calendar-reminders-resumed", {}); });
  await waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1].reminders).toEqual([expect.objectContaining({ fireAtMs: start - 5 * 60_000, minutesBefore: 5 })]);
  clock.mockReturnValue(start);
  await act(async () => { await emit("copilot://calendar-reminders-resumed", {}); });
  await waitFor(() => expect(plans()).toHaveLength(3));
  expect(plans()[2].reminders).toEqual([]);
});

it("clears the scheduling-error indicator when Windows accepts a later reconciliation", async () => {
  let denied = true;
  ipc.api("GET", route, () => ({ items: [] }));
  ipc.handle(nativeCommand, () => { if (denied) throw Error("Notifications unavailable"); });
  const { result } = renderHook(() => useInterviewReminders(accountScope));
  await waitFor(() => expect(result.current).toBe(true));
  denied = false;
  await notify("online");
  await waitFor(() => expect(result.current).toBe(false));
  expect(plans()).toHaveLength(2);
});

it("shows an initial snapshot failure until a calendar refresh successfully schedules reminders", async () => {
  ipc.api("GET", route, () => { throw Error("offline"); });
  const { result } = renderHook(() => useInterviewReminders(accountScope));
  await waitFor(() => expect(result.current).toBe(true));
  expect(plans()).toHaveLength(0);
  ipc.api("GET", route, () => ({ items: events() }));
  await notify("copilot:calendar-changed");
  await waitFor(() => expect(result.current).toBe(false));
  expect(plans()).toHaveLength(1);
});

it("updates reminder actions in focus when access to the profile that owns the setup is revoked", async () => {
  let hasAccess = true;
  const me = { id: "me", me: true, name: "Me" }, work = { id: "work", me: false, name: "Work" };
  ipc.api("GET", /^\/profiles$/, () => ({ items: hasAccess ? [me, work] : [me] }));
  ipc.api("GET", route, () => ({ items: events().map(event => hasAccess ? event : { ...event, setup_profile_id: null }) }));
  const { result } = renderHook(() => {
    useInterviewReminders(accountScope);
    return useProfiles(true, null, accountScope);
  });
  await waitFor(() => expect(result.current.state.profiles).toHaveLength(2));
  await waitFor(() => expect(plans()).toHaveLength(1));
  await act(async () => result.current.reload());
  expect(reads()).toHaveLength(1);
  hasAccess = false;
  await act(async () => result.current.reload());
  await waitFor(() => expect(plans()).toHaveLength(2));
  expect(plans()[1].reminders).toEqual([15, 10, 5].map(minutesBefore =>
    expect.objectContaining({ minutesBefore, action: "setup" })));
});

it("discards an empty response from the retired login revision when a new login is ready", async () => {
  const old = pendingSnapshot();
  ipc.api("GET", route, () => reads().length === 1 ? old.promise : { items: [] });
  const { rerender } = renderHook(useInterviewReminders, { initialProps: accountScope });
  await waitFor(() => expect(reads()).toHaveLength(1));
  rerender(nextLoginScope);
  await act(async () => old.resolve({ items: [] }));
  await waitFor(() => expect(plans()).toEqual([{ accountScope: nextLoginScope, reminders: [] }]));
  expect(reads().map(call => call.args.accountScope)).toEqual([accountScope, nextLoginScope]);
});

it("discards a pending snapshot on sign-out without submitting another schedule", async () => {
  const old = pendingSnapshot();
  ipc.api("GET", route, () => old.promise);
  const initialProps: { scope: string | null } = { scope: accountScope };
  const { rerender } = renderHook(({ scope }) => useInterviewReminders(scope), { initialProps });
  await waitFor(() => expect(reads()).toHaveLength(1));
  rerender({ scope: null });
  await act(async () => old.resolve({ items: [] }));
  expect(reads()).toHaveLength(1);
  expect(plans()).toHaveLength(0);
});

it("reads the replacement after a mutation during a request and never submits the obsolete plan", async () => {
  const old = pendingSnapshot();
  ipc.api("GET", route, () => reads().length === 1 ? old.promise : { items: events() });
  renderHook(() => useInterviewReminders(accountScope));
  await waitFor(() => expect(reads()).toHaveLength(1));
  await notify("copilot:calendar-changed");
  await act(async () => old.resolve({ items: [] }));
  await waitFor(() => expect(plans()).toEqual([{ accountScope, reminders: expect.arrayContaining([
    expect.objectContaining({ minutesBefore: 15 }),
  ]) }]));
  expect(reads()).toHaveLength(2);
});

it("never hands a retired login’s plan to Windows when the same email signs in again during hashing", async () => {
  ipc.api("GET", route, () => ({ items: reads().length === 1 ? events() : [] }));
  let complete!: (value: ArrayBuffer) => void;
  const hashing = vi.spyOn(webcrypto.subtle, "digest").mockImplementationOnce(() => new Promise<ArrayBuffer>(resolve => { complete = resolve; }));
  const login = { signed_in_as: "me@example.test", account_scope: accountScope };
  const { rerender } = renderHook(view => useInterviewReminders(view.account_scope), { initialProps: login });
  await waitFor(() => expect(hashing).toHaveBeenCalledOnce());
  rerender({ ...login, account_scope: nextLoginScope });
  await act(async () => complete(new ArrayBuffer(32)));
  await waitFor(() => expect(plans()).toEqual([{ accountScope: nextLoginScope, reminders: [] }]));
  expect(reads().map(call => call.args.accountScope)).toEqual([accountScope, nextLoginScope]);
});
