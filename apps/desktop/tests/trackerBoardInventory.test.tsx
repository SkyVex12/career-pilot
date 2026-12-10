import { webcrypto } from "node:crypto";
import { legacyReadBudget } from "../src/legacyTrackerReads";
import { StrictMode } from "react";
import { emit } from "@tauri-apps/api/event";
import { defaultTrackerPanels } from "../src/pairing";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CareerOsItem, Stage, TrackerSourcePanel } from "../src/api";
import { useTrackerBoardInventory, useTrackerOpening } from "../src/trackerBoardInventory";
import { app } from "./fixtures";
import { ipc } from "./ipc";

const path = /^\/career-os\/applications$/;
const connection = { connected: true, available: true, account_type: "user" as const, user: { id: "u", name: "Dana" } };
const scope = { accountScope: "", profile: null };
let accountNumber = 0;
beforeEach(() => { scope.accountScope = "tracker-test-" + ++accountNumber; });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const noChange = () => {};
const row = (id: string, stage: Stage = "applied"): CareerOsItem => ({
  id, stage, company: id, role: "Engineer", user: connection.user, pulled: null, url: null, source_site: null,
  created_at: "", updated_at: "", profile_id: "me", resume: "none",
});
const batch = (items: CareerOsItem[], total = items.length, next_cursor: string | null = null): TrackerSourcePanel =>
  ({ items, total, next_cursor });
const lookup = (link: string) => new URL(link, "https://test.invalid").searchParams;
const board = (panels: Record<string, TrackerSourcePanel>, ids: string[] = []) =>
  ({ board: null, linked_local_ids: ids, panels: { applied: batch([]), interview: batch([]), offer: batch([]), rejected: batch([]), ...panels } });
const local = [app("native", "Native", "Designer")];
const catalog = { local, here: "me" };

it("shares a still-pending opening read even when the server takes longer than the freshness window", async () => {
  vi.useFakeTimers();
  let reads = 0, finish!: (value: unknown) => void;
  ipc.api("GET", path, () => { reads++; return new Promise(resolve => { finish = resolve; }); });
  const hook = renderHook(() => useTrackerOpening(scope, connection, true));
  await tick(30_001);
  hook.result.current?.prepare();
  const pending = hook.result.current?.take();
  const response = board({ applied: batch([row("one")]) });
  await act(async () => finish(response));
  expect(await pending).toEqual(response);
  expect(reads).toBe(1);
});

it("discards unclaimed board reads on writes, relinks, expiry and profile changes", async () => {
  vi.useFakeTimers();
  let reads = 0;
  ipc.api("GET", path, () => board({ offer: batch([row(String(++reads), "offer")]) }));
  const initialProps = { profile: null as string | null, linkedAt: "first", ready: true, connected: true };
  const hook = renderHook(({ profile, linkedAt, ready, connected }) =>
    useTrackerOpening({ ...scope, profile }, { ...connection, connected, connected_at: linkedAt }, ready), { initialProps });
  await tick(1);
  const first = hook.result.current!;
  const changed = { ...initialProps, profile: "managed" };
  hook.rerender(changed);
  await tick(1);
  expect(first.take()).toBeUndefined();
  expect(reads).toBe(2);
  const managed = hook.result.current!;
  hook.rerender({ ...changed, linkedAt: "second" });
  await tick(1);
  expect(managed.take()).toBeUndefined();
  expect(reads).toBe(3);
  await act(() => emit("copilot://data-changed", "/applications/edited"));
  expect(hook.result.current?.take()).toBeUndefined();
  hook.rerender({ ...initialProps, linkedAt: "third" });
  await tick(1);
  await tick(30_001);
  expect(hook.result.current?.take()).toBeUndefined();
  hook.rerender({ ...initialProps, connected: false });
  await tick(1);
  expect(hook.result.current).toBeNull();
  expect(reads).toBe(4);
});

it("keeps same-workspace matches visible and recovers a turn search through the scoped list after HTTP 502", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const searches: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const params = lookup(url);
    if (!params.get("q")) return board({ interview: batch([row("Turnstone", "interview"), row("Elsewhere", "interview")]) });
    searches.push(params);
    if (params.has("view")) throw "HubRuby is temporarily unavailable (HTTP 502)";
    return new Promise(resolve => { finish = resolve; });
  });
  const hook = renderHook(({ query }) => useTrackerBoardInventory(true, connection, scope, query, noChange, catalog),
    { initialProps: { query: "" } });
  await tick(60);
  hook.rerender({ query: "turn" });
  expect(hook.result.current.items.map(item => item.id)).toEqual(["Turnstone"]);
  expect(hook.result.current.panels.interview).toMatchObject({ loading: true, total: null });
  await tick(250);
  expect(searches.map(params => params.get("q"))).toEqual(["turn", "turn"]);
  expect(hook.result.current.error).toBeNull();
  await act(async () => { finish({ items: [row("Return", "offer")], next_cursor: null }); });
  expect(hook.result.current.items.map(item => item.id)).toEqual(["Return"]);
  expect(hook.result.current.panels.offer.total).toBe(1);
  expect(hook.result.current.panels.interview.total).toBe(0);
});

