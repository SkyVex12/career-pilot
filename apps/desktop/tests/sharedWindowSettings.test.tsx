import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit } from "@tauri-apps/api/event";
import { expect, it, vi } from "vitest";
import { TransparencyControl, ReadingSettings } from "../src/WindowSettingControls";
import { useViewPrefs, useAnswerStyle, useResponseLength, useTextScaleKeys } from "../src/viewPreferences";
import { useCompactWindowOpacity } from "../src/App";
import { TEXT_SCALE_KEY } from "../src/transcript";
import { ipc } from "./ipc";

it("moves left to ninety percent transparent and right to solid without numeric labels", () => {
  const change = vi.fn();
  const view = render(<TransparencyControl opacity={1} onChange={change} />);
  const slider = screen.getByRole("slider", { name: "Floating window transparency" });
  expect(slider).toHaveValue("100");
  fireEvent.change(slider, { target: { value: "10" } });
  expect(change).toHaveBeenLastCalledWith(0.1);
  view.rerender(<TransparencyControl opacity={0.1} onChange={change} />);
  expect(slider).toHaveAttribute("aria-valuetext", "90% transparent");
  expect(view.container.textContent).not.toMatch(/%|\d/);
  fireEvent.change(slider, { target: { value: "100" } });
  expect(change).toHaveBeenLastCalledWith(1);
});

it("the compact control accepts the full floating background range, including events from a hidden overlay", async () => {
  ipc.handle("window_prefs", () => ({ opacity: 1 }));
  renderHook(useCompactWindowOpacity);
  await waitFor(() => expect(document.documentElement.style.getPropertyValue("--compact-opacity")).toBe("1"));
  await act(() => emit("copilot://workspace-window", { opacity: 0.1 }));
  expect(document.documentElement.style.getPropertyValue("--compact-opacity")).toBe("0.1");
});

