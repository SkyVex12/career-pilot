import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Applications } from "../src/Applications";
import type { CareerOsItem, TrackerBoardPage } from "../src/api";
import { ProfileContext } from "../src/profiles";
import { ToastProvider } from "../src/ui";
import { app, detail } from "./fixtures";
import { ipc } from "./ipc";

const owner = { id: "owner-12", name: "Morgan" };
const scope = { accountScope: "account-9", profile: null };
const listing: CareerOsItem = {
  id: "external-57", company: "Alder", role: "Systems Engineer", stage: "interview",
  source_site: "Alder careers", url: null, created_at: "", updated_at: "",
  user: owner, profile_id: "me", resume: "none", pulled: null, board_list_id: "onsite",
};
const record = {
  ...detail(app("saved-57", listing.company, listing.role, "interview")), profile_id: "me",
  jd_text: "Design fictional scheduling systems.",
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

function request() {
  let resolve!: (value: typeof record) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<typeof record>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function tracker(open: () => Promise<typeof record>, options: {
  recheck?: () => void; quiet?: boolean; board?: () => TrackerBoardPage;
} = {}) {
  const { recheck, quiet = false, board = () => inventory } = options;
  ipc.api("GET", /^\/applications$/, () => ({ applications: [native] }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
  ipc.api("GET", /^\/career-os\/applications$/, board);
  ipc.api("POST", openPath, open);
  render(<ToastProvider quiet={quiet}><ProfileContext.Provider value={{ here: "me", current: null, profiles: [] }}>
    <Applications running={quiet} workspaceScope={scope} hubRubyConnection={{ available: true, connected: true, user: owner, account_type: "user" }}
      onRetryHubRubyLink={recheck} />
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
  { failure: "Upstream failed (HTTP 502)", quiet: true },
])("keeps the read-only summary after $failure and retries once (quiet session: $quiet)", async ({ failure, quiet }) => {
  const first = request(), retry = request();
  const open = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
  tracker(open, { quiet });
  const preview = await openCard();
  const summaryVisible = () => {
    expect(preview.getByRole("heading", { name: listing.company })).toBeVisible();
    expect(preview.getByText(listing.role)).toBeVisible();
    expect(preview.getByText("On-site round")).toBeVisible();
    expect(preview.getByText("Alder careers")).toBeVisible();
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
  expect(full.getByRole("button", { name: "Edit application" })).toBeEnabled();
  expect(screen.queryByRole("region", { name: "Application preview" })).toBeNull();
  const writes = ipc.calls.filter(c => c.args.method === "POST");
  expect(writes).toHaveLength(2);
  for (const { args } of writes) expect(args).toMatchObject({
    path: "/career-os/applications/external-57/open", body: { user_id: owner.id }, workspaceScope: scope,
  });
});

it.each(["This account cannot open the application (HTTP 403)", "HubRuby no longer accepts this link (HTTP 409)"])(
  "removes the active summary and linked card when access is revoked: %s", async reason => {
    const pending = request(), recheck = vi.fn();
    tracker(() => pending.promise, { recheck });
    const preview = await openCard();
    expect(preview.getByRole("heading", { name: listing.company })).toBeVisible();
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
  await userEvent.click(preview.getByRole("button", { name: "Applications" }));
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