it("shows lane loading through brief board and list outages, exposes inline retries after persistent failure, and recovers", async () => {
  vi.useFakeTimers();
  let available = false, reads = 0;
  ipc.api("GET", path, () => {
    ++reads;
    if (!available) throw "Temporarily unavailable (HTTP 502)";
    return board({});
  });
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "turn", noChange, catalog));
  await tick(250);
  expect(result.current.panels.offer.loading).toBe(true);
  expect(result.current.error).toBeNull();
  await tick(3000);
  expect(result.current.panels.offer).toMatchObject({ loading: false, total: null, error: expect.stringContaining("502") });
  const attempts = reads;
  await tick(10000);
  expect(reads).toBe(attempts);
  available = true;
  act(() => result.current.retry("offer"));
  await tick(10);
  expect(result.current.error).toBeNull();
  expect(result.current.panels.offer.total).toBe(0);
});

it("requests all panels together and independently appends one panel without changing its siblings or confirmed count", async () => {
  let finish!: (value: unknown) => void;
  const calls: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const q = lookup(url); calls.push(q);
    expect(q.get("view")).toBe("board"); expect(q.get("include_board")).toBe("true");
    if (q.has("list_id")) return new Promise(resolve => { finish = resolve; });
    return board({ applied: batch([row("A")], 83, "a2"), offer: batch([row("O", "offer")], 4, "o2") }, ["prepared"]);
  });
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await waitFor(() => expect(result.current.panels.applied?.total).toBe(83));
  expect(result.current.linkedLocalIds.has("prepared")).toBe(true);
  expect(result.current.items.map(r => r.id)).toEqual(["A", "O"]);
  act(() => { result.current.more("offer"); result.current.more("offer"); });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(calls).toHaveLength(2);
  expect(calls[0].get("progressive")).toBe("true");
  expect(calls[0].get("complete_if_small")).toBe("true");
  expect(calls[0].get("complete_board_limit")).toBe("500");
  expect(calls[0].get("card_view")).toBe("true");
  expect(calls[1].has("progressive")).toBe(false);
  expect(calls[1].has("complete_if_small")).toBe(false);
  expect(calls[1].has("complete_board_limit")).toBe(false);
  expect(calls.map(call => call.get("limit"))).toEqual(["25", "25"]);
  expect(calls[1].get("cursor")).toBe("o2");
  expect(result.current.panels.offer).toMatchObject({ loading: true, total: 4 });
  expect(result.current.panels.applied).toMatchObject({ loading: false, cursor: "a2" });
  await act(async () => { finish(board({ offer: batch([row("O2", "offer")], 4) }, ["prepared"])); });
  expect(result.current.items.map(r => r.id)).toEqual(["A", "O", "O2"]);
  expect(result.current.panels.offer).toMatchObject({ complete: true, total: 4, loading: false });
  expect(calls).toHaveLength(2);
});

it("follows each signed lane cursor at its advertised size and retains that size when a marker is omitted", async () => {
  const requests: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const q = lookup(url); requests.push(q);
    if (!q.has("list_id")) return board({
      applied: { ...batch([row("A1")], 100, "applied-2"), next_page_limit: 50 },
      offer: batch([row("O1", "offer")], 2, "offer-2"),
    });
    if (q.get("list_id") === "offer") return board({ offer: batch([row("O2", "offer")], 2) });
    return board({ applied: q.get("cursor") === "applied-2" ? batch([row("A2")], 100, "applied-3") : batch([row("A3")], 100) });
  });
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await waitFor(() => expect(result.current.panels.applied?.cursor).toBe("applied-2"));
  act(() => { result.current.more("applied"); result.current.more("offer"); });
  await waitFor(() => expect(result.current.panels.offer.complete).toBe(true));
  await waitFor(() => expect(result.current.panels.applied.cursor).toBe("applied-3"));
  act(() => result.current.more("applied"));
  await waitFor(() => expect(result.current.panels.applied.complete).toBe(true));
  expect(requests.map(q => [q.get("cursor"), q.get("limit")])).toEqual([
    [null, "25"], ["applied-2", "50"], ["offer-2", "25"], ["applied-3", "50"],
  ]);
  expect(new Set(result.current.items.map(r => r.id))).toEqual(new Set(["A1", "A2", "A3", "O1", "O2"]));
});

it("shows every row from a complete unfiltered board immediately and requests no additional pages", async () => {
  const lanes: Stage[] = ["applied", "interview", "offer", "rejected"];
  const expected = lanes.map((stage, i) => Array.from({ length: [54, 4, 2, 1][i] }, (_, n) => row(stage + n, stage)));
  const requests: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    requests.push(lookup(url));
    return { ...board(Object.fromEntries(lanes.map((key, i) => [key, batch(expected[i])]))), complete_board: true };
  });
  const { result, rerender } = renderHook(({ query }) => useTrackerBoardInventory(true, connection, scope, query, noChange, catalog),
    { initialProps: { query: "" } });
  await waitFor(() => expect(result.current.items.map(r => r.id)).toEqual(expected.flat().map(r => r.id)));
  expect(requests[0].get("complete_if_small")).toBe("true");
  expect(["q", "cursor", "list_id", "stage", "user_id"].every(key => !requests[0].has(key))).toBe(true);
  for (const lane of lanes) {
    expect(result.current.panels[lane]).toMatchObject({ complete: true, cursor: null, loading: false });
    act(() => result.current.more(lane));
  }
  expect(requests).toHaveLength(1);
  rerender({ query: "Applied" });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1].get("q")).toBe("Applied");
  expect(requests[1].has("complete_if_small")).toBe(false);
});

