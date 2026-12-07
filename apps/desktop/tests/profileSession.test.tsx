import { emit } from "@tauri-apps/api/event";
import { webcrypto } from "node:crypto";
import { mockWindows } from "@tauri-apps/api/mocks";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import { calendarReminderKey } from "../src/interviewReminders";
import type { Numbered, Profile, SessionDetail } from "../src/api";
import { registerPracticePause } from "../src/practiceAudio";
import { useProfiles, type ProfileState } from "../src/profiles";
import { initial, postCallFor, useSession } from "../src/session";
import { settingsView } from "./fixtures";
import { ipc } from "./ipc";

// Keep the real App, profile/session hooks and call screens. Only the shell's window
// controls are replaced so the test can switch profiles even on the ended-call screen.
vi.mock("../src/Shell", () => ({
  Shell: ({ children, profiles, onTab, onSwitchProfile, profileError }: { children: ReactNode; profiles: ProfileState; onTab: (tab: "calendar") => void; onSwitchProfile: (id: string | null) => void; profileError: string | null }) => <>
    <output aria-label="Current profile">{profiles.here}</output>
    <button onClick={() => onTab("calendar")}>Open calendar</button>
    {profiles.profiles.map(profile => <button key={profile.id} disabled={profiles.switching} onClick={() => onSwitchProfile(profile.id)}>Use {profile.name}</button>)}
    {profileError && <div role="alert">{profileError}</div>}
    {children}
  </>,
  WorkspaceMenu: () => null,
  WorkspaceProfileSwitch: () => null,
  useWorkspaceCompactWindow: () => {},
  useWorkspaceCallBusy: () => {},
  useWorkspaceOpenQuickSettings: () => null,
}));

// Load the real lazy screens before interaction deadlines; cold Vite transforms can
// exceed Testing Library's default wait on a busy CI runner.
beforeAll(async () => {
  await Promise.all([import("../src/SessionDetail"), import("../src/SettingsScreen")]);
});

const me: Profile = { id: "account", name: "Dana", me: true, career_os_user_id: null };
const other: Profile = { id: "other", name: "Alex", me: false, career_os_user_id: "alex" };
const ended: Numbered[] = [
  { n: 0, event: { kind: "connection", state: { state: "live", session_id: "previous-call", resumed: false } } },
  { n: 1, event: { kind: "stopped", reason: "ended" } },
];
const detail: SessionDetail = {
  id: "previous-call", mode: "interview", title: null, platform: null,
  job_id: null, interview_id: null, employer_id: null, store_transcript: false,
  started_at: "2026-11-18T18:00:00Z", ended_at: "2026-11-18T18:10:00Z",
  billed_seconds: 600, me_audio_status: "live", status: "ready",
  outputs: { summary: "The previous profile's completed session." }, questions: 0,
};

async function expectVisibleAgenda(expected: string) {
  const toggle = await screen.findByText("Agenda", { selector: "summary strong" });
  if (!toggle.closest("details")?.open) await userEvent.click(toggle);
  const field = await screen.findByRole("textbox", { name: "Agenda" });
  expect(field).toBeVisible();
  await waitFor(() => expect(field).toHaveValue(expected));
}

