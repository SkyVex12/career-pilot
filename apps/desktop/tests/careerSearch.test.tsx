import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Applications } from "../src/Applications";
import type { ApplicationItem, CareerOsConnection, CareerOsItem, TrackerLayout } from "../src/api";
import { ProfileContext } from "../src/profiles";
import { ToastProvider } from "../src/ui";
import { app, detail } from "./fixtures";
import { dragTrackerCard } from "./dragTrackerCard";
import { ipc } from "./ipc";

const scope = { accountScope: "account-1", profile: null };
const link: CareerOsConnection = { available: true, connected: true, account_type: "user", user: { id: "self", name: "Alex" } };
const sourcePath = /^\/career-os\/applications$/;
const openPath = /^\/career-os\/applications\/external\/open$/;
function source(id: string, company: string, extra: Partial<CareerOsItem> = {}): CareerOsItem {
  return { id, company, role: "Engineer", stage: "applied", url: null, source_site: null, created_at: "", updated_at: "",
    profile_id: "me", user: link.user!, resume: "tailored", pulled: null, ...extra };
}
const params = (path: string) => new URL(path, "https://fixture.invalid").searchParams;
const lanePage = (items: CareerOsItem[], total = items.length, next_cursor: string | null = null) => ({ items, total, next_cursor });
function grouped(pages: Record<string, ReturnType<typeof lanePage>>, layout: TrackerLayout | null = null) {
  const ids = layout?.lists.map(list => list.id) ?? ["applied", "interview", "offer", "rejected"];
  return { board: layout, linked_local_ids: [], panels: Object.fromEntries(ids.map(id => [id, pages[id] ?? lanePage([])])) };
}