it("publishes the first authorized cards and starts all visible stages while count hints and other lanes are still pending", async () => {
  let releaseHints!: (value: ArrayBuffer) => void;
  vi.stubGlobal("crypto", { subtle: { digest: () => new Promise<ArrayBuffer>(resolve => { releaseHints = resolve; }) } });
  try {
    const lanes = new Map<string, (value: unknown) => void>();
    ipc.api("GET", path, url => {
      const params = lookup(url);
      if (params.get("progressive") === "true") return { items: [row("First card")], next_cursor: "25" };
      const stage = params.get("stage");
      if (!stage) throw new Error("Unexpected duplicate first page");
      return new Promise(resolve => { lanes.set(stage, resolve); });
    });
    const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, { ...catalog, hintScope: "example" }));
    await waitFor(() => expect([...lanes.keys()].sort()).toEqual(["applied", "interview", "offer", "rejected"]));
    expect(result.current.items.map(item => item.id)).toEqual(["First card"]);
    expect(result.current.panels.applied).toMatchObject({ loading: false, total: null });
    expect(result.current.panels.interview.loading).toBe(true);
    await act(async () => { lanes.get("interview")!({ items: [row("Second card", "interview")], next_cursor: null }); });
    expect(result.current.items.map(item => item.id)).toContain("Second card");
    expect(result.current.panels.interview).toMatchObject({ loading: false, total: 1 });
    expect(result.current.panels.offer.loading).toBe(true);
    await act(async () => { releaseHints(new ArrayBuffer(32)); });
  } finally { vi.unstubAllGlobals(); }
});

it("seeds rare stages independently and privately finishes legacy counts without mounting all 115 source rows", async () => {
  const all = Array.from({ length: 115 }, (_, i) => row("A" + i));
  let release!: (result: { items: CareerOsItem[]; next_cursor: null }) => void;
  const reads: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const q = lookup(url); reads.push(q);
    if (q.get("view") === "board") return { items: all.slice(0, 50), next_cursor: "global2" };
    switch (q.get("stage")) {
      case "offer": return { items: [row("Rare", "offer")], next_cursor: null };
      case "interview": case "rejected": return { items: [], next_cursor: null };
      case "applied":
        if (q.get("cursor") === "s3") return new Promise(resolve => { release = resolve; });
        return q.has("cursor") ? { items: all.slice(50, 100), next_cursor: "s3" } : { items: all.slice(0, 50), next_cursor: "s2" };
      default:
        if (q.get("cursor") === "global2") return { items: all.slice(50, 100), next_cursor: "global3" };
        if (q.get("cursor") === "global3") return { items: [...all.slice(100), row("Rare", "offer")], next_cursor: null };
        throw new Error("the original flat board response must be used as the first page");
    }
  });
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await waitFor(() => expect(result.current.panels.offer?.total).toBe(1));
  expect(result.current.items.find(r => r.id === "Rare")?.stage).toBe("offer");
  await waitFor(() => expect(release).toBeTypeOf("function"));
  expect(result.current.panels.applied).toMatchObject({ total: null, loading: false });
  expect(result.current.panels.rejected.total).toBe(0);
  expect(result.current.items.filter(r => r.stage === "applied")).toHaveLength(25);
  await act(async () => { release({ items: all.slice(100), next_cursor: null }); });
  await waitFor(() => expect(result.current.panels.applied.total).toBe(116));
  expect(result.current.items.filter(r => r.stage === "applied")).toHaveLength(25);
  const count = reads.length;
  act(() => result.current.more("applied"));
  expect(result.current.items.filter(r => r.stage === "applied")).toHaveLength(50);
  expect(reads).toHaveLength(count);
});

it("recognizes an ignored stage filter and finds a hidden role from a global cursor without scrolling its empty lane", async () => {
  const reads: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const q = lookup(url); reads.push(q);
    if (q.has("view")) throw "HubRuby provider has no board view (HTTP 501)";
    if (q.has("cursor")) return { items: [row("Rare", "offer")], next_cursor: null };
    return { items: [row("A")], next_cursor: "g2" };
  });
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await waitFor(() => expect(result.current.panels.offer?.total).toBe(1));
  expect(reads.find(q => !q.has("stage") && q.get("cursor") === "g2")).toBeTruthy();
  expect(result.current.panels.applied.total).toBe(2);
  expect(result.current.items.map(r => r.id)).toEqual(["A", "Rare"]);
});