function appRoutes(failSwitch = false) {
  mockWindows("main");
  let selected: string | null = null;
  const requestedFor: (string | null)[] = [];
  ipc.handle("get_settings", () => settingsView());
  ipc.handle("snapshot", () => [ended, false, 2]);
  ipc.handle("update_status", () => ({ state: "none" }));
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
  ipc.handle("set_profile", ({ profile }) => {
    if (failSwitch) throw "end the session first";
    selected = profile as string | null;
    // Deliberately delay the native context_reset event: App must clear the previous
    // session before its keyed profile screens remount, independently of event timing.
  });
  ipc.api("GET", /^\/profiles$/, () => ({ items: [me, other] }));
  ipc.api("GET", /^\/career-os\/connection$/, () => ({ connected: true, available: true }));
  ipc.api("GET", /^\/applications$/, () => ({ applications: [] }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [] }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
  ipc.api("GET", /^\/sessions\/previous-call$/, () => {
    requestedFor.push(selected);
    if (selected !== null) throw "Session not found (HTTP 404)";
    return detail;
  });
  return requestedFor;
}

describe("profile session boundaries", () => {
  it("clears the previous profile's calendar account before the new profile finishes loading", async () => {
    appRoutes();
    ipc.handle("snapshot", () => [[], false, 0]);
    ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [] }));
    ipc.api("GET", /^\/calendars$/, () => ({ items: [{ provider: "google", available: true, connected: true,
      connection_id: "personal", account_label: "Dana account", status: "active",
      calendars: [{ id: "primary", name: "Dana calendar" }], selected_calendars: ["primary"], last_sync_at: new Date().toISOString() }] }));

    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent(me.id));
    await userEvent.click(screen.getByRole("button", { name: "Open calendar" }));
    const accountName = "Manage Google Calendar · Dana account";
    await userEvent.click(await screen.findByRole("button", { name: accountName }));
    expect(screen.getByRole("checkbox", { name: "Dana calendar" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: accountName })).toBeVisible();
    let finishRead!: () => void;
    const pending = new Promise<void>(resolve => { finishRead = resolve; });
    ipc.api("GET", /^\/calendars$/, async () => { await pending; return { items: [] }; });
    await userEvent.click(screen.getByRole("button", { name: "Use Alex" }));
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent(other.id));
    expect(screen.queryByText("Dana calendar")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: accountName })).not.toBeInTheDocument();
    await act(async () => finishRead());
    expect(await screen.findByRole("button", { name: "Add calendar account" })).toBeVisible();
  });

  it("opens notification setup under its owner and normalizes Me when starting from a later notification", async () => {
    appRoutes();
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    vi.stubGlobal("crypto", webcrypto);
    try {
      const meId = "0a2e49de-e4f2-47ea-9145-ae8283ebf03a", otherId = "fc713ef0-cb61-4698-b4dd-c94456ba5a20";
      ipc.handle("get_settings", () => ({ ...settingsView(), account_scope: "owner-scope" }));
      ipc.handle("snapshot", () => [[], false, 0]);
      ipc.api("GET", /^\/profiles$/, () => ({ items: [{ ...me, id: meId }, { ...other, id: otherId }] }));
      ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }] }));
      ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
      ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
      ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [] }));
      const start = Date.now() + 15 * 60_000;
      const event = { provider: "outlook" as const, connection_id: "office", calendar_id: "team", instance_id: "review",
        title: "Notification meeting", start: new Date(start).toISOString(), end: new Date(start + 3600_000).toISOString(),
        all_day: false, setup_mode: "work", setup_profile_id: otherId };
      const eventKey = await calendarReminderKey(event);
      let pending: string | null = "setup";
      ipc.handle("take_calendar_reminder_action", () => {
        const action = pending; pending = null;
        return action ? { eventKey, startMs: start, action } : null;
      });
      ipc.api("GET", /^\/calendars\/reminders$/, () => ({ items: [event] }));
      const context = { mode: "meeting", employer_id: null, agenda: "From the reminder", guests: [{ email: "guest@example.test" }] };
      ipc.api("GET", /^\/calendars\/outlook\/context$/, () => ({ call_context: context, setup_version: "v1", supports_call_materials: true, auto_import_materials: true }));
      render(<App />);
      await expectVisibleAgenda(context.agenda);
      expect(screen.getByRole("heading", { name: event.title })).toBeVisible();
      expect(screen.getByLabelText("Current profile")).toHaveTextContent(otherId);
      event.setup_profile_id = meId; pending = "start";
      await act(async () => { await emit("copilot://calendar-reminder-action"); });
      expect(await screen.findByRole("button", { name: "Start with guests" })).toBeVisible();
      expect(screen.getByLabelText("Current profile")).toHaveTextContent(meId);
      const requests = ipc.calls.filter(call => call.cmd === "api_call" && String(call.args.path).includes("/outlook/context"));
      expect(requests[0].args.workspaceScope).toEqual({ accountScope: "owner-scope", profile: otherId });
      expect(requests[requests.length - 1]?.args.workspaceScope).toEqual({ accountScope: "owner-scope", profile: null });
      expect(ipc.calls.some(call => call.cmd === "start_session")).toBe(false);
    } finally {
      platform.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("waits for the native session snapshot and leaves an active session open on a reminder click", async () => {
    appRoutes();
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    vi.stubGlobal("crypto", webcrypto);
    try {
      let finish!: () => void;
      ipc.handle("get_settings", () => ({ ...settingsView(), account_scope: "owner-scope" }));
      ipc.handle("snapshot", () => new Promise(resolve => { finish = () => resolve([[], true, 0]); }));
      const start = Date.now() + 15 * 60_000, event = {
        provider: "google" as const, connection_id: "work", calendar_id: "primary", instance_id: "one", title: "Later meeting",
        start: new Date(start).toISOString(), end: new Date(start + 3600_000).toISOString(), all_day: false, setup_mode: null, setup_profile_id: null,
      };
      const eventKey = await calendarReminderKey(event);
      ipc.handle("take_calendar_reminder_action", () => ({ eventKey, startMs: start, action: "setup" }));
      ipc.api("GET", /^\/calendars\/reminders$/, () => ({ items: [event] }));
      render(<App />);
      await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent(me.id));
      expect(ipc.calls.some(call => call.cmd === "take_calendar_reminder_action")).toBe(false);
      await act(async () => finish());
      expect(await screen.findByRole("button", { name: /End session/ })).toBeVisible();
      await act(async () => { await emit("copilot://calendar-reminder-action"); });
      expect(ipc.calls.some(call => call.cmd === "take_calendar_reminder_action")).toBe(false);
      expect(screen.queryByRole("heading", { name: event.title })).toBeNull();
      expect(ipc.calls.some(call => call.cmd === "set_profile" || call.cmd === "start_session")).toBe(false);
    } finally { platform.mockRestore(); vi.unstubAllGlobals(); }
  });

  it("drops a late launch and keeps the same event open with the newly selected profile’s setup", async () => {
    appRoutes();
    ipc.handle("get_settings", () => ({ ...settingsView(), account_scope: "owner-scope" }));
    ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }] }));
    ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
    ipc.handle("snapshot", () => [[], false, 0]);
    let profile: string | null = null;
    let finishSwitch: (() => void) | undefined, finishRead: (() => void) | undefined;
    ipc.handle("set_profile", async args => {
      profile = args.profile as string | null;
      if (profile) await new Promise<void>(resolve => { finishSwitch = resolve; });
    });
    const localDay = new Date();
    const at = (hour: number) => new Date(localDay.getFullYear(), localDay.getMonth(), localDay.getDate(), hour).toISOString();
    const setup = { mode: "meeting", employer_id: null, agenda: "Dana's weekly plan" };
    let editing = false;
    const observation = { provider: "outlook", connection_id: "team-account", calendar_id: "team", account_label: "Team account", calendar_name: "Team" };
    ipc.api("GET", /^\/calendars$/, () => ({ items: [{ ...observation, available: true, connected: true, status: "active",
      selected_calendars: ["team"], calendars: [{ id: "team", name: "Team" }], last_sync_at: new Date().toISOString() }] }));
    ipc.api("GET", /^\/meeting-preparation$/, () => ({ items: [], connections: [] }));
    ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [{ ...observation, instance_id: "review", title: "Shared review", start: at(10), end: at(11),
      is_recurring: true, all_day: false, call_context: profile ? null : setup }] }));
    ipc.api("GET", /^\/calendars\/outlook\/context$/, async () => {
      if (profile) return { call_context: null, setup_version: "alex-v1" };
      if (editing) return { call_context: setup, setup_version: "dana-v2" };
      await new Promise<void>(resolve => { finishRead = resolve; });
      return { call_context: setup };
    });
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
    await userEvent.click(screen.getByRole("button", { name: "Open calendar" }));
    const agenda = () => within(screen.getByRole("region", { name: "Day agenda" }));
    const accountTile = () => screen.findByRole("button", { name: /Manage Outlook Calendar.*Team account/ });
    expect(await accountTile()).toBeVisible();
    await userEvent.click(await agenda().findByRole("button", { name: "Start session" }));
    await waitFor(() => expect(finishRead).toBeDefined());
    await userEvent.click(screen.getByRole("button", { name: "Use Alex" }));
    expect(screen.getByRole("button", { name: "Use Dana" })).toBeDisabled();
    await act(async () => finishRead!());
    await act(async () => finishSwitch!());
    expect(await accountTile()).toBeVisible();
    expect(await agenda().findByRole("button", { name: /Shared review.*Recurring/ })).toBeVisible();
    expect(agenda().queryByRole("button", { name: "Start session" })).toBeNull();
    await userEvent.click(agenda().getByRole("button", { name: "Add session context" }));
    expect(await screen.findByRole("heading", { name: "Shared review" })).toBeVisible();
    editing = true;
    await userEvent.click(screen.getByRole("button", { name: "Use Dana" }));
    await expectVisibleAgenda("Dana's weekly plan");
    expect(screen.getByRole("heading", { name: "Shared review" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Save setup" })).toBeEnabled();
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
    ipc.api("PUT", /^\/calendars\/outlook\/context$/, () => ({}));
    await userEvent.click(screen.getByRole("button", { name: "Save setup" }));
    await waitFor(() => expect(ipc.apiCalls("PUT")[0]?.body).toMatchObject({
      instance_id: "review", expected_setup_version: "dana-v2", call_context: { agenda: "Dana's weekly plan" },
    }));
    expect(await accountTile()).toBeVisible();
    expect(ipc.calls.some(call => call.cmd === "start_session")).toBe(false);
  });

  it("keeps series scope through a failed profile read and ignores its late retry after switching back", async () => {
    appRoutes();
    ipc.handle("snapshot", () => [[], false, 0]);
    let profile: string | null = null, attempts = 0, finish!: () => void;
    ipc.handle("set_profile", args => { profile = args.profile as string | null; });
    ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
    ipc.api("GET", /^\/meeting-preparation$/, () => ({ items: [], connections: [] }));
    const start = new Date();
    start.setHours(9, 0, 0, 0);
    const mySetup = { mode: "meeting", employer_id: null, agenda: "Dana’s saved agenda" };
    ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [{
      provider: "outlook", connection_id: "office", calendar_id: "team", instance_id: "review", title: "Weekly review",
      start: start.toISOString(), end: new Date(+start + 3600000).toISOString(), all_day: false,
      is_recurring: true, supports_series_setup: true, call_context: mySetup,
    }] }));
    ipc.api("GET", /^\/calendars\/outlook\/context$/, async () => {
      if (!profile) return { call_context: mySetup, supports_series_setup: true, setup_version: "dana" };
      if (++attempts === 1) throw "temporary failure";
      await new Promise<void>(resolve => { finish = resolve; });
      return { call_context: { ...mySetup, agenda: "Alex’s saved agenda" }, supports_series_setup: true };
    });
    render(<App />);
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
    await user.click(screen.getByRole("button", { name: "Open calendar" }));
    await user.click(await screen.findByRole("button", { name: "Edit session context" }));
    await user.click(await screen.findByRole("menuitem", { name: "Entire series" }));
    await expectVisibleAgenda("Dana’s saved agenda");
    await user.click(screen.getByRole("button", { name: "Use Alex" }));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Weekly review" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save setup" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    await user.click(screen.getByRole("button", { name: "Use Dana" }));
    await expectVisibleAgenda("Dana’s saved agenda");
    await act(async () => finish());
    expect(screen.queryByDisplayValue("Alex’s saved agenda")).toBeNull();
    expect(screen.getByText("Outlook Calendar · Entire series")).toBeVisible();
  });

  it("cancels a claimed calendar launch if audio preparation finishes during a profile switch", async () => {
    appRoutes();
    ipc.handle("snapshot", () => [[], false, 0]);
    let finishSwitch!: () => void;
    ipc.handle("set_profile", () => new Promise<void>(resolve => { finishSwitch = resolve; }));
    ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
    ipc.api("GET", /^\/meeting-preparation$/, () => ({ items: [], connections: [] }));
    const callContext = { mode: "interview", application_id: null };
    const start = new Date();
    start.setHours(10, 0, 0, 0);
    ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [{
      provider: "google", connection_id: "personal", calendar_id: "primary", instance_id: "interview",
      title: "Panel interview", start: start.toISOString(), end: new Date(+start + 3600000).toISOString(),
      all_day: false, call_context: callContext,
    }] }));
    ipc.api("GET", /^\/calendars\/google\/context$/, () => ({
      call_context: callContext, calendar_material_id: "d5606ba7-b4b4-41d0-bd41-5bac71523ad1",
    }));
    ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }] }));
    ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
    let finishPreparation!: () => void;
    const unregister = registerPracticePause(() => new Promise<void>(resolve => { finishPreparation = resolve; }));
    try {
      render(<App />);
      await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
      await userEvent.click(screen.getByRole("button", { name: "Open calendar" }));
      const agenda = await screen.findByRole("region", { name: "Day agenda" });
      await userEvent.click(await within(agenda).findByRole("button", { name: "Start session" }));
      await waitFor(() => expect(finishPreparation).toBeTypeOf("function"));
      await userEvent.click(screen.getByRole("button", { name: "Use Alex" }));
      expect(screen.getByRole("button", { name: "Use Dana" })).toBeDisabled();
      await act(async () => finishPreparation());
      expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(0);
      await act(async () => finishSwitch());
      await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("other"));
      expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(0);
    } finally { unregister(); }
  });

  it("defers profile and link discovery until a hidden startup becomes visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      appRoutes();
      ipc.handle("snapshot", () => [[], false, 0]);
      render(<App />);
      await act(async () => {});
      expect(ipc.apiCalls("GET").filter(call => ["/profiles", "/career-os/connection"].includes(call.path))).toHaveLength(0);
      expect(ipc.calls.filter(call => call.cmd === "api_call" && call.args.method === "GET").every(call => call.args.wake === false)).toBe(true);
      await act(async () => { visibility.mockReturnValue("visible"); document.dispatchEvent(new Event("visibilitychange")); });
      await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
      expect(ipc.apiCalls("GET").filter(call => call.path === "/profiles")).toHaveLength(1);
      expect(ipc.apiCalls("GET").filter(call => call.path === "/career-os/connection")).toHaveLength(1);
    } finally { visibility.mockRestore(); }
  });

  it("returns to setup after switching profiles without opening the previous profile's ended call", async () => {
    const requestedFor = appRoutes();
    // The review opens only for a call ending in this app lifetime.
    ipc.handle("snapshot", () => [[ended[0]], true, 1]);
    render(<App />);
    await screen.findByRole("button", { name: /End session/ });
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
    await act(() => emit("copilot://event", ended[1]));
    expect(await screen.findByText(detail.outputs.summary!)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Use Alex" }));
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("other"));
    expect(await screen.findByRole("button", { name: /^Start session/ })).toBeInTheDocument();
    expect(screen.queryByText(detail.outputs.summary!)).not.toBeInTheDocument();
    expect(screen.queryByText(/This session no longer exists/)).not.toBeInTheDocument();
    expect(requestedFor).not.toContain("other");
    const requestsAfterSwitch = requestedFor.length;
    await userEvent.click(screen.getByRole("button", { name: "Use Dana" }));
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
    expect(screen.queryByText(detail.outputs.summary!)).not.toBeInTheDocument();
    expect(requestedFor).toHaveLength(requestsAfterSwitch);
  });

  it("keeps the current profile and ended-call screen when native switching fails", async () => {
    appRoutes(true);
    // The review opens only for a call ending in this app lifetime.
    ipc.handle("snapshot", () => [[ended[0]], true, 1]);
    render(<App />);
    await screen.findByRole("button", { name: /End session/ });
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));
    await act(() => emit("copilot://event", ended[1]));
    expect(await screen.findByText(detail.outputs.summary!)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Use Alex" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("end the session first");
    expect(screen.getByLabelText("Current profile")).toHaveTextContent("account");
    expect(screen.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(detail.outputs.summary!)).toBeInTheDocument();
  });

  it("does not reset the selected profile when an automatic fallback is refused during a call", async () => {
    ipc.api("GET", /^\/profiles$/, () => { throw "Profile unavailable (HTTP 403)"; });
    ipc.handle("set_profile", () => { throw "end the session first"; });
    const changed = vi.fn();
    const { result } = renderHook(() => useProfiles(true, "other", "cloud:dana", changed));
    await waitFor(() => expect(ipc.calls.some(call => call.cmd === "set_profile")).toBe(true));
    expect(result.current.state.current).toBe("other");
    expect(changed).not.toHaveBeenCalled();
  });

  it("applies a context reset after a delayed old snapshot, ignores stale events, and accepts the next call", async () => {
    let complete!: (snapshot: [Numbered[], boolean, number]) => void;
    ipc.handle("snapshot", () => new Promise(resolve => { complete = resolve; }));
    const { result } = renderHook(useSession);
    await waitFor(() => expect(ipc.calls.some(call => call.cmd === "snapshot")).toBe(true));
    await act(() => emit("copilot://event", { n: 2, event: { kind: "context_reset" } }));
    await act(async () => complete([ended, false, 2]));
    expect(result.current[0]).toEqual(initial);
    expect(postCallFor(result.current[0])).toBeNull();

    await act(() => emit("copilot://event", ended[1]));
    expect(result.current[0]).toEqual(initial);
    await act(() => emit("copilot://event", { n: 0, event: { kind: "connection", state: { state: "live", session_id: "new-call", resumed: false } } }));
    expect(result.current[0]).toMatchObject({ running: true, sessionId: "new-call", stopped: null });
  });

  it("restores an empty session from the native snapshot after a profile switch", async () => {
    ipc.handle("snapshot", () => [[{ n: 87, event: { kind: "context_reset" } }], false, 88]);
    const { result } = renderHook(useSession);
    await act(async () => {});
    expect(result.current[0]).toEqual(initial);
    expect(postCallFor(result.current[0])).toBeNull();
  });
});

