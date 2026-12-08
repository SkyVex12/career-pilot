import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { CareerOsItem, Stage, TrackerSourcePanel } from "../src/api";
import { useTrackerBoardInventory } from "../src/trackerBoardInventory";
import { app } from "./fixtures";
import { ipc } from "./ipc";

const path = /^\/career-os\/applications$/;
const connection = { connected: true, available: true, account_type: "user" as const, user: { id: "u", name: "Dana" } };
const scope = { accountScope: "account", profile: null };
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
  expect(calls[1].get("cursor")).toBe("o2");
  expect(result.current.panels.offer).toMatchObject({ loading: true, total: 4 });
  expect(result.current.panels.applied).toMatchObject({ loading: false, cursor: "a2" });
  await act(async () => { finish(board({ offer: batch([row("O2", "offer")], 4) }, ["prepared"])); });
  expect(result.current.items.map(r => r.id)).toEqual(["A", "O", "O2"]);
  expect(result.current.panels.offer).toMatchObject({ complete: true, total: 4, loading: false });
  expect(calls).toHaveLength(2);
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
      default: throw new Error("the original flat board response must be used as the first page");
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