it("discards late rows from a previous profile and does not downgrade authorization or transport failures", async () => {
  let finish!: (value: unknown) => void;
  const invalid = vi.fn();
  let deny = false;
  ipc.api("GET", path, () => {
    if (deny) throw "The other account is unauthorized (HTTP 403)";
    return new Promise(resolve => { finish = resolve; });
  });
  const hook = renderHook(({ profile }: { profile: string }) => useTrackerBoardInventory(true, connection, { ...scope, profile }, "", invalid, catalog),
    { initialProps: { profile: "old" } });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  deny = true;
  hook.rerender({ profile: "next" });
  await waitFor(() => expect(hook.result.current.error).toContain("403"));
  await act(async () => { finish(board({ applied: batch([row("Old")]) })); });
  expect(hook.result.current.items).toEqual([]);
  expect(invalid).toHaveBeenCalledOnce();
  expect(ipc.apiCalls("GET")).toHaveLength(2);
});


it("refreshes edited details on return, clears deleted linked IDs and drops an older pending page", async () => {
  let requests = 0, settle!: (value: unknown) => void;
  ipc.api("GET", path, url => {
    ++requests;
    if (lookup(url).has("cursor")) return new Promise(resolve => { settle = resolve; });
    return requests === 1 ? board({ applied: batch([row("Deleted")], 50, "a2") }, ["local-deleted"])
      : board({ applied: batch([row("Fresh")], 3) });
  });
  const hook = renderHook(({ active }) => useTrackerBoardInventory(active, connection, scope, "", noChange, catalog),
    { initialProps: { active: true } });
  await waitFor(() => expect(hook.result.current.panels.applied?.total).toBe(50));
  act(() => hook.result.current.more("applied"));
  await waitFor(() => expect(settle).toBeTypeOf("function"));
  hook.rerender({ active: false });
  act(() => hook.result.current.refreshBoard());
  await act(async () => { settle(board({ applied: batch([row("Stale")], 50) }, ["local-deleted"])); });
  expect(requests).toBe(2);
  hook.rerender({ active: true });
  await waitFor(() => expect(hook.result.current.panels.applied?.total).toBe(3));
  expect(hook.result.current.items.map(r => r.id)).toEqual(["Fresh"]);
  expect(hook.result.current.linkedLocalIds.size).toBe(0);
  const reads = ipc.calls.filter(c => c.cmd === "api_call");
  const last = reads[reads.length - 1];
  expect(last.args.refresh).toBe(true);
});

it.each([
  { message: "The application board changed. Refresh the tracker. (HTTP 409)", restarts: true },
  { message: "The HubRuby connection changed. Try again. (HTTP 409)", restarts: false },
  { message: "Profile not found (HTTP 404)", restarts: false },
])("distinguishes a stale board cursor from revoked or unavailable profile access: $message", async ({ message, restarts }) => {
  const invalid = vi.fn();
  let requests = 0;
  ipc.api("GET", path, url => {
    ++requests;
    if (lookup(url).has("cursor")) throw message;
    return requests === 1 ? board({ applied: batch([row("Before")], 50, "a2") }) : board({ offer: batch([row("Current", "offer")]) });
  });
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", invalid, catalog));
  await waitFor(() => expect(result.current.panels.applied?.cursor).toBe("a2"));
  act(() => result.current.more("applied"));
  if (restarts) {
    await waitFor(() => expect(result.current.items.map(r => r.id)).toEqual(["Current"]));
    expect(requests).toBe(3);
    expect(invalid).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(result.current.error).toContain(message));
    expect(result.current.items).toEqual([]);
    expect(requests).toBe(2);
    expect(invalid).toHaveBeenCalledOnce();
  }
});

it("preserves a local move and exact destination count if an older panel page contains a duplicate role", async () => {
  const moved = row("Changed");
  let settle!: (v: unknown) => void;
  ipc.api("GET", path, url => lookup(url).has("cursor") ? new Promise(resolve => { settle = resolve; }) :
    board({ applied: batch([moved], 3, "more") }));
  const { result } = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await waitFor(() => expect(result.current.panels.applied?.total).toBe(3));
  act(() => result.current.more("applied"));
  await waitFor(() => expect(settle).toBeTypeOf("function"));
  act(() => {
    result.current.saved(moved, { ...app("prepared", "Updated", "Engineer"), stage: "offer" }, true);
    result.current.adjustPanelCounts("applied", "offer");
  });
  await act(async () => { settle(board({ applied: batch([moved, row("Another")], 3) })); });
  expect(result.current.panels.applied.total).toBe(2);
  expect(result.current.panels.offer.total).toBe(1);
  expect(result.current.items.find(r => r.id === moved.id)?.pulled?.tracker?.stage).toBe("offer");
});

