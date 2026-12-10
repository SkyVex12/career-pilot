import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DataActivity } from "../src/usePolling";
import { MeetingPreparation } from "../src/MeetingPreparation";
import { ipc } from "./ipc";

vi.mock("../src/SyncedCalendar", () => ({
  SyncedCalendar: ({ refreshKey, onRefresh, refreshing, onContextSaved }: { refreshKey: number; onRefresh: () => void; refreshing: boolean; onContextSaved: () => void }) => <>
    <button type="button" onClick={onContextSaved}>Report saved event context</button>
    <button type="button" aria-label="Refresh calendar" disabled={refreshing} onClick={onRefresh} />
    <div data-testid="synced-calendar">{refreshKey}</div>
  </>,
}));

function expectActionIcon(button: HTMLElement) {
  const name = button.getAttribute("aria-label");
  expect(name).toBeTruthy();
  expect(button).toHaveAttribute("title", name);
  expect(button.textContent).toBe("");
  expect(button.querySelector("svg[aria-hidden='true']")).toBeInTheDocument();
}

function openPreparation() {
  const details = screen.getByText("Meeting preparation").closest("details")!;
  details.open = true; fireEvent(details, new Event("toggle"));
  return details;
}

it("shows loading instead of an empty calendar and ignores an earlier failed refresh", async () => {
  let rejectOld!: (reason: string) => void;
  ipc.api("GET", /^\/calendars$/, () => new Promise((_resolve, reject) => { rejectOld = reject; }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  render(<MeetingPreparation />);
  const disclosure = openPreparation();
  expect(await screen.findByText("Loading calendars…")).toBeInTheDocument();
  expect(screen.queryByText(/Calendar is optional/)).not.toBeInTheDocument();
  disclosure.open = false; fireEvent(disclosure, new Event("toggle"));
  ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
  openPreparation();
  expect(await screen.findByText(/Calendar is optional/)).toBeVisible();
  await act(async () => { rejectOld("Stale account error"); });
  expect(screen.queryByText("Stale account error")).not.toBeInTheDocument();
});

it("offers reconnect when a retained calendar connection needs new consent", async () => {
  ipc.api("GET", /^\/calendars$/, () => ({ items: [{ provider: "google", available: true, connected: true, status: "reauth_required", calendars: [], selected_calendars: [] }] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  render(<MeetingPreparation />); openPreparation();
  const tile = await screen.findByRole("button", { name: "Manage Google Calendar" });
  expect(tile).toHaveAccessibleDescription("Reconnect needed");
  expect(within(tile).getByText("Reconnect needed")).toBeVisible();
  const account = openAccount("Google");
  const reconnect = account.getByRole("button", { name: "Reconnect calendar" });
  expectActionIcon(reconnect);
  expect(reconnect).toBeEnabled();
  expect(reconnect).toHaveAccessibleDescription(/sign in.*read-only access/i);
  expectActionIcon(account.getByRole("button", { name: "Disconnect" }));
  expect(screen.queryByText("1 calendar connected")).not.toBeInTheDocument();
});

it("explains read-only consent and retries only the affected Outlook account", async () => {
  const base = { provider: "outlook", available: true, connected: false, status: "reauth_required", calendars: [], selected_calendars: [] };
  const retryMessage = "Reconnect in CoRuby to allow read-only calendar access.";
  const deniedMessage = "Open Outlook on the web to check the selected account's calendar.";
  ipc.api("GET", /^\/calendars$/, () => ({ items: [
    { ...base, connection_id: "first", account_label: "Office", outlook_read_consent_required: true, last_error: retryMessage },
    { ...base, connection_id: "second", account_label: "Personal", outlook_read_consent_required: false, last_error: deniedMessage },
  ] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => ({ connection_id: "first", authorization_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize" }));
  render(<MeetingPreparation />); openPreparation();
  await screen.findByRole("group", { name: "Calendar accounts" });
  const denied = openAccount("Outlook", "Personal");
  expect(denied.getByText(deniedMessage)).toBeVisible();
  expect(denied.getByRole("button", { name: "Reconnect calendar" })).toBeEnabled();
  fireEvent.click(denied.getByRole("button", { name: "Close" }));
  const account = openAccount("Outlook", "Office");
  const allow = account.getByRole("button", { name: "Allow read-only access" });
  expectActionIcon(allow);
  expect(allow).toHaveAccessibleDescription(/Microsoft will ask for permission/);
  expectActionIcon(within(allow.closest<HTMLElement>("[role=group]")!).getByRole("button", { name: "Cancel connection" }));
  expect(screen.getByText(/Microsoft will ask for permission to read your calendars/)).toBeVisible();
  expect(screen.queryByText(retryMessage)).not.toBeInTheDocument();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  fireEvent.click(allow);
  await waitFor(() => expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/calendars/outlook/connect?connection_id=first"]));
});

it("closes a successful disconnect even if refresh fails and removes disconnected calendar data", async () => {
  ipc.api("GET", /^\/calendars$/, () => ({ items: [{ provider: "google", ...recentlySynced(), available: true, connected: true, status: "connected", calendars: [{ id: "cal", name: "Private calendar" }], selected_calendars: ["cal"] }] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("DELETE", /^\/calendars\/google$/, () => {
    ipc.api("GET", /^\/calendars$/, () => { throw "Refresh offline"; });
    return { provider_consent_removal_required: false };
  });
  render(<MeetingPreparation />); openPreparation();
  await screen.findByRole("group", { name: "Calendar accounts" });
  const account = openAccount("Google");
  fireEvent.click(account.getByRole("button", { name: "Disconnect" }));
  const dialog = await screen.findByRole("alertdialog");
  const confirm = within(dialog).getByRole("button", { name: "Disconnect" });
  expect(confirm).toHaveTextContent("Disconnect");
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(await screen.findByText("Refresh offline")).toBeVisible();
  expectActionIcon(screen.getByRole("button", { name: "Retry loading calendar" }));
  expect(screen.queryByText("Private calendar")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Manage Google Calendar" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add calendar" })).toBeVisible();
  expect(ipc.apiCalls("DELETE")).toHaveLength(1);
});

it("loads calendar context only when opened and applies a confirmed match without starting a call", async () => {
  const onChoose = vi.fn();
  ipc.api("GET", /^\/calendars$/, () => ({items:[{...recentlySynced(),provider:"google",available:true,connected:true,status:"connected",calendars:[{id:"cal",name:"Interviews"}],selected_calendars:["cal"]}]}));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({connections:[{connection_id:"connection",provider:"google"}],items:[{meeting:{account_id:"connection",calendar_id:"cal",instance_id:"event",title:"Acme interview",start:"2026-11-20T15:00:00Z",end:"2026-11-20T16:00:00Z"},candidates:[{application_id:"app",company:"Acme",job_title:"Engineer"}],selected_application_id:null,requires_confirmation:true,overlaps:true,previous:[{notes:"Prior discussion",unfinished_actions:["Review the design"]}]}]}));
  render(<MeetingPreparation onChoose={onChoose}/>);
  expect(ipc.apiCalls()).toHaveLength(0);
  const disclosure = screen.getByText("Meeting preparation").closest("details")!;
  disclosure.open = true; fireEvent(disclosure, new Event("toggle"));
  expect(await screen.findByText("Acme interview")).toBeVisible();
  expect(onChoose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("combobox",{name:"Meeting application"}));
  fireEvent.click(screen.getByRole("option",{name:"Acme · Engineer"}));
  const apply = screen.getByRole("button", { name: "Use for session setup" });
  expectActionIcon(apply);
  fireEvent.click(apply);
  expect(onChoose).toHaveBeenCalledWith("Acme interview","app");
  const reschedule = vi.fn();
  ipc.api("PUT", /^\/calendars\/google\/context$/, () => ({ saved: true }));
  window.addEventListener("copilot:calendar-changed", reschedule, { once: true });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Save meeting context" }));
    await waitFor(() => expect(reschedule).toHaveBeenCalledOnce());
  } finally { window.removeEventListener("copilot:calendar-changed", reschedule); }
  expect(ipc.calls.some(c => ["start_session","open_session"].includes(c.cmd))).toBe(false);
});
it.each([[false, false], [true, true]])("requests invitation access when connecting a new Outlook account (standalone=%s, additional=%s)", async (standalone, additional) => {
  const first = {
    provider: "outlook", available: true, connected: additional, status: additional ? "active" : "disconnected",
    connection_id: additional ? "old" : null, account_label: additional ? "First Outlook" : null,
    calendars: [], selected_calendars: [],
  };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [first] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => ({
    connection_id: "new", authorization_url: "https://login.microsoftonline.com/authorize",
  }));
  render(<MeetingPreparation standalone={standalone} />);
  if (!standalone) openPreparation();
  fireEvent.click(await screen.findByRole("button", { name: "Add calendar" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Outlook Calendar" }));
  const path = "/calendars/outlook/connect?" + (additional ? "add_account=true&" : "") + "event_details=true";
  await waitFor(() => expect(ipc.apiCalls("POST").map(c => c.path)).toEqual([path]));
  expect(ipc.calls.filter(c => c.cmd === "open_calendar_authorization")).toHaveLength(1);
});

it("opens provider consent only on explicit connect", async () => {
  ipc.api("GET", /^\/calendars$/, () => ({items:[{provider:"google",available:true,connected:false,status:"disconnected",calendars:[],selected_calendars:[]}]}));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({connections:[],items:[]}));
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => ({authorization_url:"https://accounts.google.com/o/oauth2/v2/auth?state=opaque"}));
  render(<MeetingPreparation/>);
  const disclosure = screen.getByText("Meeting preparation").closest("details")!;
  disclosure.open = true; fireEvent(disclosure, new Event("toggle"));
  fireEvent.click(await screen.findByRole("button", { name: "Add calendar" }));
  expect(ipc.calls.some(c => c.cmd === "open_calendar_authorization")).toBe(false);
  fireEvent.click(screen.getByRole("menuitem", { name: "Google Calendar" }));
  await waitFor(() => expect(ipc.calls.find(c => c.cmd === "open_calendar_authorization")?.args.url).toBe("https://accounts.google.com/o/oauth2/v2/auth?state=opaque"));
});


it.each([false, true])("preserves saved application, call and action edits when refresh fails: %s", async (failRefresh) => {
  const context = { application_id: null as string | null, session_id: null as string | null, unfinished_actions: ["Already completed"] };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({
    connections: [{ connection_id: "connection", provider: "google" }],
    applications: [{ application_id: "unmatched", company: "Other company", job_title: "Designer" }],
    saved_sessions: [{ id: "prior-call", title: "Design review", started_at: "2026-11-18T15:00:00Z" }],
    items: [{ meeting: { account_id: "connection", calendar_id: "cal", instance_id: "event", title: "Weekly discussion", start: "2026-11-20T15:00:00Z", end: "2026-11-20T16:00:00Z", series_id: "series" }, candidates: [], selected_application_id: context.application_id, linked_session_id: context.session_id, unfinished_actions: context.unfinished_actions, previous: [], overlaps: false, requires_confirmation: false }],
  }));
  ipc.api("PUT", /^\/calendars\/google\/context$/, (_path, body) => {
    Object.assign(context, body);
    if (failRefresh) ipc.api("GET", /^\/meeting-preparation$/, () => { throw "Refresh failed after saving"; });
    return { saved: true };
  });
  render(<MeetingPreparation />);
  const disclosure = screen.getByText("Meeting preparation").closest("details")!;
  disclosure.open = true; fireEvent(disclosure, new Event("toggle"));
  expect(await screen.findByText("Weekly discussion")).toBeVisible();
  fireEvent.click(screen.getByRole("combobox", { name: "Meeting application" }));
  fireEvent.click(screen.getByRole("option", { name: "Other company · Designer" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Related saved session" }));
  fireEvent.click(screen.getByRole("option", { name: /Design review/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Unfinished actions" }), { target: { value: "" } });
  const save = screen.getByRole("button", { name: "Save meeting context" });
  expectActionIcon(save);
  fireEvent.click(save);
  expect(await screen.findByRole("status")).toHaveTextContent("Meeting context saved.");
  expect(ipc.apiCalls("PUT")[0].body).toEqual({ calendar_id: "cal", instance_id: "event", application_id: "unmatched", session_id: "prior-call", unfinished_actions: [] });
  expect(screen.getByRole("combobox", { name: "Related saved session" })).toHaveTextContent("Design review");
  expect(screen.getByRole("textbox", { name: "Unfinished actions" })).toHaveValue("");
  expect(screen.getByRole("combobox", { name: "Meeting application" })).toHaveTextContent("Other company · Designer");
  if (failRefresh) expect(screen.getByText("Refresh failed after saving")).toBeVisible();
  expect(ipc.calls.some(c => ["start_session", "open_session"].includes(c.cmd))).toBe(false);
});

it("does not open a previous profile’s delayed calendar authorization", async () => {
  let authorize!: (value: unknown) => void;
  ipc.api("GET", /^\/calendars$/, () => ({ items: [{ provider: "google", available: true, connected: false, status: "disconnected", calendars: [], selected_calendars: [] }] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ connections: [], items: [] }));
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => new Promise(resolve => { authorize = resolve; }));
  const view = render(<MeetingPreparation />); openPreparation();
  fireEvent.click(await screen.findByRole("button", { name: "Add calendar" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Google Calendar" }));
  await waitFor(() => expect(authorize).toBeDefined());
  view.unmount();
  const reads = ipc.apiCalls("GET").length;
  await act(async () => { authorize({ authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?state=previous-profile" }); });
  expect(ipc.calls.some(c => c.cmd === "open_calendar_authorization")).toBe(false);
  expect(ipc.apiCalls("GET")).toHaveLength(reads);
});

function recentlySynced() {
  return { last_sync_at: new Date().toISOString(), next_sync_at: new Date(Date.now() + 300_000).toISOString() };
}

const googleAccount = {
  ...recentlySynced(),
  provider: "google", connection_id: "first", account_label: "Personal", available: true,
  connected: true, status: "active", calendars: [{ id: "primary", name: "My calendar" }],
  selected_calendars: ["primary"],
};

function calendarData(connections: () => unknown[]) {
  ipc.api("GET", /^\/calendars$/, () => ({ items: connections() }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ items: [], connections: [] }));
}

function openAccount(provider: "Google" | "Outlook", label?: string) {
  const name = `Manage ${provider} Calendar`;
  fireEvent.click(screen.getByRole("button", { name: label ? `${name} · ${label}` : name }));
  return within(screen.getByRole("dialog", { name }));
}

it("recognizes a second account's completed consent without focus or manual refresh", async () => {
  let added = false;
  calendarData(() => added ? [googleAccount, { ...googleAccount, connection_id: "second", account_label: "Work" }] : [googleAccount]);
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => ({ connection_id: "second", authorization_url: "https://accounts.google.com/consent" }));
  render(<MeetingPreparation standalone />);
  await screen.findByRole("button", { name: "Manage Google Calendar · Personal" });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add calendar" })); });
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: /Google Calendar/ })); });
    expect(ipc.apiCalls("POST")[0].path).toBe("/calendars/google/connect?add_account=true");
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByTestId("synced-calendar")).toHaveTextContent("0");
    added = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText("Work")).toBeVisible();
    expect(screen.getByTestId("synced-calendar")).toHaveTextContent("1");
    const reads = ipc.apiCalls("GET").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(ipc.apiCalls("GET")).toHaveLength(reads);
    expect(ipc.apiCalls("GET").some(call => call.path === "/calendars?all_accounts=true")).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each([
  ["declined consent", "Calendar authorization was declined", false, true],
  ["Outlook read-permission retry", "Microsoft declined basic calendar access.", true, true],
  ["an older server refusal", "Calendar authorization was declined", false, false],
] as const)("publishes %s and stops polling after a failed sign-in", async (_kind, detail, readConsent, currentApi) => {
  let started = false, failed = false;
  calendarData(() => [googleAccount, {
    provider: "outlook", connection_id: started ? "out-b" : null, account_label: started ? "Second account" : null,
    available: true, connected: false, status: failed && readConsent ? "reauth_required" : "disconnected",
    calendars: [], selected_calendars: [], last_error: failed ? detail : null,
    outlook_read_consent_required: failed && readConsent,
    ...(currentApi ? { authorization_pending: started && !failed } : {}),
  }]);
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => {
    started = true;
    return { connection_id: "out-b", authorization_url: "https://login.microsoftonline.com/authorize" };
  });
  render(<MeetingPreparation standalone />);
  const add = await screen.findByRole("button", { name: "Add calendar" });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(add); });
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Outlook Calendar" })); });
    const tile = screen.getByRole("button", { name: "Manage Outlook Calendar · Second account" });
    expect(tile).toHaveAccessibleDescription("Waiting for sign-in");
    expect(tile).toHaveAttribute("data-indicator", "attention");
    expect(within(tile).getByText("Waiting for sign-in")).not.toBeVisible();
    failed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.queryByText("Waiting for sign-in")).toBeNull();
    const account = openAccount("Outlook", "Second account");
    if (readConsent) {
      expect(account.getByRole("button", { name: "Allow read-only access" })).toBeEnabled();
      expect(account.getByText(/Microsoft will ask for permission/)).toBeVisible();
    } else {
      expect(account.getByText(detail)).toBeVisible();
      expect(account.getByRole("button", { name: "Connect read-only calendar" })).toBeEnabled();
    }
    expect(screen.getByTestId("synced-calendar")).toHaveTextContent("0");
    const reads = ipc.apiCalls("GET").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(ipc.apiCalls("GET")).toHaveLength(reads);
  } finally { vi.useRealTimers(); }
});

it("waits for a fresh retry, refreshes another account and stops on an identical failure", async () => {
  let pending = false;
  const previous = new Date().toISOString();
  let next = new Date(Date.now() + 300_000).toISOString();
  calendarData(() => [
    { ...googleAccount, last_sync_at: previous, next_sync_at: next },
    { ...googleAccount, provider: "outlook", connection_id: "outlook-retry", account_label: "Office",
      connected: false, status: "reauth_required", authorization_pending: pending, last_error: "Prior refusal",
      outlook_read_consent_required: true, selected_calendars: [] },
  ]);
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => {
    pending = true;
    return { connection_id: "outlook-retry", authorization_url: "https://login.microsoftonline.com/authorize" };
  });
  ipc.api("POST", /^\/calendars\/google\/sync$/, () => {
    next = new Date(Date.now() + 300_000).toISOString();
    return { next_sync_at: next };
  });
  render(<MeetingPreparation standalone />);
  await screen.findByRole("button", { name: "Manage Outlook Calendar · Office" });
  const account = openAccount("Outlook", "Office");
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(account.getByRole("button", { name: "Allow read-only access" })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(account.getByText("Waiting for sign-in")).toBeVisible();
    expect(account.getByText(/Microsoft will ask for permission/)).toBeVisible();
    vi.setSystemTime(Date.parse(next) + 100);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(ipc.apiCalls("POST").map(c => c.path)).toEqual([
      "/calendars/outlook/connect?connection_id=outlook-retry", "/calendars/google/sync?connection_id=first",
    ]);
    expect(account.getByText("Waiting for sign-in")).toBeVisible();
    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(account.queryByText("Waiting for sign-in")).toBeNull();
    expect(account.getByRole("button", { name: "Allow read-only access" })).toBeEnabled();
    const reads = ipc.apiCalls("GET").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(ipc.apiCalls("GET")).toHaveLength(reads);
  } finally { vi.useRealTimers(); }
});

it("ends one declined watch while a second provider is still waiting", async () => {
  const providers = ["google", "outlook"] as const;
  const state = { google: "new", outlook: "new" };
  calendarData(() => providers.map(provider => ({
    provider, connection_id: state[provider] === "new" ? null : provider + "-id", available: true,
    connected: state[provider] === "success", status: state[provider] === "success" ? "active" : "disconnected",
    calendars: [], selected_calendars: [], authorization_pending: state[provider] === "waiting",
    last_error: state[provider] === "failure" ? "Google consent declined" : null,
  })));
  for (const provider of providers) {
    ipc.api("POST", new RegExp("^/calendars/" + provider + "/connect$"), () => {
      state[provider] = "waiting";
      return { connection_id: provider + "-id", authorization_url: "https://example.test/authorize" };
    });
  }
  render(<MeetingPreparation standalone />);
  const add = await screen.findByRole("button", { name: "Add calendar" });
  vi.useFakeTimers();
  try {
    for (const label of ["Google Calendar", "Outlook Calendar"]) {
      await act(async () => { fireEvent.click(add); });
      await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: label })); });
    }
    expect(screen.getAllByText("Waiting for sign-in")).toHaveLength(2);
    state.google = "failure";
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getAllByText("Waiting for sign-in")).toHaveLength(1);
    const account = openAccount("Google");
    expect(account.getByText("Google consent declined")).toBeVisible();
    fireEvent.click(account.getByRole("button", { name: "Close" }));
    state.outlook = "success";
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.queryByText("Waiting for sign-in")).toBeNull();
    expect(screen.getByTestId("synced-calendar")).toHaveTextContent("1");
  } finally { vi.useRealTimers(); }
});

it("expires consent polling and releases its focus listener", async () => {
  calendarData(() => [{ ...googleAccount, connected: false, status: "disconnected" }]);
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => ({ connection_id: "first", authorization_url: "https://accounts.google.com/consent" }));
  render(<MeetingPreparation />);
  openPreparation();
  await screen.findByRole("group", { name: "Calendar accounts" });
  const account = openAccount("Google", "Personal");
  const connect = account.getByRole("button", { name: "Connect read-only calendar" });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(connect); });
    // Consent checks use the no-wake read policy; normal use-based refresh remains active.
    const polls = () => ipc.calls.filter(c => c.cmd === "api_call"
      && c.args.path === "/calendars?all_accounts=true" && c.args.wake === false).length;
    const beforeFocus = polls();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(polls()).toBeGreaterThan(beforeFocus);
    await act(async () => { await vi.advanceTimersByTimeAsync(601_000); });
    const afterExpiry = polls();
    await act(async () => { window.dispatchEvent(new Event("focus")); await vi.advanceTimersByTimeAsync(6_000); });
    expect(polls()).toBe(afterExpiry);
  } finally { vi.useRealTimers(); }
});