it("updates every mounted reading control and restores saved values when reopened", async () => {
  function Control({ name }: { name: string }) {
    return <section aria-label={name}><ReadingSettings running={false} busy={false} run={action => { void action(); }} /></section>;
  }
  const view = render(<><Control name="Main" /><Control name="Overlay" /></>);
  const liveView = renderHook(useViewPrefs);
  const main = within(screen.getByRole("region", { name: "Main" }));
  const overlay = within(screen.getByRole("region", { name: "Overlay" }));
  await userEvent.click(main.getByRole("radio", { name: "Paragraphs" }));
  expect(overlay.getByRole("radio", { name: "Paragraphs" })).toBeChecked();
  await userEvent.click(main.getByRole("radio", { name: "Detailed" }));
  expect(overlay.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await userEvent.click(overlay.getByRole("button", { name: "Larger text (Ctrl+plus)" }));
  expect(liveView.result.current.textScale).toBe(1.1);
  expect(localStorage.getItem(TEXT_SCALE_KEY)).toBe("1.1");
  view.unmount();
  render(<Control name="Reopened" />);
  expect(screen.getByRole("radio", { name: "Paragraphs" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Reset" }));
  expect(liveView.result.current.textScale).toBe(1);
});

it("receives changes from another webview through storage events", () => {
  const view = renderHook(() => ({ view: useViewPrefs(), answer: useAnswerStyle(false)[0], length: useResponseLength(false)[0] }));
  act(() => {
    localStorage.setItem(TEXT_SCALE_KEY, "1.4");
    localStorage.setItem("copilot.answerStyle", "paragraph");
    localStorage.setItem("copilot.responseLength", "concise");
    window.dispatchEvent(new StorageEvent("storage", { key: "copilot.answerStyle", newValue: "paragraph" }));
  });
  expect(view.result.current.view.textScale).toBe(1.4);
  expect(view.result.current.answer).toBe("paragraph");
  expect(view.result.current.length).toBe("concise");
});

it("only shares a live answer-format change after the session accepts it", async () => {
  const host = renderHook(() => useAnswerStyle(true));
  const other = renderHook(() => useAnswerStyle(false));
  ipc.handle("set_answer_style", () => { throw "Disconnected"; });
  await act(async () => { await expect(host.result.current[1]("paragraph")).rejects.toBe("Disconnected"); });
  expect(other.result.current[0]).toBe("bullets");
  ipc.handle("set_answer_style", () => null);
  await act(async () => { await host.result.current[1]("paragraph"); });
  expect(other.result.current[0]).toBe("paragraph");
  expect(ipc.calls.filter(call => call.cmd === "set_answer_style")).toHaveLength(2);
});

it("shares keyboard text-size changes from either window root", () => {
  const main = renderHook(() => { const view = useViewPrefs(); useTextScaleKeys(view.stepText); return view; });
  const overlay = renderHook(useViewPrefs);
  fireEvent.keyDown(window, { key: "+", ctrlKey: true });
  expect(main.result.current.textScale).toBe(1.1);
  expect(overlay.result.current.textScale).toBe(1.1);
  fireEvent.keyDown(window, { key: "0", ctrlKey: true });
  expect(overlay.result.current.textScale).toBe(1);
  main.unmount();
  fireEvent.keyDown(window, { key: "+", ctrlKey: true });
  expect(overlay.result.current.textScale).toBe(1);
});


it("sends the latest format and length together without regenerating a current answer", async () => {
  const host = renderHook(() => ({ style: useAnswerStyle(true), length: useResponseLength(true) }));
  await act(async () => { await Promise.all([host.result.current.style[1]("paragraph"), host.result.current.length[1]("detailed")]); });
  expect(ipc.calls.filter(call => call.cmd === "set_answer_style").map(call => call.args)).toEqual([
    { style: "paragraph", responseLength: "default" },
    { style: "paragraph", responseLength: "detailed" },
  ]);
  expect(host.result.current.length[0]).toBe("detailed");
  expect(ipc.calls.some(call => call.cmd === "expand_answer" || call.cmd === "answer_now")).toBe(false);
});

it("keeps the saved response length if the live preference request fails", async () => {
  const host = renderHook(() => useResponseLength(true));
  ipc.handle("set_answer_style", () => { throw "Disconnected"; });
  await act(async () => { await expect(host.result.current[1]("concise")).rejects.toBe("Disconnected"); });
  expect(host.result.current[0]).toBe("default");
  ipc.handle("set_answer_style", () => null);
  await act(async () => { await host.result.current[1]("concise"); });
  expect(host.result.current[0]).toBe("concise");
});

it("keeps answer generation preferences out of guest reading controls", () => {
  render(<ReadingSettings running guest busy={false} run={() => undefined} />);
  expect(screen.queryByRole("radiogroup", { name: "Response length" })).not.toBeInTheDocument();
  expect(screen.queryByRole("radiogroup", { name: "Answer format" })).not.toBeInTheDocument();
});

it.each([
  ["bullets", "Bullets", "default", "Default"],
  ["bullets", "Bullets", "concise", "Concise"],
  ["bullets", "Bullets", "detailed", "Detailed"],
  ["paragraph", "Paragraphs", "default", "Default"],
  ["paragraph", "Paragraphs", "concise", "Concise"],
  ["paragraph", "Paragraphs", "detailed", "Detailed"],
] as const)("keeps format %s (%s) independent of length %s (%s)", async (style, styleLabel, length, lengthLabel) => {
  // Begin with the opposite choices so each click must send a real live update.
  localStorage.setItem("copilot.answerStyle", style === "bullets" ? "paragraph" : "bullets");
  localStorage.setItem("copilot.responseLength", length === "default" ? "detailed" : "default");
  render(<ReadingSettings running busy={false} run={action => { void action(); }} />);
  await userEvent.click(screen.getByRole("radio", { name: styleLabel }));
  await userEvent.click(screen.getByRole("radio", { name: lengthLabel }));
  expect(screen.getByRole("radio", { name: styleLabel })).toBeChecked();
  expect(screen.getByRole("radio", { name: lengthLabel })).toBeChecked();
  const updates = ipc.calls.filter(call => call.cmd === "set_answer_style");
  expect(updates[updates.length - 1]?.args).toEqual({ style, responseLength: length });
  expect(localStorage.getItem("copilot.answerStyle")).toBe(style);
  expect(localStorage.getItem("copilot.responseLength")).toBe(length);
  expect(ipc.calls.some(call => call.cmd === "expand_answer" || call.cmd === "answer_now")).toBe(false);
});