it("preserves the authorized layout while a different search loads and reuses only the exact prior query", async () => {
  const custom = { id: "team", version: 2, lists: defaultTrackerPanels.map(p => ({ ...p, id: "team-" + p.id })) };
  const page = (name: string, total: number) => ({ board: custom, panels: Object.fromEntries(custom.lists.map((p, i) =>
    [p.id, i === 0 ? batch([row(name)], total) : batch([])])) });
  const reads: string[] = [];
  let settle!: (data: unknown) => void;
  ipc.api("GET", path, link => {
    const q = lookup(link).get("q") || ""; reads.push(q);
    return q ? new Promise(resolve => { settle = resolve; }) : page("Whole workspace", 6603);
  });
  const hook = renderHook(({ q }) => useTrackerBoardInventory(true, connection, scope, q, noChange, catalog),
    { initialProps: { q: "" }, wrapper: StrictMode });
  await waitFor(() => expect(hook.result.current.panels["team-applied"]?.total).toBe(6603));
  hook.rerender({ q: "Cedar" });
  expect(hook.result.current.board).toEqual(custom);
  expect(hook.result.current.items).toEqual([]);
  expect(hook.result.current.panels["team-applied"]).toMatchObject({ total: null, loading: true, counting: true });
  await waitFor(() => expect(settle).toBeTypeOf("function"));
  await act(async () => { settle(page("Cedar", 8)); });
  expect(hook.result.current.panels["team-applied"].total).toBe(8);
  hook.rerender({ q: "" });
  expect(hook.result.current.items.map(r => r.company)).toEqual(["Whole workspace"]);
  expect(hook.result.current.panels["team-applied"].total).toBe(6603);
  hook.rerender({ q: "Cedar" });
  expect(hook.result.current.items.map(r => r.company)).toEqual(["Cedar"]);
  expect(reads).toEqual(["", "Cedar"]);
});

it("searches a counted legacy board without reading its pages again, including a locally renamed application", async () => {
  vi.useFakeTimers();
  const layout = { id: "custom", version: 1, lists: defaultTrackerPanels };
  const all = Array.from({ length: 6603 }, (_, i) => row("Source " + i));
  const prepared = { ...app("local-1", "North Cedar", "Designer"), career_os: {
    application_id: all[100].id, pulled_at: "",
  } } as typeof local[number];
  all[100] = { ...all[100], pulled: { application_id: "local-1", pulled_at: "", changed: false,
    tracker: { company: "North Cedar", role: "Designer", stage: "interview" } } };
  const reads: string[] = [];
  ipc.api("GET", path, link => {
    const q = lookup(link); reads.push(link);
    if (q.get("q")) throw Error("Expected a search of the complete local corpus");
    if (q.has("view")) return { board: layout, items: all.slice(0, 50), next_cursor: "50" };
    if (q.has("stage") && q.get("stage") !== "applied") return { board: layout, items: [], next_cursor: null };
    const offset = Number(q.get("cursor") || 0), size = Number(q.get("limit"));
    return { board: layout, items: all.slice(offset, offset + size), next_cursor: offset + size < all.length ? String(offset + size) : null };
  });
  const selected = { local: [prepared], here: "me" };
  const hook = renderHook(({ q }) => useTrackerBoardInventory(true, connection, scope, q, noChange, selected), { initialProps: { q: "" } });
  await tick(59999);
  expect(hook.result.current.panels.applied?.total).toBeNull();
  expect(reads.length).toBeLessThanOrEqual(24);
  const firstMinute = reads.length;
  await tick(4 * 60_000);
  expect(hook.result.current.panels.applied.total).toBeNull();
  expect(reads.length - firstMinute).toBeLessThanOrEqual(4 * 24);
  await tick(60_000);
  expect(hook.result.current.panels.applied.total).toBe(6602);
  expect(hook.result.current.panels.interview.total).toBe(1);
  const previous = reads.length;
  hook.rerender({ q: "Cedar Designer" });
  expect(hook.result.current.panels.interview.total).toBe(1);
  expect(hook.result.current.panels.applied.total).toBe(0);
  expect(hook.result.current.items.map(r => r.id)).toEqual([all[100].id]);
  hook.rerender({ q: "Source 31" });
  expect(hook.result.current.panels.applied.total).toBe(all.filter(r => r.company.includes("31")).length);
  expect(hook.result.current.items.every(r => r.company.includes("31"))).toBe(true);
  hook.rerender({ q: "" });
  expect(hook.result.current.panels.applied.total).toBe(6602);
  expect(reads).toHaveLength(previous);
});

it("invalidates sibling counts on local changes and keeps private layout names out of another profile", async () => {
  const custom = { id: "private", version: 1, lists: defaultTrackerPanels.map(p => ({ ...p, title: "Private " + p.title })) };
  const reads: string[] = [];
  let profile = "first", defer!: (v: unknown) => void;
  ipc.api("GET", path, link => {
    const q = lookup(link).get("q") || ""; reads.push(profile + q);
    if (profile === "second") return new Promise(resolve => { defer = resolve; });
    return { ...board({ applied: batch([row(q || "Initial")], 9) }), board: custom };
  });
  const hook = renderHook(({ q, id }) => useTrackerBoardInventory(true, connection, { ...scope, profile: id }, q, noChange, catalog),
    { initialProps: { q: "", id: profile } });
  await waitFor(() => expect(hook.result.current.panels.applied?.total).toBe(9));
  hook.rerender({ q: "x", id: profile });
  await waitFor(() => expect(hook.result.current.items[0]?.id).toBe("x"));
  act(() => hook.result.current.adjustPanelCounts("applied", "offer"));
  hook.rerender({ q: "", id: profile });
  await waitFor(() => expect(reads.filter(r => r === "first")).toHaveLength(2));
  profile = "second";
  hook.rerender({ id: profile, q: "" });
  expect(hook.result.current.board).toBeNull();
  expect(hook.result.current.items).toEqual([]);
  await waitFor(() => expect(defer).toBeTypeOf("function"));
  await act(async () => { defer(board({})); });
  expect(hook.result.current.panels.applied.total).toBe(0);
});

