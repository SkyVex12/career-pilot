import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { Applications } from "../src/Applications";
import type { ApplicationDetail, ApplicationItem, CareerOsItem, TrackerBoardPage } from "../src/api";
import { ProfileContext, type ProfileState } from "../src/profiles";
import { ToastProvider } from "../src/ui";
import { app, detail } from "./fixtures";
import { ipc } from "./ipc";

const owner = { id: "owner-12", name: "Morgan" };
const scope = { accountScope: "account-9", profile: null };
const listing: CareerOsItem = {
  id: "external-57", company: "Alder", role: "Systems Engineer", stage: "interview",
  source_site: "Alder careers", url: "https://jobs.example.test/roles/57", created_at: "", updated_at: "2026-12-07T15:00:00Z",
  user: owner, profile_id: "me", resume: "none", pulled: null, board_list_id: "onsite",
};
const record = {
  ...detail(app("saved-57", listing.company, listing.role, "interview")), profile_id: "me",
  jd_text: "Design fictional scheduling systems.", url: listing.url, source_site: listing.source_site, updated_at: "2026-12-08T15:00:00Z",
  career_os: { application_id: listing.id, content_hash: null, pulled_at: "" },
};
const native = app("native-3", "Juniper", "Planner");
const inventory: TrackerBoardPage = {
  board: { id: "hiring", version: 4, lists: [
    { id: "intake", title: "Intake", color: "indigo", position: 0, locked: true, on_enter_stage: "applied", default_for_stages: ["applied"] },
    { id: "onsite", title: "On-site round", color: "amber", position: 1, locked: false, on_enter_stage: "interview", default_for_stages: ["interview"] },
    { id: "offers", title: "Offers", color: "emerald", position: 2, locked: false, on_enter_stage: "offer", default_for_stages: ["offer"] },
    { id: "closed", title: "Closed", color: "rose", position: 3, locked: false, on_enter_stage: "rejected", default_for_stages: ["rejected"] },
  ] },
  panels: {
    intake: { items: [], total: 1, next_cursor: null },
    onsite: { items: [listing], total: 1, next_cursor: null },
    offers: { items: [], total: 0, next_cursor: null },
    closed: { items: [], total: 0, next_cursor: null },
  },
};
const openPath = /^\/career-os\/applications\/external-57\/open$/;