it("cancels an unfinished Outlook upgrade from a reopened calendar without disconnecting the account", async () => {
  const originalAttempt = "a".repeat(64);
  let attempt: string | null = originalAttempt;
  const expires = new Date(Date.now() + 120_000).toISOString();
  calendarData(() => [{
    ...googleAccount, provider: "outlook", connection_id: "office", account_label: "Office",
    calendars: [{ id: "shared", name: "Team calendar" }], selected_calendars: ["shared"],
    outlook_shared_consent_required: true, shared_calendars_granted: false,
    authorization_pending: Boolean(attempt), authorization_attempt_id: attempt, authorization_expires_at: expires,
  }]);
  ipc.api("POST", /^\/calendars\/outlook\/authorization\/cancel$/, () => { attempt = null; return { cancelled: true }; });
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => {
    attempt = "b".repeat(64);
    return { connection_id: "office", authorization_url: "https://login.microsoftonline.com/authorize",
      authorization_attempt_id: attempt, authorization_expires_at: expires };
  });
  render(<MeetingPreparation standalone />);
  const tile = await screen.findByRole("button", { name: "Manage Outlook Calendar · Office" });
  expect(tile).toHaveAccessibleDescription("Waiting for sign-in");
  const panel = openAccount("Outlook", "Office");
  expect(panel.queryByRole("button", { name: "Disconnect" })).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "Cancel sign-in" }));
  await waitFor(() => expect(tile).toHaveAccessibleDescription("Connected"));
  expect(panel.getByRole("checkbox", { name: "Team calendar" })).toBeChecked();
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path: "/calendars/outlook/authorization/cancel?connection_id=office",
    body: { authorization_attempt_id: originalAttempt } }]);
  expect(ipc.apiCalls("DELETE")).toHaveLength(0);
  fireEvent.click(panel.getByRole("button", { name: "Allow access" }));
  await waitFor(() => expect(tile).toHaveAccessibleDescription("Waiting for sign-in"));
  expect(ipc.apiCalls("POST")[1].path).toBe("/calendars/outlook/connect?connection_id=office&shared_calendars=true");
});