it("clears the current search if another in-flight query discovers a revoked grant", async () => {
  const invalid = vi.fn();
  let rejectPage!: (err: unknown) => void;
  ipc.api("GET", path, link => {
    const q = lookup(link);
    if (q.has("cursor")) return new Promise((_resolve, reject) => { rejectPage = reject; });
    const name = q.get("q") || "Initial";
    return board({ applied: batch([row(name)], 99, "next") });
  });
  const hook = renderHook(({ q }) => useTrackerBoardInventory(true, connection, scope, q, invalid, catalog),
    { initialProps: { q: "" } });
  await waitFor(() => expect(hook.result.current.panels.applied?.total).toBe(99));
  act(() => hook.result.current.more("applied"));
  await waitFor(() => expect(rejectPage).toBeTypeOf("function"));
  hook.rerender({ q: "Private" });
  await waitFor(() => expect(hook.result.current.items[0]?.company).toBe("Private"));
  await act(async () => { rejectPage("Grant has been revoked (HTTP 403)"); });
  expect(hook.result.current.items).toEqual([]);
  expect(hook.result.current.board).toBeNull();
  expect(hook.result.current.error).toContain("403");
  expect(invalid).toHaveBeenCalledOnce();
});

it.each(["board tab", "search"])("on returning via %s, expires old rows and layout before the next authenticated response", async route => {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  const time = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  try {
    const oldLayout = { id: "old", version: 1, lists: defaultTrackerPanels.map(p => ({ ...p, title: "Old private " + p.title })) };
    let refreshing = false, finish!: (v: unknown) => void;
    ipc.api("GET", path, link => {
      if (refreshing) return new Promise(resolve => { finish = resolve; });
      return { ...board({ applied: batch([row(lookup(link).get("q") || "Old role")], 12) }), board: oldLayout };
    });
    const hook = renderHook(({ q, active }) => useTrackerBoardInventory(active, connection, scope, q, noChange, catalog),
      { initialProps: { q: "", active: true } });
    await waitFor(() => expect(hook.result.current.items[0]?.id).toBe("Old role"));
    if (route === "board tab") hook.rerender({ active: false, q: "" });
    else {
      hook.rerender({ active: true, q: "another" });
      await waitFor(() => expect(hook.result.current.items[0]?.id).toBe("another"));
    }
    refreshing = true;
    offset = 5 * 60_000 + 1;
    hook.rerender({ active: true, q: "" });
    expect(hook.result.current.items).toEqual([]);
    expect(hook.result.current.board).toBeNull();
    expect(hook.result.current.panels.applied?.total).toBeUndefined();
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const reads = ipc.calls.filter(c => c.cmd === "api_call");
    expect(reads[reads.length - 1].args.refresh).toBe(true);
    await act(async () => { finish(board({ offer: batch([row("New role", "offer")], 3) })); });
    expect(hook.result.current.items[0]?.id).toBe("New role");
    expect(hook.result.current.panels.offer.total).toBe(3);
  } finally { time.mockRestore(); }
});

it("finishes a short second page once and serves every card and exact lane count from those reads", async () => {
  vi.useFakeTimers();
  const stages: Stage[] = ["applied", "interview", "offer", "rejected"];
  const items = stages.flatMap((stage, index) => Array.from(
    { length: [54, 4, 2, 1][index] }, (_, i) => row(stage + i, stage),
  ));
  const reads: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const params = lookup(url); reads.push(params);
    const stage = params.get("stage"), start = Number(params.get("cursor")), end = start + Number(params.get("limit"));
    const rows = stage ? items.filter(r => r.stage === stage) : items;
    return { items: rows.slice(start, end), next_cursor: end < rows.length ? String(end) : null };
  });
  const hook = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await tick(200);
  expect(stages.map(stage => hook.result.current.panels[stage]?.total)).toEqual([55, 4, 2, 1]);
  expect(stages.every(stage => !hook.result.current.panels[stage].counting)).toBe(true);
  expect(reads).toHaveLength(7); // The global seed, four stage heads, the next Applied page and the global total check.
  act(() => hook.result.current.more("applied"));
  act(() => hook.result.current.more("applied"));
  await tick(200);
  expect(hook.result.current.items.map(r => r.id)).toEqual(items.map(r => r.id));
  expect(reads).toHaveLength(7);
});

