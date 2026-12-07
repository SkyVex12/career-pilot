import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WalletBadge, WalletProvider } from "../src/Wallet";
import { AccountUsageProvider } from "../src/Usage";
import { ipc } from "./ipc";

const route = /^\/usage\/wallet$/;
const paid = (available: number, rate: number | null = 20) =>
  ({ mode: "paid", available_rubies: available, rubies_per_hour: rate, estimated_minutes: rate ? available * 60 / rate : null });
const page = (accountScope = "payer", refreshKey = "start") =>
  <AccountUsageProvider account={accountScope} running={false} lastKnown={{ remaining_minutes: 99, as_of: "2026-12-01T12:00:00Z" }}>
    <WalletProvider accountScope={accountScope} refreshKey={refreshKey}>
      <WalletBadge current={false} onOpen={() => {}} />
    </WalletProvider>
  </AccountUsageProvider>;
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
afterEach(() => vi.useRealTimers());

it("refreshes purchasable minutes on focus after spending shared Rubies and on session entry", async () => {
  vi.useFakeTimers();
  let balance = paid(30);
  ipc.api("GET", route, () => balance);
  const view = render(page());
  await tick();
  expect(screen.getByRole("button", { name: "Session credits, 90 min left" })).toBeVisible();
  balance = paid(28);
  fireEvent(window, new Event("focus"));
  await tick();
  expect(screen.getByRole("button", { name: "Session credits, 84 min left" })).toBeVisible();
  balance = paid(0.25);
  fireEvent(window, new Event("focus"));
  await tick();
  expect(screen.getByRole("button", { name: /less than one minute left/i })).toBeVisible();
  balance = paid(1, null);
  view.rerender(page("payer", "workspace"));
  await tick();
  expect(screen.getByRole("button", { name: /unavailable/i })).toBeVisible();
  expect(screen.queryByRole("button", { name: /99 min left/i })).toBeNull();
  balance = paid(0);
  view.rerender(page());
  await tick();
  expect(screen.getByRole("button", { name: "Session credits, 0 min left" })).toBeVisible();
  balance = paid(-1);
  fireEvent(window, new Event("focus"));
  await tick();
  expect(screen.getByRole("button", { name: "Session credits, 0 min left" })).toHaveAttribute("data-balance", "empty");
  expect(ipc.calls.filter(call => call.cmd === "api_call" && call.args.path === "/usage/wallet").every(call =>
    call.args.accountScope === "payer" && call.args.refresh === true)).toBe(true);
});

it("uses the account's minute balance on an installation without session billing", async () => {
  vi.useFakeTimers();
  ipc.api("GET", route, () => ({ mode: "legacy", available_rubies: null, rubies_per_hour: null, estimated_minutes: null }));
  ipc.api("GET", /^\/usage\/totals$/, () => ({ session_id: null, remaining_minutes: 51, assigned_minutes: 60 }));
  render(page());
  await tick();
  expect(screen.getByRole("button", { name: "Session credits, 51 min left" })).toBeVisible();
});

it("isolates late responses by login and hides funding estimates after a failed read", async () => {
  vi.useFakeTimers();
  let finish!: (balance: ReturnType<typeof paid>) => void;
  ipc.api("GET", route, () => new Promise(resolve => { finish = resolve; }));
  const view = render(page("first"));
  await tick();
  ipc.api("GET", route, () => paid(2));
  view.rerender(page("second"));
  await tick();
  await act(async () => finish(paid(200)));
  expect(screen.getByRole("button", { name: "Session credits, 6 min left" })).toBeVisible();
  ipc.api("GET", route, () => { throw new Error("HTTP 503"); });
  fireEvent(window, new Event("focus"));
  await tick();
  expect(screen.getByRole("button", { name: /unavailable/i })).toBeVisible();
  expect(screen.queryByRole("button", { name: /\d+ min left/i })).toBeNull();
});