function request<T = typeof record>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function tracker(open: () => Promise<ApplicationDetail & { profile_id: string }>, options: {
  recheck?: () => void; quiet?: boolean; board?: () => TrackerBoardPage; local?: ApplicationItem[];
  props?: Partial<React.ComponentProps<typeof Applications>>; profile?: ProfileState;
} = {}) {
  const { recheck, quiet = false, board = () => inventory, local = [native] } = options;
  ipc.api("GET", /^\/applications$/, () => ({ applications: local }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
  ipc.api("GET", /^\/career-os\/applications$/, board);
  ipc.api("POST", openPath, open);
  return render(<ToastProvider quiet={quiet}><ProfileContext.Provider value={options.profile ?? { here: "me", current: null, profiles: [] }}>
    <Applications running={quiet} workspaceScope={scope} hubRubyConnection={{ available: true, connected: true, user: owner, account_type: "user" }}
      onRetryHubRubyLink={recheck} {...options.props} />
  </ProfileContext.Provider></ToastProvider>);
}

it.each(["card", "preview", "drawer", "list"] as const)("starts a real interview from the %s with one scoped preparation", async entry => {
  const pending = request(), prepare = request();
  const open = vi.fn(() => pending.promise), start = vi.fn();
  tracker(open, { props: { onStartInterview: start } });
  ipc.api("PATCH", /^\/applications\/saved-57$/, () => prepare.promise);
  if (entry === "list") {
    ipc.api("GET", /^\/career-os\/applications$/, () => ({ items: [listing], next_cursor: null }));
    await userEvent.click(await screen.findByRole("radio", { name: "List" }));
  }
  if (entry === "preview" || entry === "drawer") await openCard();
  if (entry === "drawer") await act(async () => pending.resolve(record));
  let action: HTMLButtonElement;
  if (entry === "preview" || entry === "drawer") {
    const region = within(screen.getByRole("region", { name: entry === "drawer" ? "Application" : "Application preview" }));
    action = region.getByRole("button", { name: "Start interview" });
    const mock = region.getByRole("button", { name: "Practice mock interview" });
    const shortcuts = within(region.getByRole("group", { name: "Application shortcuts" }));
    expect(shortcuts.getAllByRole("button").map(button => button.textContent)).toEqual(["Interview", "Practice", "Ask"]);
    expect(shortcuts.getByRole("button", { name: "Ask about this role" })).toHaveAttribute("title", "Ask about this role");
    expect(action).toHaveClass("ui-btn-primary");
    expect(mock).toHaveClass("ui-btn-secondary");
    expect(action.compareDocumentPosition(mock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } else {
    action = await screen.findByRole("button", { name: "Start interview for Systems Engineer at Alder" });
  }
  act(() => { fireEvent.click(action); fireEvent.click(action); });
  if (entry !== "drawer") await act(async () => pending.resolve(record));
  expect(open).toHaveBeenCalledOnce();
  await waitFor(() => expect(ipc.apiCalls("PATCH")).toEqual([{ method: "PATCH", path: "/applications/saved-57", body: { prepare_for_session: true, preparation_context: "real" } }]));
  expect(ipc.calls.find(c => c.args.method === "PATCH")?.args.workspaceScope).toEqual(scope);
  expect(start).not.toHaveBeenCalled();
  expect(action).toHaveAttribute("aria-busy", "true");
  expect(action).toBeDisabled();
  if (entry === "card" || entry === "list") expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => prepare.resolve(record));
  expect(start).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: record.id, session_setup_eligible: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(ipc.apiCalls("POST").filter(c => c.path.startsWith("/practice"))).toEqual([]);
});

it("keeps the selected application open when preparation fails and lets the user retry", async () => {
  const start = vi.fn();
  tracker(async () => record, { props: { onStartInterview: start } });
  await userEvent.click(await screen.findByRole("button", { name: "Alder Systems Engineer" }));
  const drawer = within(await screen.findByRole("region", { name: "Application" }));
  ipc.api("PATCH", /^\/applications\/saved-57$/, () => { throw Error("Please retry (HTTP 503)"); });
  await userEvent.click(drawer.getByRole("button", { name: "Start interview" }));
  expect(await screen.findByText(/could not set up the interview for Alder/i)).toBeVisible();
  expect(drawer.getByRole("heading", { name: listing.role })).toBeVisible();
  expect(start).not.toHaveBeenCalled();
  ipc.api("PATCH", /^\/applications\/saved-57$/, () => record);
  await userEvent.click(drawer.getByRole("button", { name: "Start interview" }));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
});

it("consumes a managed interview handoff once, ignores late preparation after leaving, and accepts a new handoff", async () => {
  const start = vi.fn(), pending = request();
  const ownerScope = { accountScope: scope.accountScope, profile: "delegate" };
  const focus = { id: record.id, n: 1, action: "interview" as const };
  ipc.api("GET", /^\/applications$/, () => ({ applications: [record, native] }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("PATCH", /^\/applications\/saved-57$/, () => pending.promise);
  const page = (active: boolean, n: number) => <StrictMode><ToastProvider><Applications
    workspaceScope={ownerScope} focus={{ ...focus, n }} active={active} onStartInterview={start} /></ToastProvider></StrictMode>;
  const view = render(page(true, 1));
  await waitFor(() => expect(ipc.apiCalls("PATCH")).toHaveLength(1));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(page(false, 1));
  await act(async () => pending.resolve(record));
  view.rerender(page(true, 1));
  await act(async () => {});
  expect(ipc.apiCalls("PATCH")).toHaveLength(1);
  expect(start).not.toHaveBeenCalled();
  view.rerender(page(true, 2));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(ipc.calls.filter(call => call.args.method === "PATCH").map(call => call.args.workspaceScope))
    .toEqual([ownerScope, ownerScope]);
});

it.each([
  { created: null, updated: null, label: null },
  { created: "unknown", updated: "invalid", label: null },
  { created: "2025-01-09T12:00:00Z", updated: null, label: "Added" },
  { created: null, updated: "2025-02-03T12:00:00Z", label: "Updated" },
])("uses only valid application dates in the source preview and saved detail ($created, $updated)", async ({ created, updated, label }) => {
  const pending = request<ApplicationDetail & { profile_id: string }>();
  const source = { ...listing, created_at: created, updated_at: updated };
  const board = { ...inventory, panels: { ...inventory.panels, onsite: { items: [source], total: 1, next_cursor: null } } };
  tracker(() => pending.promise, { board: () => board });
  const check = (view: ReturnType<typeof within>) => {
    const date = view.queryByText(/^(Added|Updated) /);
    if (label) {
      expect(date).toHaveTextContent(label);
      expect(date).toHaveAttribute("datetime", updated ?? created);
    } else expect(date).toBeNull();
    expect(view.queryByText(/Invalid Date/i)).toBeNull();
  };
  check(await openCard());
  await act(async () => pending.resolve({ ...record, created_at: created, updated_at: updated,
    career_os: { ...record.career_os, pulled_at: new Date().toISOString() } }));
  check(within(await screen.findByRole("region", { name: "Application" })));
});

it.each(["me", "managed"] as const)("opens Ask for a verified %s application from a still-loading preview without preparing a session", async ownerKind => {
  const foreign = ownerKind === "managed";
  const source = foreign ? { ...listing, user: { id: "managed-person", name: "Morgan" }, profile_id: "delegate" } : listing;
  const destination = foreign ? "delegate" : "me";
  const pending = request(), open = vi.fn(() => pending.promise), handoff = vi.fn(), ask = vi.fn();
  window.addEventListener("copilot:open-ask", ask);
  try {
    tracker(open, { board: () => ({ ...inventory, panels: { ...inventory.panels, onsite: { items: [source], total: 1, next_cursor: null } } }),
      props: { onHubRubyOpen: handoff, hubRubyConnection: { available: true, connected: true, account_type: foreign ? "admin" : "user", user: owner } } });
    const preview = await openCard();
    const action = preview.getByRole("button", { name: "Ask about this role" });
    fireEvent.click(action); fireEvent.click(action);
    expect(open).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ ...record, profile_id: destination }));
    if (foreign) {
      expect(ask).not.toHaveBeenCalled();
      expect(handoff).toHaveBeenCalledExactlyOnceWith("delegate", { id: record.id, role: record.role, action: "ask" });
    } else {
      expect(handoff).not.toHaveBeenCalled();
      expect(ask).toHaveBeenCalledOnce();
      expect((ask.mock.calls[0][0] as CustomEvent).detail).toEqual({ kind: "application", id: record.id });
    }
    expect(ipc.apiCalls("PATCH")).toEqual([]);
    expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path: "/career-os/applications/external-57/open",
      body: { user_id: source.user!.id, preview_only: true, company_hint: listing.company } }]);
  } finally { window.removeEventListener("copilot:open-ask", ask); }
});

