import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit } from "@tauri-apps/api/event";
import { it, expect, vi } from "vitest";
import { SessionDetail } from "../src/SessionDetail";
import { ToastProvider } from "../src/ui";
import { ipc, pending } from "./ipc";

vi.mock("../src/platform", async original => ({
  ...await original<typeof import("../src/platform")>(),
  isWindows: () => true,
}));

const question = "Did CoRuby’s AI answers help during your session?";
const event = "copilot://session-feedback-changed";
const receipt = "pending_session_feedback";
const choose = "choose_session_feedback";
const dismiss = "dismiss_session_feedback";

function review(justEnded = true, sessionId = "one") {
  return <ToastProvider><SessionDetail sessionId={sessionId} justEnded={justEnded} onNewCall={() => {}} /></ToastProvider>;
}

it("reads a shared receipt only in the just-ended review and follows offers and votes from Windows", async () => {
  ipc.api("GET", /^\/sessions\/one$/, pending);
  let eligible = false;
  ipc.handle(receipt, args => args.sessionId === "one" && eligible);
  const view = render(review(false));
  expect(ipc.calls.filter(call => call.cmd === receipt)).toHaveLength(0);
  view.rerender(review());
  await waitFor(() => expect(ipc.calls.filter(call => call.cmd === receipt)).toHaveLength(1));
  expect(screen.queryByRole("region", { name: question })).toBeNull();
  eligible = true;
  await act(() => emit(event, "other"));
  expect(ipc.calls.filter(call => call.cmd === receipt)).toHaveLength(1);
  await act(() => emit(event, "one"));
  const panel = await screen.findByRole("region", { name: question });
  for (const name of ["Yes", "Partially", "No"]) expect(within(panel).getByRole("button", { name })).toBeVisible();
  eligible = false;
  await act(() => emit(event, "one"));
  expect(screen.queryByRole("region", { name: question })).toBeNull();
  expect(ipc.calls.some(call => call.cmd === choose || call.cmd === dismiss)).toBe(false);
});

it.each([["Yes", "yes"], ["Partially", "partially"], ["No", "no"], ["Dismiss session feedback", null]])(
  "handles %s once, hides the prompt, and returns keyboard focus to New session", async (label, rating) => {
    ipc.api("GET", /^\/sessions\/one$/, pending);
    ipc.handle(receipt, () => true);
    const command = rating ? choose : dismiss;
    let commit!: () => void;
    ipc.handle(command, () => new Promise(resolve => { commit = () => resolve(true); }));
    render(review());
    const button = await screen.findByRole("button", { name: label! });
    button.focus();
    await userEvent.keyboard("{Enter}{Enter}");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(ipc.calls.filter(call => call.cmd === command).map(call => call.args))
      .toEqual([rating ? { sessionId: "one", rating } : { sessionId: "one" }]);
    await act(async () => commit());
    expect(screen.queryByRole("region", { name: question })).toBeNull();
    expect(screen.getByRole("button", { name: "New session" })).toHaveFocus();
  },
);

it("allows retry after an IPC failure and discards a late eligibility result for the previous session", async () => {
  ipc.api("GET", /^\/sessions\/(one|two)$/, pending);
  let late!: (pending: boolean) => void;
  let reads = 0;
  ipc.handle(receipt, ({ sessionId }) => sessionId === "one" && (++reads === 1 || new Promise<boolean>(resolve => { late = resolve; })));
  ipc.handle(choose, () => { throw new Error("Storage unavailable"); });
  const view = render(review());
  await userEvent.click(await screen.findByRole("button", { name: "Yes" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Try again.");
  await act(() => emit(event, "one"));
  ipc.handle(choose, () => false);
  await userEvent.click(screen.getByRole("button", { name: "Yes" }));
  expect(screen.queryByRole("region", { name: question })).toBeNull();
  view.rerender(review(true, "two"));
  await act(async () => late(true));
  expect(screen.queryByRole("region", { name: question })).toBeNull();
});