it("counts 6,603 canonical source roles using numeric offsets, then pages the cards in source order", async () => {
  vi.useFakeTimers();
  const size = 6603, reads: URLSearchParams[] = [];
  ipc.api("GET", path, url => {
    const q = lookup(url); reads.push(q);
    if (q.has("stage") && q.get("stage") !== "applied") return { items: [], next_cursor: null };
    const offset = Number(q.get("cursor") || 0), limit = Number(q.get("limit"));
    return { items: Array.from({ length: Math.min(limit, Math.max(0, size - offset)) }, (_, i) => row("Role " + (offset + i))),
      next_cursor: offset + limit < size ? String(offset + limit) : null };
  });
  const hook = renderHook(({ localRows }) => useTrackerBoardInventory(true, connection, scope, "", noChange, { local: localRows, here: "me" }),
    { initialProps: { localRows: local } });
  await tick(150);
  expect(hook.result.current.panels.applied?.total).toBe(6604); // 6,603 source + one native.
  expect(hook.result.current.panels.applied).toMatchObject({ complete: false, counting: false });
  expect(reads.length).toBeLessThanOrEqual(24);
  expect(reads.some(q => Number(q.get("cursor")) > 6000)).toBe(true);
  expect(hook.result.current.items.map(r => r.id)).toEqual(Array.from({ length: 25 }, (_, i) => "Role " + i));
  const counted = reads.length;
  await tick(120_000);
  expect(reads).toHaveLength(counted);
  for (let i = 0; i < 6; ++i) { act(() => hook.result.current.more("applied")); await tick(10); }
  expect(hook.result.current.items.map(r => r.id)).toEqual(Array.from({ length: 175 }, (_, i) => "Role " + i));
  expect(hook.result.current.panels.applied.total).toBe(6604);
  expect(reads.filter(q => q.get("stage") === "applied" && q.get("cursor") === "50")).toHaveLength(1);
  expect(reads.slice(counted).map(q => q.get("cursor"))).toEqual(["100", "150"]);
  const source = hook.result.current.items[0];
  const copy = { ...app("prepared", source.company, source.role), career_os: { application_id: source.id, pulled_at: "" } } as typeof local[number];
  act(() => hook.result.current.saved(source, copy, true));
  hook.rerender({ localRows: [...local, copy] });
  expect(hook.result.current.panels.applied.total).toBe(6604);
  const moved = { ...copy, stage: "offer" as const };
  act(() => hook.result.current.saved(source, moved, false));
  hook.rerender({ localRows: [...local, moved] });
  expect(hook.result.current.panels.applied.total).toBe(6603);
  expect(hook.result.current.panels.offer.total).toBe(1);
  await tick(1000);
  expect(reads).toHaveLength(counted + 2);
  const unknown = { ...moved, id: "unverified", career_os: { ...moved.career_os!, application_id: "unknown" } };
  hook.rerender({ localRows: [...local, moved, unknown] });
  expect(hook.result.current.panels.applied.total).toBeNull();
});

it("shares the link allowance across profiles and reserves reads for scrolling and card opens", async () => {
  vi.useFakeTimers();
  const self = legacyReadBudget(scope.accountScope, "linked-owner"), delegated = legacyReadBudget(scope.accountScope, "linked-owner");
  for (let i = 0; i < 24; ++i) expect(self.reserve(false)).toBe(0);
  expect(delegated.reserve(false)).toBe(60_000);
  for (let i = 0; i < 12; ++i) expect(delegated.reserve(true)).toBe(0);
  expect(self.reserve(true)).toBe(60_000);
  expect(legacyReadBudget(scope.accountScope, "different-link").reserve(false)).toBe(0);
  await tick(60_000);
  expect(self.reserve(false)).toBe(0);
});

it("keeps visible rows on 429 and resumes at the same cursor after the provider window", async () => {
  vi.useFakeTimers();
  const reads: string[] = [];
  let limited = true;
  ipc.api("GET", path, url => {
    const q = lookup(url); reads.push(url);
    if (q.has("view")) return { items: [row("Visible")], next_cursor: "global" };
    if (!q.has("stage") && q.get("cursor") === "global") return { items: [row("Later")], next_cursor: null };
    if (q.get("stage") !== "applied") return { items: [], next_cursor: null };
    if (!q.has("cursor")) return { items: [row("Visible")], next_cursor: "next-page" };
    if (limited) throw "Too many requests; try again in a minute (HTTP 429)";
    return { items: [row("Later")], next_cursor: null };
  });
  const hook = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await tick(100);
  expect(hook.result.current.items.map(r => r.id)).toEqual(["Visible"]);
  const spent = reads.length;
  expect(reads.filter(link => lookup(link).get("cursor") === "next-page")).toHaveLength(1);
  act(() => hook.result.current.more("applied"));
  await tick(59_000);
  expect(reads).toHaveLength(spent);
  expect(hook.result.current.panels.applied).toMatchObject({ error: null, total: null });
  limited = false;
  await tick(1200);
  expect(hook.result.current.panels.applied.total).toBe(3);
  expect(hook.result.current.items.map(r => r.id)).toEqual(["Visible", "Later"]);
  expect(reads.filter(link => lookup(link).get("cursor") === "next-page")).toHaveLength(2);
});