async function openCard() {
  const panel = await screen.findByRole("region", { name: "On-site round" });
  await userEvent.click(await within(panel).findByRole("button", { name: "Alder Systems Engineer" }));
  return within(screen.getByRole("region", { name: "Application preview" }));
}

it.each([false, true])("shows the source résumé until the user chooses a local default (manual: %s)", async manual => {
  const sourceResume = { kind: "tailored" as const, label: "Engineering CV", filename: "alder-engineering.pdf" };
  const localResume = { ...record.resume!, label: "My default CV", manual };
  const pending = request<typeof record & { source_resume: typeof sourceResume }>();
  tracker(() => pending.promise);
  await openCard();
  await act(async () => pending.resolve({ ...record, source_resume: sourceResume, resume: localResume }));
  const resume = within(screen.getByRole("region", { name: "Resume" }));
  expect(resume.getByText(manual ? localResume.label : sourceResume.label)).toBeVisible();
  if (manual) {
    expect(resume.queryByText(sourceResume.filename)).toBeNull();
  } else {
    expect(resume.getByText(sourceResume.filename)).toBeVisible();
    expect(resume.getByText(/tailored for this application · HubRuby/i)).toBeVisible();
  }
  expect(ipc.apiCalls("PATCH")).toEqual([]);
});

it.each(["extracting", "extracted"] as const)("shows the attached résumé without processing badges while its status is %s", async status => {
  const pending = request();
  const attached = { ...record.resume!, label: "Alder engineering résumé", status };
  const pack = { pack_id: null, available: false, operation_state: "running" as const };
  tracker(() => pending.promise);
  await openCard();
  await act(async () => pending.resolve({ ...record, resume: attached, pack }));
  const drawer = within(screen.getByRole("dialog", { name: "Application details" }));
  expect(drawer.getByText(attached.label)).toBeVisible();
  expect(drawer.queryByText(/^(?:Résumé |Resume )?(Reading|Ready)$|Pack building/i)).toBeNull();
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([{ user_id: owner.id, preview_only: true, company_hint: listing.company }]);
  expect(ipc.apiCalls("PATCH")).toEqual([]);
});