describe("native call navigation", () => {
  it("returns from Settings to the current call and retains updates received while hidden", async () => {
    appRoutes();
    const liveEvents: Numbered[] = [
      { n: 0, event: { kind: "connection", state: { state: "live", session_id: "active-call", resumed: false } } },
      { n: 1, event: { kind: "server", message: { seq: 1, type: "question.detected", question_id: "q1", text: "How did you recover?", question_type: "behavioral", confidence: 0.9, speculative: false } } },
    ];
    ipc.handle("snapshot", () => [liveEvents, true, 2]);
    ipc.handle("live_status", () => ({ session_id: "active-call", levels: null, stats: null }));
    render(<App />);
    const question = await screen.findByText('"How did you recover?"');
    const endCall = screen.getByRole("button", { name: "End session…" });
    await waitFor(() => expect(screen.getByLabelText("Current profile")).toHaveTextContent("account"));

    await act(() => emit("copilot://open-settings"));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeVisible();
    expect(endCall).not.toBeVisible();
    expect(question).not.toBeVisible();
    await act(() => emit("copilot://event", {
      n: 2,
      event: { kind: "server", message: { seq: 2, type: "question.detected", question_id: "q2", text: "What did you learn?", question_type: "behavioral", confidence: 0.9, speculative: false } },
    } satisfies Numbered));

    await act(() => emit("copilot://open-call"));
    expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "End session…" })).toBeVisible();
    expect(await screen.findByText('"What did you learn?"')).toBeVisible();
    expect(screen.getByLabelText("Current profile")).toHaveTextContent("account");
    expect(screen.queryByRole("button", { name: /^Start session/ })).not.toBeInTheDocument();
    expect(ipc.calls.filter(call => call.cmd === "snapshot")).toHaveLength(1);
    expect(ipc.calls.some(call => ["start_session", "open_session", "end_session", "set_profile"].includes(call.cmd))).toBe(false);
  });
});