function setup(items: ApplicationItem[] = []) {
  ipc.api("GET", /^\/applications$/, () => ({ applications: items }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
}
const tree = (props: React.ComponentProps<typeof Applications> = {}) =>
  <ToastProvider><ProfileContext.Provider value={{ current: null, here: "me", profiles: [] }}>
    <Applications workspaceScope={scope} hubRubyConnection={link} {...props} /></ProfileContext.Provider></ToastProvider>;
const prepared = () => ({ ...detail(app("local-7", "Harbor", "Engineer")), profile_id: "me",
  career_os: { application_id: "external", content_hash: null, pulled_at: "" } });

const teamBoard = {
  id: "team-board", version: 3, lists: [
    { id: "ap", title: "Applied", color: "indigo", position: 0, locked: true, on_enter_stage: "applied", default_for_stages: ["applied"] },
    { id: "phone", title: "Phone screen", color: "amber", position: 1, locked: false, on_enter_stage: "interview", default_for_stages: ["interview"] },
    { id: "pair", title: "Pair interview", color: "teal", position: 2, locked: false, on_enter_stage: "interview", default_for_stages: [] },
    { id: "hold", title: "On hold", color: "slate", position: 3, locked: false, on_enter_stage: null, default_for_stages: [] },
    { id: "off", title: "Offers", color: "emerald", position: 4, locked: false, on_enter_stage: "offer", default_for_stages: ["offer"] },
    { id: "rej", title: "Closed", color: "rose", position: 5, locked: false, on_enter_stage: "rejected", default_for_stages: ["rejected"] },
  ],
} satisfies TrackerLayout;

it("uses every configured list in order and honors HubRuby placements independently of stage", async () => {
  setup([app("native", "Native", "Analyst")]);
  ipc.api("GET", sourcePath, path => {
    expect(path).toContain("include_board=true");
    return { board: teamBoard, items: [source("external", "Harbor", { stage: "interview", board_list_id: "pair" })], next_cursor: null };
  });
  render(tree());
  const lane = await screen.findByRole("region", { name: "Pair interview" });
  const board = screen.getByRole("group", { name: "Application board" });
  expect(within(board).getAllByRole("region").map(el => el.getAttribute("aria-label"))).toEqual(teamBoard.lists.map(panel => panel.title));
  expect(within(lane).getByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  expect(within(screen.getByRole("region", { name: "On hold" })).getByText("No applications")).toBeVisible();
  expect(within(board).queryByText(/From HubRuby/i)).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  expect(within(screen.getByRole("list", { name: "All applications" })).getByText("Pair interview")).toBeVisible();
});

it("keeps the same configured panels, collapsed rails and horizontal position through search and zero results", async () => {
  setup();
  let finish!: (value: ReturnType<typeof grouped>) => void;
  ipc.api("GET", sourcePath, path => params(path).get("q") === "absent"
    ? new Promise(resolve => { finish = resolve; })
    : grouped({ phone: lanePage([source("harbor", "Harbor", { board_list_id: "phone", stage: "interview" })]) }, teamBoard));
  render(tree());
  await screen.findByRole("button", { name: "Harbor Engineer" });
  const strip = screen.getByRole("group", { name: "Application board" });
  const lane = within(strip).getByRole("region", { name: "Phone screen" });
  await userEvent.click(within(strip).getByRole("button", { name: "Collapse On hold panel" }));
  strip.scrollLeft = 80;
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
  expect(screen.getByRole("group", { name: "Application board" })).toBe(strip);
  expect(within(lane).getByRole("status", { name: "Loading Phone screen applications" })).toBeVisible();
  expect(within(lane).queryByText("Harbor")).toBeNull();
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => { finish(grouped({}, teamBoard)); });
  expect(within(lane).getByText("No matches in this panel")).toBeVisible();
  expect(within(strip).getByRole("button", { name: "Expand On hold panel" })).toHaveAttribute("aria-expanded", "false");
  expect(within(strip).getByRole("region", { name: "Phone screen" })).toBe(lane);
  expect(strip.scrollLeft).toBe(80);
});

it("moves a card by keyboard to another list with the same stage and then to a preserve-stage list", async () => {
  setup();
  const item = { ...prepared(), stage: "interview" as const };
  ipc.api("GET", sourcePath, () => ({ board: teamBoard, items: [source("external", "Harbor", { stage: "interview", board_list_id: "phone" })], next_cursor: null }));
  ipc.api("POST", openPath, () => item);
  ipc.api("PATCH", /^\/applications\/local-7$/, (_path, body) => ({ ...item, ...body as Partial<ApplicationItem> }));
  render(tree());
  const phone = await screen.findByRole("region", { name: "Phone screen" });
  within(phone).getByRole("button", { name: "Harbor Engineer" }).focus();
  await userEvent.keyboard(" {ArrowRight} ");
  const pair = screen.getByRole("region", { name: "Pair interview" });
  expect(await within(pair).findByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  await waitFor(() => expect(within(pair).getByRole("button", { name: "Harbor Engineer" })).toHaveFocus());
  await userEvent.keyboard(" {ArrowRight} ");
  expect(await within(screen.getByRole("region", { name: "On hold" })).findByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  expect(ipc.apiCalls("PATCH").map(call => call.body)).toEqual([
    { stage: "interview", tracker_placement: { board_id: teamBoard.id, list_id: "pair" } },
    { tracker_placement: { board_id: teamBoard.id, list_id: "hold" } },
  ]);
});

it.each([
  { panel: "Pair interview", id: "pair", stage: "interview" },
  { panel: "On hold", id: "hold", stage: "applied" },
])("creates a local role in $panel through its footer in one scoped request", async ({ panel, id, stage }) => {
  const local: ApplicationItem[] = [];
  setup(local);
  ipc.api("GET", sourcePath, () => ({ board: teamBoard, items: [], next_cursor: null }));
  ipc.api("POST", /^\/applications$/, (_path, body) => {
    const result = { ...detail(app("new", "Aster", "Designer")), ...body as Partial<ApplicationItem> };
    local.push(result);
    return result;
  });
  render(tree());
  const lane = await screen.findByRole("region", { name: panel });
  await userEvent.click(within(lane).getByRole("button", { name: "Add application to " + panel }));
  const form = within(screen.getByRole("dialog", { name: "Add application to " + panel }));
  await userEvent.type(form.getByLabelText("Company"), "Aster");
  await userEvent.type(form.getByLabelText("Role"), "Designer");
  await userEvent.type(form.getByLabelText("Job description"), "Design dashboards.");
  await userEvent.click(form.getByRole("button", { name: "Add application" }));
  expect(await within(lane).findByRole("button", { name: "Aster Designer" })).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(1);
  expect(ipc.apiCalls("POST")[0].body).toMatchObject({ stage, tracker_placement: { board_id: teamBoard.id, list_id: id } });
  expect(ipc.calls.find(call => call.args.method === "POST")?.args.workspaceScope).toEqual(scope);
  expect(ipc.apiCalls("PATCH")).toEqual([]);
});

it("restarts the grouped inventory when the board changes between panel pages", async () => {
  setup();
  let calls = 0;
  ipc.api("GET", sourcePath, url => {
    ++calls;
    if (calls === 1) return grouped({ ap: lanePage([source("one", "Old")], 3, "next") }, teamBoard);
    return grouped({ ap: lanePage([source("two", params(url).has("cursor") ? "Discarded" : "Current")]) }, { ...teamBoard, version: 4 });
  });
  render(tree());
  await screen.findByRole("button", { name: "Old Engineer" });
  fireEvent.wheel(screen.getByRole("group", { name: "Applied cards" }), { deltaY: 60 });
  expect(await screen.findByRole("button", { name: "Current Engineer" })).toBeVisible();
  expect(screen.queryByText("Old")).toBeNull();
  expect(screen.queryByText("Discarded")).toBeNull();
  expect(calls).toBe(3);
});

it("lists linked and native roles directly and keeps independent Board and List cursors without preparing documents", async () => {
  setup([app("native", "Native", "Analyst")]);
  const first = source("a", "Harbor"), next = source("b", "Beacon");
  ipc.api("GET", sourcePath, url => {
    const q = params(url);
    if (q.get("view") === "board") return grouped({ applied: q.has("cursor")
      ? lanePage([next, first], 3) : lanePage([first], 3, "board page 2") });
    return { items: [first], next_cursor: "list page 2" };
  });
  render(tree());
  expect(await screen.findByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Native Analyst" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /pull|import/i })).toBeNull();
  expect(within(screen.getByRole("group", { name: "Application board" })).queryByText(/resume/i)).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  expect(await screen.findByText("HubRuby tailored resume")).toBeVisible();
  await userEvent.click(screen.getByRole("radio", { name: "Board" }));
  fireEvent.wheel(screen.getByRole("group", { name: "Applied cards" }), { deltaY: 60 });
  expect(await screen.findByRole("button", { name: "Beacon Engineer" })).toBeVisible();
  expect(screen.getAllByRole("button", { name: "Harbor Engineer" })).toHaveLength(1);
  const reads = ipc.apiCalls("GET").filter(c => c.path.startsWith("/career-os/applications")).map(c => params(c.path));
  expect(reads.map(q => [q.get("view"), q.get("list_id"), q.get("cursor")])).toEqual([
    ["board", null, null], [null, null, null], ["board", "applied", "board page 2"],
  ]);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});

it("shows all exact counts and rare initial roles for a 6,603-application selected workspace before any panel scrolls", async () => {
  setup();
  const selected = { ...scope, profile: "selected-profile" };
  const calls: URLSearchParams[] = [];
  ipc.api("GET", sourcePath, url => {
    const q = params(url); calls.push(q);
    if (q.has("list_id")) return grouped({ pair: lanePage([source("later", "Later", { board_list_id: "pair" })], 20) }, teamBoard);
    const items = (id: string, title: string) => [source(id, title, { board_list_id: id })];
    return grouped({ ap: lanePage(items("ap", "North"), 6500, "applied cursor"), phone: lanePage(items("phone", "Phone"), 70, "phone cursor"),
      pair: lanePage(items("pair", "Rare pair"), 20, "pair cursor"), hold: lanePage(items("hold", "Holding"), 5, "hold cursor"),
      off: lanePage(items("off", "Rare offer"), 6, "offer cursor"), rej: lanePage(items("rej", "Closed"), 2, "rejected cursor") }, teamBoard);
  });
  render(tree({ workspaceScope: selected }));
  expect(await screen.findByRole("button", { name: "Rare offer Engineer" })).toBeVisible();
  expect(within(screen.getByRole("heading", { name: "Applied" })).getByText("6,500")).toBeVisible();
  expect(within(screen.getByRole("heading", { name: "On hold" })).getByText("5")).toBeVisible();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("6,603");
  expect(calls).toHaveLength(1);
  const panel = screen.getByRole("group", { name: "Pair interview cards" });
  expect(within(panel).getByRole("button", { name: "Rare pair Engineer" })).toBeVisible();
  fireEvent.wheel(panel, { deltaY: 60 });
  expect(await within(panel).findByRole("button", { name: "Later Engineer" })).toBeVisible();
  expect(calls.map(q => q.get("list_id"))).toEqual([null, "pair"]);
  expect(calls[1].get("cursor")).toBe("pair cursor");
  expect(ipc.calls.filter(c => String(c.args.path).startsWith("/career-os/applications")).every(c =>
    JSON.stringify(c.args.workspaceScope) === JSON.stringify(selected))).toBe(true);
});

it("prefetches near the end of List and deduplicates gestures without moving existing rows", async () => {
  setup();
  let finish!: (value: { items: CareerOsItem[]; next_cursor: string | null }) => void;
  const calls: string[] = [];
  ipc.api("GET", sourcePath, path => {
    if (params(path).get("view") === "board") return grouped({ applied: lanePage([source("one", "North")]) });
    calls.push(path);
    if (!path.includes("cursor=")) return { items: [source("one", "North")], next_cursor: "page2" };
    return new Promise(resolve => { finish = resolve; });
  });
  render(tree());
  await screen.findByRole("button", { name: "North Engineer" });
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  const list = screen.getByRole("region", { name: "Application list" });
  await within(list).findByText("North");
  Object.defineProperties(list, { scrollHeight: { configurable: true, value: 1500 }, clientHeight: { configurable: true, value: 300 } });
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "End" });
  fireEvent.wheel(list, { deltaY: 50 });
  expect(calls).toHaveLength(1);
  list.scrollTop = 800;
  fireEvent.scroll(list);
  fireEvent.wheel(list, { deltaY: 50 });
  fireEvent.keyDown(list, { key: "PageDown" });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(calls).toHaveLength(2);
  expect(within(list).getByText("North")).toBeVisible();
  expect(screen.queryByText("Loading HubRuby applications…")).toBeNull();
  await act(async () => finish({ items: [source("one", "North"), source("two", "West")], next_cursor: null }));
  expect(within(list).getAllByText("North")).toHaveLength(1);
  expect(within(list).getByText("West")).toBeVisible();
  fireEvent.keyDown(list, { key: "End" });
  expect(calls).toHaveLength(2);
});

it.each(["", "match"])("keeps saved later-page roles in source order with search %j", async query => {
  const later = { ...prepared(), company: "Match Birch" };
  setup([later, app("private", "Match private role", "Engineer")]);
  ipc.api("GET", sourcePath, path => {
    const p = params(path);
    const north = source("one", "Match North");
    if (p.get("view") === "board") return grouped({ applied: lanePage([north]) });
    if (p.has("cursor")) return { items: [north, source("external", "Original Birch label")], next_cursor: null };
    return { items: [north], next_cursor: "second" };
  });
  render(tree());
  await screen.findByRole("button", { name: "Match North Engineer" });
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  const list = screen.getByRole("region", { name: "Application list" });
  if (query) fireEvent.change(screen.getByRole("searchbox"), { target: { value: query } });
  await within(list).findByText("Match North");
  const companies = () => Array.from(list.querySelectorAll(".prep-index-row strong"), node => node.textContent);
  expect(companies()).toEqual(["Match private role", "Match North"]);
  fireEvent.wheel(list, { deltaY: 80 });
  await within(list).findByText("Match Birch");
  expect(companies()).toEqual(["Match private role", "Match North", "Match Birch"]);
});

it("keeps unmatched saved roles available after a complete search and when the link fails or disconnects", async () => {
  const cached = { ...prepared(), company: "Local edit" };
  setup([cached, app("private", "Native role", "Engineer")]);
  let offline = false;
  ipc.api("GET", sourcePath, path => {
    const p = params(path);
    if (p.get("view") === "board") return grouped({ applied: lanePage([source("one", "Fresh")]) });
    if (offline) throw new Error("Tracker unavailable (HTTP 503)");
    return p.get("q") ? { items: [], next_cursor: null } : { items: [source("one", "Fresh")], next_cursor: "second" };
  });
  const screenTree = render(tree());
  await screen.findByRole("button", { name: "Fresh Engineer" });
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  const list = screen.getByRole("region", { name: "Application list" });
  await within(list).findByText("Fresh");
  expect(within(list).queryByText("Local edit")).toBeNull();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Local edit" } });
  expect(await within(list).findByText("Local edit")).toBeVisible();
  offline = true;
  fireEvent.change(search, { target: { value: "" } });
  expect(await within(list).findByText("Native role")).toBeVisible();
  expect(await within(list).findByText("Local edit")).toBeVisible();
  screenTree.rerender(tree({ hubRubyConnection: { connected: false, available: true } }));
  expect(within(list).getByText("Local edit")).toBeVisible();
  expect(within(list).queryByText("Fresh")).toBeNull();
});

it("drops old results and scroll demand when the List search changes", async () => {
  setup();
  let finish!: (value: { items: CareerOsItem[]; next_cursor: string | null }) => void;
  const calls: string[] = [];
  ipc.api("GET", sourcePath, path => {
    if (params(path).get("view") === "board") return grouped({ applied: lanePage([source("one", "Initial")]) });
    calls.push(path);
    if (path.includes("q=new")) return { items: [source("new", "New employer")], next_cursor: "new-next" };
    if (path.includes("cursor=")) return new Promise(resolve => { finish = resolve; });
    return { items: [source("one", "Initial")], next_cursor: "old-next" };
  });
  render(tree());
  await screen.findByRole("button", { name: "Initial Engineer" });
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  const list = screen.getByRole("region", { name: "Application list" });
  await within(list).findByText("Initial");
  fireEvent.wheel(list, { deltaY: 80 });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  const search = screen.getByRole("searchbox");
  search.focus();
  fireEvent.change(search, { target: { value: "new" } });
  expect(await within(list).findByText("New employer")).toBeVisible();
  await act(async () => finish({ items: [source("old", "Stale employer")], next_cursor: "another-old" }));
  expect(screen.queryByText("Stale employer")).toBeNull();
  expect(search).toHaveFocus();
  expect(calls).toHaveLength(3);
});

it("preserves loaded cards and retries a failed next cursor on request", async () => {
  setup();
  let attempts = 0;
  ipc.api("GET", sourcePath, path => {
    if (!path.includes("cursor=")) return grouped({ applied: lanePage([source("one", "North")], 2, "p2") });
    if (++attempts === 1) throw new Error("Temporary failure");
    return grouped({ applied: lanePage([source("next", "South")], 2) });
  });
  render(tree());
  await screen.findByRole("button", { name: "North Engineer" });
  const panel = screen.getByRole("group", { name: "Applied cards" });
  fireEvent.keyDown(panel, { key: "End" });
  const retry = await screen.findByRole("button", { name: "Retry Applied applications" });
  expect(within(panel).getByText("North")).toBeVisible();
  fireEvent.wheel(panel, { deltaY: 80 });
  expect(attempts).toBe(1);
  await userEvent.click(retry);
  expect(await within(panel).findByRole("button", { name: "South Engineer" })).toBeVisible();
  expect(attempts).toBe(2);
});

it("opens only the chosen linked role under its scope and shows the returned materials", async () => {
  setup();
  ipc.api("GET", sourcePath, () => ({ items: [source("external", "Harbor")], next_cursor: null }));
  ipc.api("POST", openPath, prepared);
  render(tree());
  await userEvent.click(await screen.findByRole("button", { name: "Harbor Engineer" }));
  const record = within(await screen.findByRole("region", { name: "Application" }));
  expect(await record.findByText("We build routing.")).toBeInTheDocument();
  expect(record.getByRole("button", { name: "Practice mock interview" })).toBeEnabled();
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path: "/career-os/applications/external/open", body: { user_id: "self", preview_only: true, company_hint: "Harbor" } }]);
  expect(ipc.calls.find(c => c.args.path === "/career-os/applications/external/open")?.args.workspaceScope).toEqual(scope);
  expect(ipc.apiCalls("GET").some(c => c.path === "/applications/external")).toBe(false);
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  await userEvent.click(record.getByRole("button", { name: "Application actions" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /Delete application/ }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent("still appear in Interview Tracker");
});

it("deduplicates prepared roles and refreshes changed source material only on use", async () => {
  const existing = prepared(); setup([existing]);
  ipc.api("GET", sourcePath, () => ({ items: [source("external", "Old source name", { pulled: { application_id: existing.id,
    changed: true, pulled_at: "", tracker: { company: "Harbor", role: "Engineer", stage: "offer" } } })], next_cursor: null }));
  ipc.api("POST", openPath, () => ({ ...existing, jd_text: "New source description" }));
  render(tree());
  const card = await within(await screen.findByRole("region", { name: "Offer" })).findByRole("button", { name: "Harbor Engineer" });
  expect(screen.getAllByRole("button", { name: "Harbor Engineer" })).toHaveLength(1);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await userEvent.click(card);
  expect(await screen.findByText("New source description")).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(1);
});

it("opens a managed role in its verified owner's workspace for detail or mock without patching Me", async () => {
  setup();
  const handoff = vi.fn(), delegated = source("external", "Harbor", { profile_id: null, user: { id: "person-2", name: "Jordan" } });
  ipc.api("GET", sourcePath, () => ({ items: [delegated], next_cursor: null }));
  ipc.api("POST", openPath, () => ({ ...prepared(), profile_id: "their-profile" }));
  render(tree({ hubRubyConnection: { ...link, account_type: "admin" }, onHubRubyOpen: handoff }));
  expect(await screen.findByText("Jordan")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Open to edit stage" })).toBeNull();
  const card = screen.getByRole("button", { name: "Harbor Engineer" });
  expect(card).toHaveAccessibleDescription("Owner: Jordan");
  expect(card).not.toHaveAttribute("aria-keyshortcuts");
  await userEvent.click(card);
  await waitFor(() => expect(handoff).toHaveBeenCalledWith("their-profile", { id: "local-7", role: "Engineer", action: "detail" }));
  await userEvent.click(screen.getByRole("button", { name: "Start mock interview for Engineer at Harbor" }));
  await waitFor(() => expect(handoff).toHaveBeenCalledWith("their-profile", { id: "local-7", role: "Engineer", action: "mock" }));
  await userEvent.click(screen.getByRole("button", { name: "Start interview for Engineer at Harbor" }));
  await waitFor(() => expect(handoff).toHaveBeenCalledWith("their-profile", { id: "local-7", role: "Engineer", action: "interview" }));
  expect(ipc.apiCalls("POST").every(c => (c.body as { user_id: string }).user_id === "person-2")).toBe(true);
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
});


it("debounces linked search, drops late results, and clears remote-only rows on unlink", async () => {
  setup([app("native", "Native", "Analyst")]);
  let release!: (response: { items: CareerOsItem[]; next_cursor: null }) => void;
  ipc.api("GET", sourcePath, path => path.includes("q=old") ? new Promise(resolve => { release = resolve; }) :
    { items: path.includes("q=new") ? [source("new", "New employer")] : [], next_cursor: null });
  const view = render(tree());
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "old" } });
  await waitFor(() => expect(release).toBeDefined());
  fireEvent.change(input, { target: { value: "new" } });
  expect(await screen.findByRole("button", { name: "New employer Engineer" })).toBeVisible();
  await act(async () => { release({ items: [source("old", "Old employer")], next_cursor: null }); });
  expect(screen.queryByText("Old employer")).toBeNull();
  view.rerender(tree({ hubRubyConnection: { available: true, connected: false } }));
  expect(screen.queryByText("New employer")).toBeNull();
  fireEvent.change(input, { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Native Analyst" })).toBeVisible();
});

it("shows a separate recoverable linked-list failure and never declares an inaccessible list empty", async () => {
  setup(); let fails = true;
  ipc.api("GET", sourcePath, () => { if (fails) throw new Error("Provider unavailable"); return { items: [source("x", "Recovered")], next_cursor: null }; });
  render(tree());
  expect(await screen.findByText("Could not load HubRuby applications")).toBeVisible();
  expect(screen.queryByText("No applications yet")).not.toBeInTheDocument();
  fails = false;
  await userEvent.click(screen.getByRole("button", { name: "Retry HubRuby" }));
  expect(await screen.findByRole("button", { name: "Recovered Engineer" })).toBeVisible();
});


it("clears remote rows on revoked action and preserves local roles while access is rechecked", async () => {
  setup([app("native", "Native", "Analyst")]); let revoked = false; const recheck = vi.fn();
  ipc.api("GET", sourcePath, () => { if (revoked) throw new Error("HubRuby no longer accepts this link; connect again (HTTP 409)"); return { items: [source("external", "Harbor")], next_cursor: null }; });
  ipc.api("POST", openPath, () => { revoked = true; throw new Error("HubRuby no longer accepts this link; connect again (HTTP 409)"); });
  render(tree({ onRetryHubRubyLink: recheck }));
  await userEvent.click(await screen.findByRole("button", { name: "Harbor Engineer" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Harbor Engineer" })).toBeNull());
  expect(screen.getByRole("button", { name: "Native Analyst" })).toBeVisible();
  expect(await screen.findByRole("button", { name: "Retry HubRuby" })).toBeVisible();
  expect(recheck).toHaveBeenCalledOnce();
});
it("materializes only the selected role for stage changes and patches its verified local UUID", async () => {
  setup();
  ipc.api("GET", sourcePath, () => ({ items: [source("external", "Harbor"), source("x", "Beacon")], next_cursor: null }));
  ipc.api("POST", openPath, prepared);
  ipc.api("PATCH", /^\/applications\/local-7$/, () => ({ ...prepared(), stage: "offer" }));
  render(tree());
  const card = await screen.findByRole("button", { name: "Harbor Engineer" });
  dragTrackerCard(card, screen.getByRole("region", { name: "Offer" }));
  expect(await within(screen.getByRole("region", { name: "Offer" })).findByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path: "/career-os/applications/external/open", body: { user_id: "self", include_materials: false } }]);
  expect(ipc.apiCalls("PATCH")).toEqual([{ method: "PATCH", path: "/applications/local-7", body: { stage: "offer" } }]);
  expect(ipc.calls.find(c => c.args.method === "PATCH")?.args.workspaceScope).toEqual(scope);
});
it("distinguishes pending and failed account-link discovery from an empty tracker", async () => {
  setup(); const retry = vi.fn();
  const view = render(tree({ hubRubyConnection: null }));
  expect(await within(screen.getByRole("region", { name: "Applied" })).findByRole("status", { name: "Loading Applied applications" })).toBeVisible();
  expect(screen.queryByText("No applications yet")).toBeNull();
  view.rerender(tree({ hubRubyConnection: null, hubRubyLinkError: "Cannot reach the server", onRetryHubRubyLink: retry }));
  await userEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByText("No applications yet")).toBeNull();
});