it.each([
  { failure: "Upstream failed (HTTP 502)", quiet: false },
  { failure: "Network error: failed to fetch", quiet: false },
  { failure: "Try again in a minute (HTTP 429)", quiet: false },
  { failure: "Not Found (HTTP 404)", quiet: false },
  { failure: "Upstream failed (HTTP 502)", quiet: true },
])("keeps the read-only summary after $failure and retries once (quiet session: $quiet)", async ({ failure, quiet }) => {
  const first = request(), retry = request();
  const open = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
  tracker(open, { quiet });
  const preview = await openCard();
  const summaryVisible = () => {
    expect(preview.getByRole("heading", { name: listing.role })).toBeVisible();
    expect(preview.getByText(listing.company)).toBeVisible();
    expect(preview.getByText("On-site round")).toBeVisible();
    expect(preview.getByText("Alder careers")).toBeVisible();
    expect(preview.getByText(/Updated/)).toHaveAttribute("datetime", listing.updated_at);
    expect(preview.queryByRole("button", { name: /^(edit application|application actions)$/i })).toBeNull();
    expect(screen.queryByRole("region", { name: "Application" })).toBeNull();
  };
  summaryVisible();
  expect(preview.getByRole("status")).toHaveTextContent(/loading application details/i);
  expect(open).toHaveBeenCalledOnce();

  await act(async () => first.reject(new Error(failure)));
  summaryVisible();
  expect(preview.getByRole("status")).toHaveTextContent(/full application details are unavailable/i);
  const retryButton = preview.getByRole("button", { name: "Retry details" });
  // Two clicks in one render cycle must share one request.
  act(() => { fireEvent.click(retryButton); fireEvent.click(retryButton); });
  expect(open).toHaveBeenCalledTimes(2);
  expect(preview.getByRole("status")).toHaveTextContent(/loading application details/i);
  expect(screen.queryByRole("button", { name: "Retry details" })).toBeNull();

  await act(async () => retry.resolve(record));
  const full = within(await screen.findByRole("region", { name: "Application" }));
  expect(full.getByText(record.jd_text)).toBeVisible();
  expect(full.getByText(/Updated/)).toHaveAttribute("datetime", record.updated_at);
  expect(full.getByRole("button", { name: "Edit application" })).toBeEnabled();
  expect(screen.queryByRole("region", { name: "Application preview" })).toBeNull();
  const writes = ipc.calls.filter(c => c.args.method === "POST");
  expect(writes).toHaveLength(2);
  for (const { args } of writes) expect(args).toMatchObject({
    path: "/career-os/applications/external-57/open", body: { user_id: owner.id, preview_only: true, company_hint: listing.company }, workspaceScope: scope,
  });
  expect(ipc.apiCalls("PATCH")).toEqual([]);

});

it.each(["This account cannot open the application (HTTP 403)", "HubRuby no longer accepts this link (HTTP 409)"])(
  "removes the active summary and linked card when access is revoked: %s", async reason => {
    const pending = request(), recheck = vi.fn();
    tracker(() => pending.promise, { recheck });
    const preview = await openCard();
    expect(preview.getByRole("heading", { name: listing.role })).toBeVisible();
    ipc.api("GET", /^\/career-os\/applications$/, () => { throw new Error(reason); });
    await act(async () => pending.reject(new Error(reason)));
    expect(screen.queryByRole("region", { name: "Application preview" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry details" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Application" })).toBeNull();
    const board = within(screen.getByRole("group", { name: "Application board" }));
    expect(board.queryByRole("button", { name: "Alder Systems Engineer" })).toBeNull();
    expect(board.getByRole("button", { name: "Juniper Planner" })).toBeVisible();
    expect(recheck).toHaveBeenCalledOnce();
  },
);

it.each(["success", "failure"])("keeps the original board visible after Back and a late %s", async outcome => {
  const pending = request();
  tracker(() => pending.promise);
  const preview = await openCard();
  await userEvent.click(preview.getByRole("button", { name: "Close application details" }));
  const board = within(screen.getByRole("group", { name: "Application board" }));
  const panel = within(board.getByRole("region", { name: "On-site round" }));
  expect(panel.getByRole("button", { name: "Alder Systems Engineer" })).toBeVisible();
  await act(async () => {
    if (outcome === "success") pending.resolve(record);
    else pending.reject(new Error("Upstream failed (HTTP 502)"));
  });
  expect(screen.queryByRole("region", { name: "Application preview" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Application" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry details" })).toBeNull();
  expect(panel.getByRole("button", { name: "Alder Systems Engineer" })).toBeEnabled();
  expect(ipc.apiCalls("POST")).toHaveLength(1);
});

