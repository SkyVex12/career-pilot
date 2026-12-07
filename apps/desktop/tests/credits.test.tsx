import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Credits } from "../src/Credits";
import { WalletProvider } from "../src/Wallet";
import { AccountUsageProvider, RemainingMinutes } from "../src/Usage";
import type { CreditHistoryItem, UsageTotals } from "../src/api";
import { ipc, pending } from "./ipc";

const history = /^\/usage\/history$/;
const totals = /^\/usage\/totals$/;
const balance: UsageTotals = {
  tracking_only: true, measurement: "connected-v1", as_of: "2026-12-02T12:00:00Z",
  total_seconds: 6062, total_minutes: 6062 / 60, total_sessions: 3,
  assigned_minutes: 120, remaining_minutes: (7200 - 6062) / 60,
  session_id: null, session_seconds: null, session_minutes: null, last_connected_at: null,
};
function entry(id: string, seconds: number, mode: CreditHistoryItem["mode"] = null): CreditHistoryItem {
  return { id, delta_seconds: seconds, mode, kind: mode ? "live_usage" : "allocation", occurred_at: "2026-12-01T15:00:00Z" };
}
const page = (account = "scope-a", back = () => {}) =>
  <AccountUsageProvider account={account} running={false} lastKnown={{ remaining_minutes: 5, as_of: balance.as_of }}>
    <RemainingMinutes onOpen={() => {}} /><Credits accountScope={account} onBack={back} />
  </AccountUsageProvider>;

describe("the account Credits page", () => {
  it("shows the paid wallet and its estimate without presenting the local allowance as spendable", async () => {
    ipc.api("GET", totals, () => balance);
    ipc.api("GET", history, () => ({ items: [], next_cursor: null }));
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: 18, rubies_per_hour: 20, estimated_minutes: 54,
    }));
    render(<WalletProvider accountScope="scope-a" refreshKey="credits">{page()}</WalletProvider>);
    const wallet = screen.getByRole("region", { name: "Ruby wallet" });
    expect(await within(wallet).findByText("18 Rubies")).toBeVisible();
    expect(within(wallet).getByText(/About 54 min available/)).toBeVisible();
    expect(within(wallet).getByText("Session time used")).toBeVisible();
    expect(within(wallet).queryByText("Time assigned")).toBeNull();
    expect(within(wallet).queryByRole("meter")).toBeNull();
  });

  it("shares the header's balance and presents dated signed activity, including sub-minute debits", async () => {
    ipc.api("GET", totals, () => balance);
    ipc.api("GET", history, () => ({ items: [entry("adjust", -60), entry("short", -0.26, "meeting"), entry("call", -5, "interview"), entry("assign", 7200)], next_cursor: null }));
    const back = vi.fn();
    render(page("scope-a", back));
    const table = await screen.findByRole("table", { name: "Time history" });
    expect(within(table).getByText("−5 sec")).toBeVisible();
    expect(within(table).getByText("−<1 sec")).toBeVisible();
    expect(within(table).getByText("Interview")).toBeVisible();
    expect(within(table).getByText("Time removed")).toBeVisible();
    expect(within(table).getByText("+2 hr")).toBeVisible();
    expect(table.querySelector("time")?.dateTime).toBe("2026-12-01T15:00:00Z");
    expect(await screen.findByText("18 min 58 sec")).toBeVisible();
    expect(screen.getByText("1 hr 41 min 2 sec")).toBeVisible();
    expect(ipc.apiCalls("GET").filter(call => call.path === "/usage/totals")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(back).toHaveBeenCalledOnce();
  });

  it("displays the last confirmed balance during startup and keeps the balance usable on older servers", async () => {
    ipc.api("GET", totals, pending);
    ipc.api("GET", history, () => { throw "Not found (HTTP 404)"; });
    render(page());
    expect(screen.getByText("5 min")).toBeVisible();
    expect(screen.getByText(/Last confirmed/)).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent("Time history is unavailable on this server.");
    ipc.api("GET", history, () => ({ items: [], next_cursor: null }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "No credit activity yet" })).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("keeps the first page through a failed next read and retries the same cursor without duplicate rows", async () => {
    ipc.api("GET", totals, () => balance);
    const first = entry("call", -17, "meeting");
    ipc.api("GET", history, () => ({ items: [first], next_cursor: "page-two" }));
    render(page());
    await screen.findByText("−17 sec");
    ipc.api("GET", history, () => { throw "Connection lost"; });
    fireEvent.click(screen.getByRole("button", { name: "Load more activity" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load more activity.");
    expect(screen.getByText("−17 sec")).toBeVisible();
    ipc.api("GET", history, () => ({ items: [first, entry(first.id, 37)], next_cursor: null }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("+37 sec")).toBeVisible();
    expect(screen.getAllByText("−17 sec")).toHaveLength(1);
    expect(ipc.apiCalls("GET").filter(call => call.path.includes("cursor=page-two"))).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Load more activity" })).toBeNull();
  });

  it("isolates history per sign-in and clears private balance and entries after a definitive credential failure", async () => {
    ipc.api("GET", totals, pending);
    let finish!: (page: {items: CreditHistoryItem[]; next_cursor: null}) => void;
    ipc.api("GET", history, () => new Promise(resolve => { finish = resolve; }));
    const view = render(page());
    expect(screen.getByText("Loading time history…")).toBeInTheDocument();
    ipc.api("GET", history, () => ({ items: [entry("b-call", -15, "standup")], next_cursor: "b-next" }));
    view.rerender(page("scope-b"));
    expect(await screen.findByText("−15 sec")).toBeVisible();
    await act(async () => { finish({ items: [entry("a-call", -35, "meeting")], next_cursor: null }); });
    expect(screen.queryByText("−35 sec")).toBeNull();
    ipc.api("GET", history, () => { throw "Invalid token (HTTP 401)"; });
    fireEvent.click(screen.getByRole("button", { name: "Load more activity" }));
    expect(await screen.findByText("Sign in again to view your credits.")).toBeVisible();
    expect(screen.queryByText("−15 sec")).toBeNull();
    expect(screen.queryByRole("region", { name: "Credit balance" })).toBeNull();
    expect(ipc.calls.filter(c => c.args.path === "/usage/history?limit=20").map(c => c.args.accountScope)).toEqual(["scope-a", "scope-b"]);
  });
});