it("uses the original sign-in deadline after reopening and ignores stale pending snapshots", async () => {
  const now = Date.now();
  calendarData(() => [{
    ...googleAccount, authorization_pending: true, authorization_attempt_id: "c".repeat(64),
    authorization_expires_at: new Date(now + 60_000).toISOString(),
  }]);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(now);
    const view = render(<MeetingPreparation standalone />);
    await act(async () => {});
    const tile = screen.getByRole("button", { name: "Manage Google Calendar · Personal" });
    expect(tile).toHaveAccessibleDescription("Waiting for sign-in");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(tile).toHaveAccessibleDescription("Connected");
    view.unmount();
    render(<MeetingPreparation standalone />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Manage Google Calendar · Personal" })).toHaveAccessibleDescription("Connected");
    const polls = () => ipc.calls.filter(c => c.cmd === "api_call" && c.args.wake === false).length;
    const before = polls();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(polls()).toBe(before);
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

it("ignores a late authorization check after leaving the profile", async () => {
  calendarData(() => [{ ...googleAccount, connected: false, status: "disconnected" }]);
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => ({ connection_id: "first", authorization_url: "https://accounts.google.com/consent" }));
  const view = render(<MeetingPreparation />);
  openPreparation();
  await screen.findByRole("group", { name: "Calendar accounts" });
  const account = openAccount("Google", "Personal");
  const connect = account.getByRole("button", { name: "Connect read-only calendar" });
  await act(async () => { fireEvent.click(connect); });
  await account.findByText("Waiting for sign-in");
  let finish!: (result: unknown) => void;
  ipc.api("GET", /^\/calendars$/, () => new Promise(resolve => { finish = resolve; }));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(finish).toBeDefined();
  view.unmount();
  const reads = ipc.apiCalls("GET").length;
  await act(async () => { finish({ items: [googleAccount] }); window.dispatchEvent(new Event("focus")); });
  expect(ipc.apiCalls("GET")).toHaveLength(reads);
});

it.each([false, true])("immediately syncs only the chosen account even after a recent refresh (standalone=%s)", async standalone => {
  const later = new Date(Date.now() + 300_000).toISOString();
  calendarData(() => [
    { ...googleAccount, next_sync_at: later },
    { ...googleAccount, connection_id: "second", account_label: "Work", next_sync_at: later },
  ]);
  ipc.api("POST", /^\/calendars\/google\/sync$/, () => ({ next_sync_at: later }));
  render(<MeetingPreparation standalone={standalone} />);
  if (!standalone) openPreparation();
  await screen.findByRole("button", { name: "Manage Google Calendar · Work" });
  const work = openAccount("Google", "Work");
  const sync = work.getByRole("button", { name: "Sync calendar" });
  expectActionIcon(sync);
  const path = "/calendars/google/sync?connection_id=second&manual=true";
  await waitFor(() => expect(sync).toBeEnabled());
  await act(async () => { fireEvent.click(sync); });
  await waitFor(() => expect(sync).toBeEnabled());
  await act(async () => { fireEvent.click(sync); });
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual([path, path]);
});

it("manually refreshes each connected account with selections once per click, including recently synced accounts", async () => {
  const future = new Date(Date.now() + 300_000).toISOString();
  calendarData(() => [
    { ...googleAccount, next_sync_at: future },
    { ...googleAccount, connection_id: "second", account_label: "Work", next_sync_at: future },
    { ...googleAccount, provider: "outlook", connection_id: "cooling", next_sync_at: future },
    { ...googleAccount, connection_id: "empty", selected_calendars: [], next_sync_at: null },
    { ...googleAccount, connection_id: "reauth", status: "reauth_required", next_sync_at: null },
    { ...googleAccount, connection_id: "orphan", available: false },
  ]);
  let finishFirst: (() => void) | undefined;
  ipc.api("POST", /^\/calendars\/google\/sync$/, path => {
    if (!path.includes("connection_id=first") || finishFirst) return { next_sync_at: future };
    return new Promise(resolve => {
      finishFirst = () => resolve({ next_sync_at: future });
    });
  });
  ipc.api("POST", /^\/calendars\/outlook\/sync$/, () => ({ next_sync_at: future }));
  render(<MeetingPreparation standalone />);
  await screen.findByText("Work");
  const refresh = screen.getByRole("button", { name: "Refresh calendar" });
  const before = Number(screen.getByTestId("synced-calendar").textContent);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await act(async () => { fireEvent.click(refresh); fireEvent.click(refresh); });
  await waitFor(() => expect(finishFirst).toBeDefined());
  expect(refresh).toBeDisabled();
  await act(async () => { finishFirst!(); });
  await waitFor(() => expect(refresh).toBeEnabled());
  const requests = [
    "/calendars/google/sync?connection_id=first&manual=true", "/calendars/google/sync?connection_id=second&manual=true",
    "/calendars/outlook/sync?connection_id=cooling&manual=true",
  ];
  expect(ipc.apiCalls("POST").map(call => call.path).sort()).toEqual(requests);
  expect(Number(screen.getByTestId("synced-calendar").textContent)).toBe(before + 1);
  expect(screen.queryByText(/HTTP 429|Calendar could not be loaded/)).not.toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(ipc.apiCalls("POST")).toHaveLength(3);
  await act(async () => { fireEvent.click(refresh); });
  expect(ipc.apiCalls("POST").slice(3).map(call => call.path).sort()).toEqual(requests);
});

it("keeps the previous events and permits an immediate retry after an overlapping manual sync or provider limit", async () => {
  calendarData(() => [googleAccount]);
  let attempt = 0;
  ipc.api("POST", /^\/calendars\/google\/sync$/, () => {
    attempt++;
    if (attempt === 1) return { sync_in_progress: true };
    if (attempt === 2) throw Error("Google Calendar rate limit (HTTP 429)");
    return recentlySynced();
  });
  const changed = vi.fn();
  window.addEventListener("copilot:calendar-changed", changed);
  try {
    render(<MeetingPreparation standalone />);
    const refresh = screen.getByRole("button", { name: "Refresh calendar" });
    await waitFor(() => expect(refresh).toBeEnabled());
    await act(async () => { fireEvent.click(refresh); });
    expect(screen.getByText(/calendar sync is already running/i)).toBeVisible();
    expect(changed).not.toHaveBeenCalled();
    const account = openAccount("Google", "Personal");
    const sync = account.getByRole("button", { name: "Sync calendar" });
    await act(async () => { fireEvent.click(sync); });
    expect(account.getByText(/Google Calendar rate limit/)).toBeVisible();
    expect(changed).not.toHaveBeenCalled();
    expect(sync).toBeEnabled();
    await act(async () => { fireEvent.click(sync); });
    expect(changed).toHaveBeenCalledOnce();
    expect(account.queryByText(/Google Calendar rate limit/)).toBeNull();
    expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(Array(3).fill("/calendars/google/sync?connection_id=first&manual=true"));
  } finally { window.removeEventListener("copilot:calendar-changed", changed); }
});

it("shows an accessible plus in the empty account group and starts only the chosen provider", async () => {
  const disconnected = { ...googleAccount, connection_id: null, account_label: null, connected: false, status: "disconnected", selected_calendars: [] };
  calendarData(() => [{ ...disconnected, available: false }, { ...disconnected, provider: "outlook" }]);
  ipc.api("POST", /^\/calendars\/outlook\/connect$/, () => ({
    connection_id: "new-outlook", authorization_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  }));
  render(<MeetingPreparation standalone />);
  const section = await screen.findByRole("region", { name: "Calendars" });
  const accounts = within(section).getByRole("group", { name: "Calendar accounts" });
  const add = within(accounts).getByRole("button", { name: "Add calendar" });
  const reads = () => ipc.apiCalls("GET").filter(call => call.path === "/calendars?all_accounts=true").length;
  const before = reads();
  expect(add).toBeVisible();
  expectActionIcon(add);
  expect(add.querySelector("svg")).toHaveAttribute("data-icon", "plus");
  expect(add).toHaveAttribute("aria-haspopup", "menu");
  expect(within(section).getAllByRole("button")).toEqual([add]);
  const refresh = screen.getByRole("button", { name: "Refresh calendar" });
  await waitFor(() => expect(refresh).toBeEnabled());
  await act(async () => { fireEvent.click(refresh); });
  expect(reads()).toBeGreaterThan(before);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  fireEvent.click(add);
  expect(add).toHaveAttribute("aria-expanded", "true");
  const google = screen.getByRole("menuitem", { name: /Google Calendar/ });
  expect(google.matches(":disabled, [aria-disabled='true']")).toBe(true);
  fireEvent.click(screen.getByRole("menuitem", { name: /Outlook Calendar/ }));
  await waitFor(() => expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/calendars/outlook/connect?event_details=true"]));
});

it("keeps footer account labels on one line and exposes connection details on demand", async () => {
  calendarData(() => [googleAccount,
    { ...googleAccount, connection_id: "empty", account_label: "Choose", selected_calendars: [] },
    { ...googleAccount, connection_id: "reauth", account_label: "Work", status: "reauth_required" },
    { ...googleAccount, connection_id: "offline", account_label: "Offline", status: "disconnected", connected: false },
    { ...googleAccount, connection_id: "setup", account_label: "Setup", status: "disconnected", connected: false, available: false },
    { ...googleAccount, connection_id: "error", account_label: "Team", last_error: "Sync failed" },
  ]);
  ipc.api("POST", /^\/calendars\/google\/connect$/, () => ({ connection_id: "reauth", authorization_url: "https://accounts.google.com/consent" }));
  render(<MeetingPreparation standalone />);
  const accounts = within(await screen.findByRole("group", { name: "Calendar accounts" }));
  const healthy = accounts.getByRole("button", { name: "Manage Google Calendar · Personal" });
  expect(within(healthy).getByText("Personal")).toBeVisible();
  expect(within(healthy).getByText("Connected")).not.toBeVisible();
  expect(healthy).toHaveAccessibleDescription("Connected");
  expect(healthy).not.toHaveAttribute("data-indicator");
  for (const [label, status, indicator] of [
    ["Work", "Reconnect needed", "disconnected"], ["Offline", "Not connected", "disconnected"],
    ["Setup", "Setup needed", "disconnected"], ["Choose", "Choose calendars", "attention"],
    ["Team", "Sync needs attention", "attention"],
  ]) {
    const tile = accounts.getByRole("button", { name: "Manage Google Calendar · " + label });
    expect(within(tile).getByText(label)).toBeVisible();
    expect(within(tile).getByText(status)).not.toBeVisible();
    expect(tile).toHaveAttribute("title", expect.stringContaining(status));
    expect(tile).toHaveAttribute("data-indicator", indicator);
    expect(tile).toHaveAccessibleDescription(status);
  }
  const work = openAccount("Google", "Work");
  expect(work.getByText("Reconnect needed")).toBeVisible();
  const reconnect = work.getByRole("button", { name: "Reconnect calendar" });
  await waitFor(() => expect(reconnect).toBeEnabled());
  await act(async () => { fireEvent.click(reconnect); });
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/calendars/google/connect?connection_id=reauth"]);
});

it("returns to the Add tile after removing the last account and can reopen its provider menu by keyboard", async () => {
  let connected = true;
  calendarData(() => [connected ? googleAccount : {
    ...googleAccount, connection_id: null, account_label: null, connected: false, status: "disconnected",
  }]);
  ipc.api("DELETE", /^\/calendars\/google$/, () => { connected = false; return {}; });
  render(<MeetingPreparation standalone />);
  const accountTile = await screen.findByRole("button", { name: "Manage Google Calendar · Personal" });
  const accounts = screen.getByRole("group", { name: "Calendar accounts" });
  accountTile.focus();
  const settings = openAccount("Google", "Personal");
  fireEvent.click(settings.getByRole("button", { name: "Disconnect" }));
  const confirmation = await screen.findByRole("alertdialog", { name: "Disconnect calendar?" });
  fireEvent.click(within(confirmation).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const add = within(accounts).getByRole("button", { name: "Add calendar" });
  expect(within(accounts).getAllByRole("button")).toEqual([add]);
  await waitFor(() => expect(add).toHaveFocus());
  fireEvent.keyDown(add, { key: "ArrowDown" });
  const google = screen.getByRole("menuitem", { name: "Google Calendar" });
  expect(google).toHaveFocus();
  fireEvent.keyDown(google, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(add).toHaveFocus();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});

it("fits the account menu on either side of the trigger within the scroller", async () => {
  calendarData(() => [{ ...googleAccount, last_sync_at: new Date().toISOString() }]);
  const { container } = render(<div style={{ overflowY: "auto" }}><MeetingPreparation standalone /></div>);
  const add = await screen.findByRole("button", { name: "Add calendar" });
  const anchor = add.closest<HTMLElement>(".calendar-add-tile")!;
  const scroller = container.firstElementChild!;
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 500 } as DOMRect);
  const here = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue({ top: 437, bottom: 469 } as DOMRect);
  fireEvent.click(add);
  expect(anchor).toHaveAttribute("data-placement", "above");
  expect(anchor.style.getPropertyValue("--calendar-menu-space")).toBe("329px");
  here.mockReturnValue({ top: 135, bottom: 167 } as DOMRect);
  fireEvent.scroll(scroller);
  expect(anchor).toHaveAttribute("data-placement", "below");
  expect(anchor.style.getPropertyValue("--calendar-menu-space")).toBe("325px");
});

it("syncs stale selected accounts on active use without a background event-sync timer", async () => {
  let next: string | null = null;
  calendarData(() => [
    { ...googleAccount, last_sync_at: new Date(Date.now() - 86_400_000).toISOString(), next_sync_at: next },
    { ...googleAccount, connection_id: "empty", selected_calendars: [], last_sync_at: null, next_sync_at: null },
  ]);
  ipc.api("POST", /^\/calendars\/google\/sync$/, () => {
    next = new Date(Date.now() + 300_000).toISOString();
    return { next_sync_at: next };
  });
  const page = (active: boolean) => <DataActivity.Provider value={active}><MeetingPreparation standalone /></DataActivity.Provider>;
  const view = render(page(false));
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  view.rerender(page(true));
  await waitFor(() => expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/calendars/google/sync?connection_id=first"]));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh calendar" })).toBeEnabled());
  vi.useFakeTimers();
  try {
    const deadline = Date.parse(next!);
    vi.setSystemTime(deadline - 1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(ipc.apiCalls("POST")).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });
    expect(ipc.apiCalls("POST")).toHaveLength(1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(Array(2).fill("/calendars/google/sync?connection_id=first"));
  } finally { vi.useRealTimers(); }
});

