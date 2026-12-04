import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundSuggestion, type CallSuggestion } from "../src/BackgroundSuggestion";
import { ipc } from "./ipc";

const browser: CallSuggestion = { id: "42:Browser", platform: "Browser", kind: "start" };
const incoming: CallSuggestion = { id: "call:7:Hushed", platform: "Hushed", kind: "start", phase: "incoming" };
const ended: CallSuggestion = { id: "end:42:Zoom", platform: "Zoom", kind: "end" };

function responses() {
  return ipc.calls.filter(call => call.cmd === "background_respond").map(call => call.args);
}

function offers(initial: CallSuggestion) {
  let current: CallSuggestion | null = initial;
  ipc.handle("background_suggestion", () => current);
  ipc.handle("background_respond", () => null);
  return async (next: CallSuggestion | null) => {
    current = next;
    await act(async () => { await emit("copilot://call-suggestion", next); });
  };
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const mount = () => act(async () => { render(<BackgroundSuggestion />); });

it.each([
  { offer: browser, title: "AI assistant is ready", action: "Open setup" },
  { offer: incoming, title: "Incoming Hushed call", action: "Open setup" },
  { offer: { ...browser, id: "42:Zoom", platform: "Zoom" }, title: "AI assistant is ready", action: "Open setup" },
  { offer: ended, title: "Call may have ended", action: "Review end session" },
])("offers $action for $title through the local response flow", async ({ offer, title, action }) => {
  offers(offer);
  render(<BackgroundSuggestion />);
  expect(await screen.findByRole("heading", { name: title })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: action }));
  await waitFor(() => expect(responses()).toEqual([{ id: offer.id, accept: true }]));
  expect(ipc.calls.every(call => ["background_suggestion", "background_respond"].includes(call.cmd))).toBe(true);
  expect(ipc.apiCalls()).toHaveLength(0);
});

it.each([browser, incoming, ended])("dismisses $id without starting or stopping assistance", async offer => {
  offers(offer);
  render(<BackgroundSuggestion />);
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  await waitFor(() => expect(responses()).toEqual([{ id: offer.id, accept: false }]));
  expect(ipc.calls.every(call => ["background_suggestion", "background_respond"].includes(call.cmd))).toBe(true);
});

describe("20 seconds of visible start assistance", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("expires once even when a focused or hovered card receives same-call updates", async () => {
    const update = offers(incoming);
    await mount();
    const open = screen.getByRole("button", { name: "Open setup" });
    fireEvent.pointerEnter(open);
    open.focus();
    await advance(5000);
    await update({ ...incoming });
    await advance(8000);
    await update({ ...incoming, phase: "active" });
    expect(screen.getByRole("heading", { name: "Hushed call detected" })).toBeVisible();
    await advance(6999);
    expect(screen.getByRole("button", { name: "Open setup" })).toBeVisible();
    expect(responses()).toEqual([]);
    await advance(1);
    expect(responses()).toEqual([{ id: incoming.id, accept: false }]);
    expect(screen.queryByRole("button", { name: "Open setup" })).toBeNull();
    await advance(21_000);
    expect(responses()).toHaveLength(1);
  });

  it("preserves visible time across native withdrawal and document hiding", async () => {
    const update = offers(browser);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      await mount();
      await advance(2000);
      await update(null);
      await advance(25_000);
      expect(screen.queryByRole("button", { name: "Open setup" })).toBeNull();
      await update(browser);
      await advance(2000);
      await act(async () => { hidden.mockReturnValue(true); document.dispatchEvent(new Event("visibilitychange")); });
      await advance(23_000);
      await act(async () => { hidden.mockReturnValue(false); document.dispatchEvent(new Event("visibilitychange")); });
      await advance(15_999);
      expect(responses()).toEqual([]);
      await advance(1);
      expect(responses()).toEqual([{ id: browser.id, accept: false }]);
    } finally { hidden.mockRestore(); }
  });

  it("gives a replacement offer its own lifetime and leaves end reviews open", async () => {
    const update = offers(browser);
    await mount();
    await advance(19_000);
    await update(incoming);
    await advance(19_999);
    expect(responses()).toEqual([]);
    await advance(1);
    expect(responses()).toEqual([{ id: incoming.id, accept: false }]);
    await update(ended);
    await advance(25_000);
    expect(screen.getByRole("button", { name: "Review end session" })).toBeVisible();
    expect(responses()).toHaveLength(1);
  });

  it("keeps a pending click from being resubmitted or clearing a new offer", async () => {
    const update = offers(browser);
    let finish!: () => void;
    ipc.handle("background_respond", () => new Promise<void>(resolve => { finish = resolve; }));
    await mount();
    await advance(19_999);
    fireEvent.click(screen.getByRole("button", { name: "Open setup" }));
    await advance(500);
    expect(responses()).toEqual([{ id: browser.id, accept: true }]);
    await update(incoming);
    await act(async () => { finish(); });
    expect(screen.getByRole("heading", { name: "Incoming Hushed call" })).toBeVisible();
    expect(responses()).toHaveLength(1);
  });

  it("gives a later call a new lifetime when the native identifier is reused", async () => {
    const update = offers(browser);
    await mount();
    await advance(20_000);
    await update(null);
    await update(browser);
    await advance(19_999);
    expect(responses()).toHaveLength(1);
    await advance(1);
    expect(responses()).toHaveLength(2);
  });

  it("cancels the timeout when the window unmounts", async () => {
    offers(browser);
    let unmount!: () => void;
    await act(async () => { ({ unmount } = render(<BackgroundSuggestion />)); });
    await advance(500);
    unmount();
    await advance(21_000);
    expect(responses()).toEqual([]);
  });
});