it("drops a missing source card after an owner-scoped 404 and keeps other authorized cards available", async () => {
  const pending = request(), recheck = vi.fn();
  const sibling = { ...listing, id: "external-93", company: "Cedar" };
  let removed = false;
  const board = () => {
    const items = removed ? [sibling] : [listing, sibling];
    return { ...inventory, panels: { ...inventory.panels, onsite: { items, total: items.length, next_cursor: null } } };
  };
  tracker(() => pending.promise, { recheck, board });
  await openCard();
  removed = true;
  await act(async () => pending.reject(new Error("HubRuby application not found for this owner (HTTP 404)")));
  expect(screen.queryByRole("region", { name: "Application preview" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry details" })).toBeNull();
  await waitFor(() => {
    const board = within(screen.getByRole("group", { name: "Application board" }));
    expect(board.queryByRole("button", { name: "Alder Systems Engineer" })).toBeNull();
    expect(board.getByRole("button", { name: "Cedar Systems Engineer" })).toBeVisible();
    expect(board.getByRole("button", { name: "Juniper Planner" })).toBeVisible();
  });
  expect(recheck).not.toHaveBeenCalled();
});

it("keeps the same board and scroll position beneath the drawer, restores focus and reuses a pending read", async () => {
  const pending = request();
  const open = vi.fn(() => pending.promise);
  tracker(open);
  const lane = await screen.findByRole("region", { name: "On-site round" });
  const cards = within(lane).getByRole("group", { name: "On-site round cards" });
  const trigger = within(lane).getByRole("button", { name: "Alder Systems Engineer" });
  cards.scrollTop = 120;
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const sheet = screen.getByRole("dialog", { name: "Application details" });
  expect(within(sheet).getByRole("button", { name: "Close application details" })).toHaveFocus();
  expect(lane).toBeVisible();
  expect(cards.scrollTop).toBe(120);
  expect(lane.closest("[hidden]")).toBeNull();
  expect(lane.closest('[aria-hidden="true"]')).not.toBeNull();
  const posting = within(sheet).getByRole("link", { name: "Job posting" });
  expect(posting).toHaveAttribute("href", listing.url);
  await userEvent.click(posting);
  expect(ipc.calls).toContainEqual({ cmd: "open_application_posting", args: { url: listing.url } });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("region", { name: "On-site round" })).toBe(lane);
  expect(cards.scrollTop).toBe(120);

  await userEvent.click(trigger);
  const reopened = screen.getByRole("dialog", { name: "Application details" });
  expect(within(reopened).getByText(listing.role)).toBeVisible();
  expect(open).toHaveBeenCalledOnce();
  await act(async () => pending.resolve(record));
  expect(screen.getByRole("dialog", { name: "Application details" })).toBe(reopened);
  expect(within(reopened).getByText(record.jd_text)).toBeVisible();
});

it("opens a prepared linked card's authorized summary before the refreshed materials arrive", async () => {
  const pending = request();
  tracker(() => pending.promise, { local: [record], board: () => ({
    ...inventory, linked_local_ids: [record.id], panels: { ...inventory.panels,
      onsite: { items: [{ ...listing, pulled: { application_id: record.id, pulled_at: "", changed: true } }], total: 1, next_cursor: null },
    },
  }) });
  const preview = await openCard();
  expect(preview.getByText(listing.company)).toBeVisible();
  expect(preview.getByRole("status")).toHaveTextContent(/loading application details/i);
  await act(async () => pending.resolve(record));
  expect(within(screen.getByRole("dialog")).getByText(record.jd_text)).toBeVisible();
});

it("opens a local role from List immediately and closes nested controls before the drawer", async () => {
  const pending = request<ApplicationDetail>();
  tracker(vi.fn());
  ipc.api("GET", /^\/applications\/native-3$/, () => pending.promise);
  ipc.api("GET", /^\/career-os\/applications$/, () => ({ items: [], next_cursor: null }));
  await userEvent.click(await screen.findByRole("radio", { name: "List" }));
  const list = await screen.findByRole("list", { name: "All applications" });
  const trigger = within(list).getByRole("button", { name: /Juniper.*Planner/ });
  await userEvent.click(trigger);
  const sheet = screen.getByRole("dialog", { name: "Application details" });
  expect(list).toBeVisible();
  expect(within(sheet).getByRole("heading", { name: "Planner" })).toBeVisible();
  await act(async () => pending.resolve(detail(native)));
  await userEvent.click(within(sheet).getByRole("button", { name: "Application actions" }));
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(sheet).toBeVisible();
  await userEvent.click(within(sheet).getByRole("button", { name: "Application actions" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /delete application/i }));
  expect(screen.getByRole("alertdialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await waitFor(() => expect(within(sheet).getByRole("button", { name: "Application actions" })).toHaveFocus());
  expect(sheet).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.getByRole("radio", { name: "List" })).toBeChecked();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});

it("opens a foreign card read-only during a live call without switching identity or fetching materials", async () => {
  const foreign = { ...listing, user: { id: "candidate-2", name: "Casey" }, profile_id: "other", updated_at: "unknown", created_at: "" };
  const open = vi.fn(), switchOwner = vi.fn();
  tracker(open, { quiet: true, props: { onHubRubyOpen: switchOwner }, board: () => ({
    ...inventory, panels: { ...inventory.panels, onsite: { items: [foreign], total: 1, next_cursor: null } },
  }) });
  const preview = await openCard();
  expect(preview.getByRole("heading", { name: listing.role })).toBeVisible();
  expect(preview.getByRole("status")).toHaveTextContent(/finish the current session/i);
  expect(preview.queryByText(/^(Added|Updated) /)).toBeNull();
  expect(preview.queryByRole("button", { name: /edit|retry/i })).toBeNull();
  expect(preview.getByRole("button", { name: "Start interview" })).toBeDisabled();
  expect(preview.getByRole("button", { name: "Practice mock interview" })).toBeDisabled();
  expect(preview.getByRole("button", { name: "Ask about this role" })).toBeDisabled();
  expect(open).not.toHaveBeenCalled();
  expect(switchOwner).not.toHaveBeenCalled();
});

it("opens a session's deep-linked local role in the drawer without preparing a remote card", async () => {
  ipc.api("GET", /^\/applications\/native-3$/, () => detail(native));
  tracker(vi.fn(), { props: { focus: { id: native.id, n: 1 } } });
  const sheet = screen.getByRole("dialog", { name: "Application details" });
  expect(await within(sheet).findByRole("heading", { name: native.role })).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
  expect(await screen.findByRole("group", { name: "Application board" })).toBeVisible();
});

it("retains saved notes and the earlier description while retrying missing source materials", async () => {
  const final = request();
  const earlier = { ...record, source_detail_pending: true, jd_text: "Earlier description", note: "Interview is on Monday." };
  const open = vi.fn().mockResolvedValueOnce(earlier).mockReturnValueOnce(final.promise);
  tracker(open);
  const panel = await screen.findByRole("region", { name: "On-site round" });
  await userEvent.click(within(panel).getByRole("button", { name: "Alder Systems Engineer" }));
  const sheet = screen.getByRole("dialog", { name: "Application details" });
  const scoped = within(sheet);
  const retry = await scoped.findByRole("button", { name: "Retry materials" });
  expect(scoped.getByText(earlier.note)).toBeVisible();
  expect(scoped.getByText(earlier.jd_text)).toBeVisible();
  act(() => { fireEvent.click(retry); fireEvent.click(retry); });
  expect(open).toHaveBeenCalledTimes(2);
  expect(scoped.getByText(earlier.jd_text)).toBeVisible();
  await act(async () => final.resolve({ ...record, note: earlier.note }));
  expect(scoped.getByText(record.jd_text)).toBeVisible();
  expect(scoped.getByText(earlier.note)).toBeVisible();
  expect(scoped.queryByRole("button", { name: "Retry materials" })).toBeNull();
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([{ user_id: owner.id, preview_only: true, company_hint: listing.company }, { user_id: owner.id, preview_only: true, company_hint: listing.company }]);
});

it("retries an older server that explicitly rejects the company hint without sending it again", async () => {
  const initial = request();
  const open = vi.fn().mockReturnValueOnce(initial.promise)
    .mockRejectedValueOnce(new Error("company_hint: Extra inputs are not permitted (HTTP 422)"))
    .mockResolvedValueOnce(record);
  tracker(open);
  const preview = await openCard();
  await act(async () => initial.reject(new Error("Not Found (HTTP 404)")));
  await userEvent.click(preview.getByRole("button", { name: "Retry details" }));
  expect(await within(screen.getByRole("dialog")).findByText(record.jd_text)).toBeVisible();
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([{ user_id: owner.id, preview_only: true, company_hint: listing.company }, { user_id: owner.id, preview_only: true, company_hint: listing.company }, { user_id: owner.id, preview_only: true }]);
});

it("keeps Tracker browsing read-only when a server rejects preview_only, including retries", async () => {
  const denied = new Error("preview_only: Extra inputs are not permitted (HTTP 422)");
  const pending = request();
  const open = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValue(denied);
  tracker(open);
  const preview = await openCard();
  await act(async () => pending.reject(denied));
  expect(await preview.findByRole("button", { name: "Retry details" })).toBeVisible();
  expect(open).toHaveBeenCalledTimes(1);
  await userEvent.click(preview.getByRole("button", { name: "Retry details" }));
  await waitFor(() => expect(preview.getByRole("button", { name: "Retry details" })).toBeEnabled());
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([
    { user_id: owner.id, preview_only: true, company_hint: listing.company },
    { user_id: owner.id, preview_only: true, company_hint: listing.company },
  ]);
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  expect(preview.getByRole("heading", { name: listing.role })).toBeVisible();
});

const missingOnReleasedServer = () => Promise.reject(new Error("Not Found (HTTP 404)"));
const prepared = { ...listing, pulled: { application_id: record.id, pulled_at: "", changed: true } };
const managedHome = { id: "managed-home", name: "Morgan", career_os_user_id: owner.id, me: false };
const admin = { available: true, connected: true, user: { id: "admin", name: "Admin" }, account_type: "admin" as const };
function boardWith(row: CareerOsItem) {
  return { ...inventory, panels: { ...inventory.panels, onsite: { ...inventory.panels.onsite, items: [row] } } };
}
function savedReads() {
  return ipc.calls.filter(call => call.cmd === "api_call" && call.args.path === "/applications/saved-57");
}
async function clickListedCard() {
  const panel = await screen.findByRole("region", { name: "On-site round" });
  await userEvent.click(await within(panel).findByRole("button", { name: "Alder Systems Engineer" }));
  return within(screen.getByRole("dialog", { name: "Application details" }));
}

it.each([false, true])("reads the actual saved JD, notes and résumé from the selected owner's workspace when /open is missing (delegated: %s)", async delegated => {
  const home = delegated ? managedHome.id : "me";
  const workspace = { ...scope, profile: delegated ? home : null };
  const saved = { ...record, note: "Discuss observability design.", resume: { ...record.resume!, kind: "tailored" as const, label: "Morgan's CV" } };
  ipc.api("GET", /^\/applications\/saved-57$/, () => saved);
  tracker(missingOnReleasedServer, { board: () => boardWith({ ...prepared, profile_id: home }),
    profile: { here: home, current: workspace.profile, profiles: delegated ? [managedHome] : [] },
    props: { workspaceScope: workspace, ...(delegated ? { hubRubyConnection: admin } : {}) } });
  const sheet = await clickListedCard();
  expect(await sheet.findByText(saved.jd_text)).toBeVisible();
  expect(sheet.getByText(saved.note)).toBeVisible();
  expect(sheet.getByText("Morgan's CV")).toBeVisible();
  expect(sheet.getByText("Showing the saved CoRuby application.")).toBeVisible();
  expect(sheet.getByRole("button", { name: "Edit application" })).toBeEnabled();
  expect(savedReads()).toHaveLength(1);
  expect(savedReads()[0].args).toMatchObject({ method: "GET", workspaceScope: workspace });
  expect(ipc.apiCalls().filter(call => !["GET", "HEAD"].includes(call.method)).map(call => call.path))
    .toEqual(["/career-os/applications/external-57/open"]);
});

it("hands a saved managed application to its verified owner and verifies the source ID after the switch", async () => {
  const handoff = vi.fn();
  const card = { ...prepared, profile_id: managedHome.id };
  const before = tracker(missingOnReleasedServer, { board: () => boardWith(card), props: { onHubRubyOpen: handoff, hubRubyConnection: admin },
    profile: { here: "me", current: null, profiles: [managedHome] } });
  const panel = await screen.findByRole("region", { name: "On-site round" });
  await userEvent.click(await within(panel).findByRole("button", { name: "Alder Systems Engineer" }));
  await waitFor(() => expect(handoff).toHaveBeenCalledWith(managedHome.id, { id: record.id, role: listing.role, action: "detail", sourceId: listing.id }));
  expect(savedReads()).toHaveLength(0);
  before.unmount();

  const workspace = { ...scope, profile: managedHome.id };
  ipc.api("GET", /^\/applications\/saved-57$/, () => record);
  tracker(missingOnReleasedServer, { profile: { here: managedHome.id, current: managedHome.id, profiles: [managedHome] },
    props: { focus: { id: record.id, n: 1, sourceId: listing.id }, workspaceScope: workspace, hubRubyConnection: admin } });
  const full = within(await screen.findByRole("dialog", { name: "Application details" }));
  expect(await full.findByText(record.jd_text)).toBeVisible();
  expect(savedReads().every(call => call.args.method === "GET" && (call.args.workspaceScope as typeof workspace).profile === managedHome.id)).toBe(true);
  expect(ipc.apiCalls("POST")).toHaveLength(1);
});

it("does not render another source's saved record when a scoped handoff's saved identifier is stale", async () => {
  const unrelated = { ...record, company: "Private unrelated company", jd_text: "Private unrelated description.",
    career_os: { ...record.career_os, application_id: "different-source" } };
  ipc.api("GET", /^\/applications\/saved-57$/, () => unrelated);
  tracker(missingOnReleasedServer, { local: [unrelated],
    props: { focus: { id: record.id, n: 1, sourceId: listing.id }, workspaceScope: { ...scope, profile: managedHome.id }, hubRubyConnection: admin },
    profile: { here: managedHome.id, current: managedHome.id, profiles: [managedHome] } });
  const sheet = within(screen.getByRole("dialog"));
  expect(await sheet.findByText(/no longer matches this HubRuby card/)).toBeVisible();
  expect(sheet.queryByText(unrelated.company)).toBeNull();
  expect(sheet.queryByText(unrelated.jd_text)).toBeNull();
  expect(sheet.queryByRole("button", { name: "Edit application" })).toBeNull();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});

it.each(["Application missing from this workspace (HTTP 404)", "Access denied (HTTP 403)"])(
  "does not read the saved UUID after a source authority failure: %s", async failure => {
    const pending = request();
    tracker(() => pending.promise, { board: () => boardWith(prepared) });
    await openCard();
    await act(async () => pending.reject(new Error(failure)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(savedReads()).toHaveLength(0);
    expect(ipc.apiCalls("POST")).toHaveLength(1);
  });

it.each([
  { authorize: "https://hub.example.test/oauth?client_id=private&state=discarded#other", valid: true },
  { authorize: "http://hub.example.test/oauth", valid: false },
  { authorize: "https://login:password@hub.example.test/oauth", valid: false },
])("builds the authenticated read-only source link from the configured HTTPS origin (valid: $valid)", async ({ authorize, valid }) => {
  ipc.api("GET", /^\/auth\/config$/, () => ({ career_os: { authorize_url: authorize } }));
  tracker(missingOnReleasedServer, { board: () => boardWith({ ...listing, resume: "tailored" }) });
  const sheet = await clickListedCard();
  expect(await sheet.findByText(/requires a server update/i)).toBeVisible();
  expect(sheet.getByText("Tailored résumé on file in HubRuby")).toBeVisible();
  await waitFor(() => expect(ipc.calls).toContainEqual(expect.objectContaining({ cmd: "api_call",
    args: expect.objectContaining({ method: "GET", path: "/auth/config", workspaceScope: scope }) })));
  if (valid) {
    const link = await sheet.findByRole("link", { name: "View details in HubRuby" });
    const expected = "https://hub.example.test/applications?application_id=external-57&detail_readonly=1";
    expect(link).toHaveAttribute("href", expected);
    await userEvent.click(link);
    expect(ipc.calls).toContainEqual({ cmd: "open_application_posting", args: { url: expected } });
  } else {
    expect(sheet.queryByRole("link", { name: "View details in HubRuby" })).toBeNull();
  }
  expect(sheet.getByRole("link", { name: "Job posting" })).toHaveAttribute("href", listing.url);
  expect(ipc.apiCalls("POST").map(call => call.path)).toEqual(["/career-os/applications/external-57/open"]);
});

it("keeps the authorized source visible when the saved CoRuby copy has been deleted", async () => {
  ipc.api("GET", /^\/applications\/saved-57$/, () => { throw new Error("Application not found (HTTP 404)"); });
  tracker(missingOnReleasedServer, { board: () => boardWith(prepared) });
  const sheet = await clickListedCard();
  expect(await sheet.findByText(/requires a server update/i)).toBeVisible();
  expect(sheet.getByRole("heading", { name: listing.role })).toBeVisible();
  expect(sheet.queryByRole("button", { name: "Edit application" })).toBeNull();
  expect(savedReads()).toHaveLength(1);
  expect(ipc.apiCalls("POST")).toHaveLength(1);
});