it("syncs a newly selected calendar only after its selection is saved", async () => {
  let selected: string[] = [], finishSave!: () => void;
  let next: string | null = null;
  calendarData(() => [{ ...googleAccount, selected_calendars: selected, last_sync_at: null, next_sync_at: next }]);
  ipc.api("PATCH", /^\/calendars\/google\/selection$/, () => new Promise(resolve => {
    finishSave = () => { selected = ["primary"]; resolve({ selected_calendars: selected }); };
  }));
  ipc.api("POST", /^\/calendars\/google\/sync$/, () => {
    next = new Date(Date.now() + 300_000).toISOString();
    return { next_sync_at: next };
  });
  render(<MeetingPreparation standalone />);
  await screen.findByRole("button", { name: "Manage Google Calendar · Personal" });
  const account = openAccount("Google", "Personal");
  fireEvent.click(account.getByRole("checkbox", { name: "My calendar" }));
  await waitFor(() => expect(finishSave).toBeDefined());
  fireEvent.click(account.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh calendar" }));
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await act(async () => { finishSave(); });
  await waitFor(() => expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/calendars/google/sync?connection_id=first"]));
});

it("manages the chosen provider account without loading the duplicate preparation list on Calendar", async () => {
  let showWork = true;
  let selected: string[] = ["primary"];
  calendarData(() => showWork ? [googleAccount, { ...googleAccount, connection_id: "second", account_label: "Work", selected_calendars: selected }] : [googleAccount]);
  ipc.api("PATCH", /^\/calendars\/google\/selection$/, () => { selected = []; return {}; });
  ipc.api("DELETE", /^\/calendars\/google$/, () => { showWork = false; return {}; });
  render(<MeetingPreparation standalone />);
  const section = await screen.findByRole("region", { name: "Calendars" });
  const accounts = within(section).getByRole("group", { name: "Calendar accounts" });
  const personal = within(accounts).getByRole("button", { name: "Manage Google Calendar · Personal" });
  const workTile = within(accounts).getByRole("button", { name: "Manage Google Calendar · Work" });
  const add = within(accounts).getByRole("button", { name: "Add calendar" });
  expect(within(accounts).getAllByRole("button")).toEqual([personal, workTile, add]);
  expect(workTile).toHaveAttribute("aria-haspopup", "dialog");
  expect(screen.queryByRole("checkbox", { name: "My calendar" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Upcoming meetings" })).not.toBeInTheDocument();
  const work = openAccount("Google", "Work");
  await act(async () => { fireEvent.click(work.getByRole("checkbox", { name: "My calendar" })); });
  fireEvent.click(work.getByRole("button", { name: "Disconnect" }));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(within(accounts).getAllByRole("button")).toEqual([personal, add]));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(personal).toBeVisible();
  expect(ipc.apiCalls("GET").some(call => call.path.startsWith("/meeting-preparation"))).toBe(false);
  expect(ipc.apiCalls("PATCH")[0].path).toBe("/calendars/google/selection?connection_id=second");
  expect(ipc.apiCalls("DELETE")[0].path).toBe("/calendars/google?connection_id=second");
  expect(screen.getByTestId("synced-calendar")).toHaveTextContent("2");
});

it("finishes the provider sync when an event context is saved at the same time", async () => {
  let finishSync!: () => void;
  calendarData(() => [{ ...googleAccount, last_sync_at: null, next_sync_at: null }]);
  ipc.api("POST", /^\/calendars\/google\/sync$/, () => new Promise(resolve => {
    finishSync = () => resolve({ next_sync_at: new Date(Date.now() + 300_000).toISOString() });
  }));
  render(<MeetingPreparation standalone />);
  await waitFor(() => expect(finishSync).toBeDefined());
  const statusReads = () => ipc.apiCalls("GET").filter(call => call.path === "/calendars?all_accounts=true").length;
  const first = statusReads();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Report saved event context" })); });
  expect(statusReads()).toBe(first);
  await act(async () => { finishSync(); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh calendar" })).toBeEnabled());
  expect(statusReads()).toBeGreaterThan(first);
  expect(screen.getByTestId("synced-calendar")).toHaveTextContent("1");
});
