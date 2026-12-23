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
    expect(within(wallet).getByText(/20 Rubies\/hour/)).toBeVisible();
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

describe("interview billing preferences", () => {
  const teams = [{ workspaceId: "north", name: "North" }, {
    workspaceId: "north", name: "North", sponsorshipId: "grant", remainingSeconds: 75,
  }];
  const setup = () => {
    ipc.api("GET", totals, () => balance);
    ipc.api("GET", history, () => ({ items: [], next_cursor: null }));
    render(<WalletProvider accountScope="scope-a" refreshKey="credits">{page()}</WalletProvider>);
  };

  const seats = {
    planName: "Studio", seatLimit: 10, used: 6, reserved: 1, available: 3, overLimit: false, renewalRequired: false,
  };

  it("shows team seats together with the selected wallet and keeps sponsorships separate", async () => {
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: 8, rubies_per_hour: 2, estimated_minutes: 240, workspace_name: "North", seats,
    }));
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: teams.map(item => ({ ...item, seats })), workspace_id: "north", sponsorship_id: null,
    }));
    setup();
    expect(await screen.findByText("8 Rubies")).toBeVisible();
    expect(await screen.findByText(/6 of 10 seats used · 1 reserved for invitations · 3 available/)).toBeVisible();
    fireEvent.click(screen.getByLabelText("Default for interviews"));
    fireEvent.click(screen.getByRole("option", { name: /Sponsored/ }));
    expect(screen.queryByText(/reserved for invitations/)).toBeNull();
    expect(screen.getByText(/Your current default is unchanged/)).toBeVisible();
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
  });

  it("reflects the member budget without quoting it as the whole team's balance", async () => {
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: 0, rubies_per_hour: 2, estimated_minutes: 0,
      workspace_name: "North", workspace_id: "north", member_limited: true, seats,
    }));
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: [{ ...teams[0], seats }], workspace_id: "north", sponsorship_id: null,
    }));
    setup();
    expect(await screen.findByText("Team spending limit reached")).toBeVisible();
    expect(screen.getByText(/reflects your team spending limit/)).toBeVisible();
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
  });

  it("refreshes the saved payer after another window switches between identically named teams", async () => {
    const options = [
      { workspaceId: "a", name: "Studio", seats },
      { workspaceId: "b", name: "Studio", seats: { ...seats, used: 3, available: 6 } },
    ];
    let index = 0;
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: 8, rubies_per_hour: 2, estimated_minutes: 240, workspace_name: "Studio",
      workspace_id: options[index].workspaceId, sponsorship_id: null, seats: options[index].seats,
    }));
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: options, workspace_id: options[index].workspaceId, sponsorship_id: null,
    }));
    setup();
    expect(await screen.findByText(/6 of 10 seats used/)).toBeVisible();
    expect(screen.getByLabelText("Default for interviews")).toHaveValue("a/");
    index = 1;
    fireEvent.focus(window);
    expect(await screen.findByText(/3 of 10 seats used/)).toBeVisible();
    expect(screen.getByLabelText("Default for interviews")).toHaveValue("b/");
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
  });

  it("retains an expired team as the saved source and shows why it cannot fund a call", async () => {
    const expired = { ...seats, renewalRequired: true };
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: 0, rubies_per_hour: 2, estimated_minutes: 0, workspace_name: "North", seats: expired,
    }));
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: [{ ...teams[0], seats: expired }], workspace_id: "north", sponsorship_id: null,
    }));
    setup();
    expect(await screen.findByText("Team renewal required")).toBeVisible();
    expect(await screen.findByText(/renew this team before your next interview/)).toBeVisible();
    const menu = screen.getByLabelText("Default for interviews");
    expect(menu).toHaveValue("north/");
    fireEvent.click(menu);
    expect(screen.getByRole("option", { name: /Renewal required/ })).toHaveAttribute("aria-disabled", "true");
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
  });

  it("only changes the default after Save and refreshes the actual sponsored balance", async () => {
    let selected = false;
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: selected ? 0.025 : 10, rubies_per_hour: 1,
      estimated_minutes: selected ? 1.25 : 600, workspace_name: selected ? "North" : null, sponsored: selected,
    }));
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: teams, workspace_id: selected ? "north" : null, sponsorship_id: selected ? "grant" : null,
    }));
    ipc.api("PUT", /^\/usage\/wallet\/source$/, () => { selected = true; return {}; });
    setup();
    const menu = await screen.findByLabelText("Default for interviews");
    expect(menu).toHaveValue("personal");
    fireEvent.click(menu);
    fireEvent.click(screen.getByRole("option", { name: /North · Sponsored · 1 min 15 sec left/ }));
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Save default" }));
    expect(await screen.findByText("Sponsored by North")).toBeVisible();
    expect(await screen.findByText("Saved for new interviews.")).toBeVisible();
    expect(ipc.apiCalls("PUT")).toEqual([{
      method: "PUT", path: "/usage/wallet/source",
      body: { previous_workspace_id: null, previous_sponsorship_id: null, workspace_id: "north", sponsorship_id: "grant" },
    }]);
    expect(ipc.calls.filter(c => String(c.args.path).startsWith("/usage/wallet")).every(c => c.args.accountScope === "scope-a")).toBe(true);
  });

  it.each([401, 403])("scopes a team source rejection to its operation (HTTP %s)", async status => {
    let rejected = false;
    ipc.api("GET", /^\/usage\/wallet$/, () => ({
      mode: "paid", available_rubies: 8, rubies_per_hour: 2, estimated_minutes: 240,
    }));
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: rejected ? [] : teams, workspace_id: null, sponsorship_id: null,
    }));
    ipc.api("PUT", /^\/usage\/wallet\/source$/, () => { rejected = true; throw new Error("HTTP " + status); });
    setup();
    fireEvent.click(await screen.findByLabelText("Default for interviews"));
    fireEvent.click(screen.getByRole("option", { name: "North · Team" }));
    fireEvent.click(screen.getByRole("button", { name: "Save default" }));
    if (status === 403) {
      expect(await screen.findByText(/team billing source is no longer available/)).toBeVisible();
      expect(screen.getByLabelText("Default for interviews")).toHaveValue("personal");
      expect(screen.queryByText(/Sign in again/)).toBeNull();
    } else {
      expect(await screen.findByText("Sign in again to view your credits.")).toBeVisible();
    }
    expect(ipc.apiCalls("PUT")).toHaveLength(1);
  });

  it("does not quietly switch an unavailable team to personal and recovers from a conflicting update", async () => {
    ipc.api("GET", /^\/usage\/wallet$/, () => { throw new Error("HTTP 503"); });
    let changed = false;
    ipc.api("GET", /^\/usage\/wallet\/sources$/, () => ({
      items: teams, workspace_id: changed ? "north" : "former", sponsorship_id: null,
    }));
    ipc.api("PUT", /^\/usage\/wallet\/source$/, () => { changed = true; throw new Error("HTTP 409"); });
    setup();
    const menu = await screen.findByLabelText("Default for interviews");
    expect(menu).toHaveValue("former/");
    fireEvent.click(menu);
    expect(screen.getByRole("option", { name: "Saved team unavailable" })).toHaveAttribute("aria-disabled", "true");
    expect(ipc.apiCalls("PUT")).toHaveLength(0);
    fireEvent.click(screen.getByRole("option", { name: "Personal" }));
    fireEvent.click(screen.getByRole("button", { name: "Save default" }));
    await screen.findByText(/Couldn’t confirm/);
    expect(menu).toHaveValue("north/");
    expect(ipc.apiCalls("PUT")[0].body).toMatchObject({ previous_workspace_id: "former", workspace_id: null });
  });
});
