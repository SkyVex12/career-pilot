import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Applications } from "../src/Applications";
import type { ApplicationDetail, ApplicationItem, CareerOsItem, TrackerBoardPage } from "../src/api";
import { ProfileContext } from "../src/profiles";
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

function tracker(open: () => Promise<typeof record>, options: {
  recheck?: () => void; quiet?: boolean; board?: () => TrackerBoardPage; local?: ApplicationItem[];
  props?: Partial<React.ComponentProps<typeof Applications>>;
} = {}) {
  const { recheck, quiet = false, board = () => inventory, local = [native] } = options;
  ipc.api("GET", /^\/applications$/, () => ({ applications: local }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
  ipc.api("GET", /^\/career-os\/applications$/, board);
  ipc.api("POST", openPath, open);
  return render(<ToastProvider quiet={quiet}><ProfileContext.Provider value={{ here: "me", current: null, profiles: [] }}>
    <Applications running={quiet} workspaceScope={scope} hubRubyConnection={{ available: true, connected: true, user: owner, account_type: "user" }}
      onRetryHubRubyLink={recheck} {...options.props} />
  </ProfileContext.Provider></ToastProvider>);
}

async function openCard() {
  const panel = await screen.findByRole("region", { name: "On-site round" });
  await userEvent.click(await within(panel).findByRole("button", { name: "Alder Systems Engineer" }));
  return within(screen.getByRole("region", { name: "Application preview" }));
}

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
    expect(preview.queryByRole("button", { name: /^(edit application|mock interview|application actions)$/i })).toBeNull();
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
    path: "/career-os/applications/external-57/open", body: { user_id: owner.id }, workspaceScope: scope,
  });
  expect(writes[0].args.body).not.toHaveProperty("company_hint");
  expect(writes[1].args.body).toHaveProperty("company_hint", listing.company);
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
  expect(preview.queryByRole("button", { name: /edit|retry|mock interview/i })).toBeNull();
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
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([{ user_id: owner.id }, { user_id: owner.id, company_hint: listing.company }]);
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
  expect(ipc.apiCalls("POST").map(call => call.body)).toEqual([{ user_id: owner.id }, { user_id: owner.id, company_hint: listing.company }, { user_id: owner.id }]);
});
