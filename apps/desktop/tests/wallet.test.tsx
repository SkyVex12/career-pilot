import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { InterviewTimeEstimate, WalletBadge, WalletProvider } from "../src/Wallet";
import { ipc } from "./ipc";

const route = /^\/usage\/wallet$/;
const paid = (available: number, rate: number | null = 20) =>
  ({ mode: "paid", available_rubies: available, rubies_per_hour: rate, estimated_minutes: rate ? available * 60 / rate : null });
const page = (accountScope = "payer", refreshKey = "start") =>
  <WalletProvider accountScope={accountScope} refreshKey={refreshKey}>
    <WalletBadge current={false} onOpen={() => {}} /><InterviewTimeEstimate />
  </WalletProvider>;
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
afterEach(() => vi.useRealTimers());

it("refreshes shared funds on focus and session entry, retaining Rubies when the rate is unavailable", async () => {
  vi.useFakeTimers();
  let balance = paid(30);
  ipc.api("GET", route, () => balance);
  const view = render(page());
  await tick();
  expect(screen.getByRole("button", { name: "Wallet, 30 Rubies" })).toBeVisible();
  expect(screen.getByText("About 90 min available · 20 Rubies/hour")).toBeVisible();
  balance = paid(0.25);
  fireEvent(window, new Event("focus"));
  await tick();
  expect(screen.getByRole("button", { name: "Wallet, 0.25 Rubies" })).toBeVisible();
  expect(screen.getByText("Less than 1 min available · 20 Rubies/hour")).toBeVisible();
  balance = paid(1, null);
  view.rerender(page("payer", "workspace"));
  await tick();
  expect(screen.getByRole("button", { name: "Wallet, 1 Ruby" })).toBeVisible();
  expect(screen.getByText("Time estimate unavailable")).toBeVisible();
  balance = paid(0);
  view.rerender(page());
  await tick();
  expect(screen.getByText("0 min available · 20 Rubies/hour")).toBeVisible();
  expect(ipc.calls.filter(call => call.cmd === "api_call").every(call =>
    call.args.accountScope === "payer" && call.args.refresh === true)).toBe(true);
});

it("omits the interview estimate on an installation without session billing", async () => {
  vi.useFakeTimers();
  ipc.api("GET", route, () => ({ mode: "legacy", available_rubies: null, rubies_per_hour: null, estimated_minutes: null }));
  const view = render(page());
  await tick();
  expect(view.container.querySelector(".interview-time-estimate")).toBeNull();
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
  expect(screen.getByRole("button", { name: "Wallet, 2 Rubies" })).toBeVisible();
  ipc.api("GET", route, () => { throw new Error("HTTP 503"); });
  fireEvent(window, new Event("focus"));
  await tick();
  expect(screen.getByRole("button", { name: "Wallet unavailable" })).toBeVisible();
  expect(screen.getByText("Time estimate unavailable")).toBeVisible();
  expect(screen.queryByText(/About .* min available/)).toBeNull();
});