it("seeds visible lanes after an exhausted proxy budget and defers optional reads for a minute", async () => {
  vi.useFakeTimers();
  const reads: string[] = [];
  ipc.api("GET", path, url => {
    const q = lookup(url); reads.push(url);
    if (q.has("view")) throw "HubRuby count budget reached. Retry background counts in 60 seconds. (HTTP 501)";
    if (!q.has("stage")) return q.has("cursor") ? { items: [row("Another")], next_cursor: null } : { items: [row("Visible")], next_cursor: "global" };
    if (q.get("stage") !== "applied") return { items: [], next_cursor: null };
    return q.has("cursor") ? { items: [row("Another")], next_cursor: null } : { items: [row("Visible")], next_cursor: "next" };
  });
  const hook = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, catalog));
  await tick(59_500);
  expect(hook.result.current.items.map(r => r.id)).toEqual(["Visible"]);
  expect(hook.result.current.panels.rejected.total).toBe(0);
  expect(reads.some(link => lookup(link).get("cursor") === "next")).toBe(false);
  await tick(1000);
  expect(hook.result.current.panels.applied.total).toBe(3);
});

it("reauthorizes deep prepared membership and a stored count after restart, including changed source inventory and denied grants", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const realNow = Date.now.bind(Date);
  let addTime = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + addTime);
  const copy = { ...app("local-copy", "Northwind Lab", "Analyst"), stage: "offer", career_os: {
    application_id: "deep-source", pulled_at: "", content_hash: null,
  } } as typeof local[number];
  const data = { local: [copy], here: "me", hintScope: "environment/account/profile/hint-scope" };
  const reads: URLSearchParams[] = [];
  let n = 6603, forbidden = false, revalidating = false;
  let allow!: () => void;
  const gate = new Promise<void>(resolve => { allow = resolve; });
  try {
    ipc.api("GET", path, async url => {
      const q = lookup(url); reads.push(q);
      if (forbidden) throw "Grant removed (HTTP 403)";
      const text = q.get("q"), stage = q.get("stage"), start = Number(q.get("cursor") || 0), size = Number(q.get("limit"));
      const deep = { ...row("deep-source"), company: "Northwind Lab", role: "Analyst", pulled: {
        application_id: copy.id, changed: false, pulled_at: "", tracker: { company: copy.company, role: copy.role, stage: copy.stage } } };
      if (text) return { items: text === copy.company ? [deep] : [], next_cursor: null };
      if (stage && stage !== "applied") return { items: [], next_cursor: null };
      if (revalidating && start > 6000) await gate;
      const items = Array.from({ length: Math.min(size, Math.max(0, n - start)) }, (_, i) =>
        start + i === 6111 ? deep : row("Private " + (start + i)));
      return { items, next_cursor: start + size < n ? String(start + size) : null };
    });
    const mount = () => renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, data));
    const cold = mount();
    await waitFor(() => expect(cold.result.current.panels.applied?.total).toBe(6602), { timeout: 4000 });
    expect(cold.result.current.panels.offer.total).toBe(1);
    expect(cold.result.current.items.some(r => r.id === "deep-source")).toBe(true);
    expect(reads.filter(q => q.get("q") === copy.company)).toHaveLength(1);
    const stored = localStorage.getItem("coruby.trackerOffsetHints.v1")!;
    expect(stored).toContain("6603");
    expect(stored).not.toMatch(/Northwind|Private|deep-source|hint-scope|local-copy/);
    cold.unmount();
    const before = reads.length;
    addTime += 61_000; n += 2; revalidating = true;
    const warm = mount();
    await waitFor(() => expect(reads.slice(before).some(q => q.get("cursor") === "6599")).toBe(true));
    expect(warm.result.current.panels.applied.total).toBeNull();
    await act(async () => { allow(); });
    await waitFor(() => expect(warm.result.current.panels.applied.total).toBe(6604));
    expect(warm.result.current.panels.offer.total).toBe(1);
    expect(reads.length - before).toBeLessThanOrEqual(10);
    warm.unmount();
    forbidden = true; addTime += 61_000;
    const denied = mount();
    await waitFor(() => expect(denied.result.current.error).toContain("403"));
    expect(denied.result.current.items).toEqual([]);
    expect(denied.result.current.panels.applied).toBeUndefined();
  } finally { clock.mockRestore(); vi.unstubAllGlobals(); }
});

it.each([[37, false], [91, false], [37, true]] as const)("keeps unassigned applications in order on a %i-row legacy board (opaque cursor %s)", async (size, opaque) => {
  vi.useFakeTimers();
  const raw = Array.from({ length: size }, (_, i) => row("Data " + i));
  raw[size - 2] = { ...raw[size - 2], stage: "unknown" };
  ipc.api("GET", path, url => {
    const q = lookup(url), cursor = q.get("cursor"), size = Number(q.get("limit"));
    if (opaque && cursor && !cursor.startsWith("page-")) throw Error("Unsupported cursor");
    const start = Number(cursor?.replace(/^page-/, "") || 0);
    const subset = q.has("stage") ? raw.filter(r => r.stage === q.get("stage")) : raw;
    return { items: subset.slice(start, start + size), next_cursor: start + size < subset.length ? (opaque ? "page-" : "") + (start + size) : null };
  });
  const emptyCatalog = { here: "me", local: [] };
  const hook = renderHook(() => useTrackerBoardInventory(true, connection, scope, "", noChange, emptyCatalog));
  await tick(60_050);
  expect(hook.result.current.panels.applied.total).toBe(size);
  for (let cap = 25; cap < size; cap += 25) act(() => hook.result.current.more("applied"));
  expect(hook.result.current.items.map(item => item.id)).toEqual(raw.map(item => item.id));
});
