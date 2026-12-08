import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProfiles } from "../src/profiles";
import { ipc } from "./ipc";

const me = { id: "dana", name: "Dana Wells", me: true, career_os_user_id: null };
const work = { id: "work", name: "Work", me: false, career_os_user_id: "other" };
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const reads = (path: string) => ipc.calls.filter(call => call.cmd === "api_call" && call.args.path === path);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("finishes account discovery when startup settings restore a saved delegated workspace", async () => {
  ipc.api("GET", /^\/profiles$/, () => ({ items: [me, work] }));
  const { result, rerender } = renderHook(({ ready, saved }) =>
    useProfiles(ready, saved, ready ? "owner" : "", undefined, { scope: ready ? "7" : null, signedInAs: "Dana" }),
    { initialProps: { ready: false, saved: null as string | null } });
  rerender({ ready: true, saved: work.id });
  await advance(1);
  expect(result.current.state.profiles).toEqual([me, work]);
  expect(result.current.state.here).toBe(work.id);
  expect(result.current.state.loading).toBe(false);
  expect(reads("/profiles")).toHaveLength(1);
});

it("recovers the signed-in name during a failed discovery, then reloads profiles with backoff", async () => {
  ipc.api("GET", /^\/profiles$/, () => {
    if (reads("/profiles").length < 3) throw new Error("Server is starting");
    return { items: [me, work] };
  });
  ipc.api("GET", /^\/me$/, () => ({ id: me.id, display_name: "", email: "dana@example.org" }));
  const { result } = renderHook(() => useProfiles(true, null, "owner", undefined, { scope: "7", signedInAs: "" }));
  await advance(1);
  expect(result.current.state.signedInAs).toBe("dana@example.org");
  expect(result.current.state.retry).toBeTypeOf("function");
  await advance(2_000);
  expect(reads("/profiles")).toHaveLength(2);
  await advance(3_900);
  expect(reads("/profiles")).toHaveLength(2);
  await advance(100);
  expect(result.current.state.profiles).toEqual([me, work]);
  expect(result.current.state.signedInAs).toBe(me.name);
  expect(result.current.state.retry).toBeUndefined();
  await advance(30_000);
  expect(reads("/profiles")).toHaveLength(3);
  expect(reads("/me")).toHaveLength(1);
  expect(reads("/me")[0].args.accountScope).toBe("7");
  expect(reads("/profiles").every(call => call.args.accountScope === undefined)).toBe(true);
});

it("retains the selected workspace on a transient or incomplete response and coalesces reconnect and manual retries", async () => {
  ipc.api("GET", /^\/profiles$/, () => ({ items: [me, work] }));
  const { result } = renderHook(() => useProfiles(true, work.id, "owner", undefined, { signedInAs: "Dana" }));
  await advance(1);
  expect(result.current.state.here).toBe(work.id);
  ipc.api("GET", /^\/profiles$/, () => ({ items: [] }));
  await act(async () => { await result.current.reload(); });
  expect(result.current.state.profiles).toEqual([me, work]);
  expect(result.current.state.retry).toBeTypeOf("function");
  let finish!: (response: unknown) => void;
  ipc.api("GET", /^\/profiles$/, () => new Promise(resolve => { finish = resolve; }));
  act(() => {
    result.current.state.retry?.();
    window.dispatchEvent(new Event("online"));
  });
  expect(reads("/profiles")).toHaveLength(3);
  await act(async () => finish({ items: [me, work] }));
  expect(result.current.state.retry).toBeUndefined();
  expect(result.current.state.current).toBe(work.id);
  expect(ipc.calls.some(call => call.cmd === "set_profile")).toBe(false);
  expect(reads("/me")).toHaveLength(0);
});

it("preserves a confirmed personal name when the current workspace grant is refused", async () => {
  ipc.api("GET", /^\/profiles$/, () => ({ items: [me, work] }));
  const { result } = renderHook(() => useProfiles(true, work.id, "owner"));
  await advance(1);
  ipc.api("GET", /^\/profiles$/, () => { throw new Error("Workspace unavailable (HTTP 403)"); });
  await act(async () => { await result.current.reload(); });
  expect(result.current.state.profiles).toEqual([]);
  expect(result.current.state.signedInAs).toBe(me.name);
  expect(result.current.state.current).toBeNull();
  expect(result.current.state.retry).toBeTypeOf("function");
});

it("ignores late account and workspace reads after switching accounts or signing out", async () => {
  let oldProfile!: (response: unknown) => void, oldIdentity!: (response: unknown) => void;
  ipc.api("GET", /^\/profiles$/, () => new Promise(resolve => { oldProfile = resolve; }));
  ipc.api("GET", /^\/me$/, () => new Promise(resolve => { oldIdentity = resolve; }));
  const { result, rerender } = renderHook(({ owner, ready }) =>
    useProfiles(ready, null, owner, undefined, { scope: owner }), { initialProps: { owner: "1", ready: true } });
  await advance(1);
  ipc.api("GET", /^\/profiles$/, () => { throw new Error("Offline"); });
  ipc.api("GET", /^\/me$/, () => ({ display_name: "Robin West" }));
  rerender({ owner: "2", ready: true });
  expect(result.current.state.signedInAs).toBeUndefined();
  await advance(1);
  expect(result.current.state.signedInAs).toBe("Robin West");
  await act(async () => { oldProfile({ items: [me, work] }); oldIdentity({ display_name: "Former user" }); });
  expect(result.current.state.profiles).toEqual([]);
  expect(result.current.state.signedInAs).toBe("Robin West");
  expect(reads("/me").map(call => call.args.accountScope)).toEqual(["1", "2"]);
  rerender({ owner: "3", ready: false });
  expect(result.current.state.signedInAs).toBeUndefined();
  expect(result.current.state.retry).toBeUndefined();
  await advance(30_000);
  expect(reads("/profiles")).toHaveLength(2);
});
