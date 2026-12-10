import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PaneDivider } from "../src/PaneDivider";

type Layout = { width?: number; height?: number; defaultPercent?: number; sharedHeight?: number };

function split(pane: "notes" | "transcript" | "messages" | "composer", { width = 640, height = 420, defaultPercent = 30, sharedHeight = height }: Layout = {}) {
  let resize = () => {};
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { frame = undefined; });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const variable = `--ov-${pane}-size`;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const container = this.dataset.part === "container";
    const ratio = parseFloat(this.parentElement?.style.getPropertyValue(variable) || String(defaultPercent)) / 100;
    const paneHeight = this.dataset.part === "remainder" ? Math.max(0, sharedHeight - height * ratio) : height * ratio;
    return { width: container ? width : width * ratio, height: container ? height : paneHeight } as DOMRect;
  });
  const after = pane === "messages" || pane === "composer";
  const remainder = <section className="ov-conversation-workarea" data-part="remainder" />;
  const view = render(<div data-part="container" style={{ display: "flex", flexDirection: pane === "transcript" ? "row" : "column" }}>
    {after ? remainder : <section />}<PaneDivider pane={pane} label="Resize pane" />{after ? <section /> : remainder}
  </div>);
  const handle = screen.getByRole("separator", { name: "Resize pane" });
  const parent = handle.parentElement!;
  function setDirection(direction: "column" | "row") {
    parent.style.flexDirection = direction;
    act(() => { resize(); frame?.(0); });
  }
  function pointer(type: string, pointerId: number, x: number, y = 0, button = 0) {
    const event = new MouseEvent(type, { clientX: x, clientY: y, button, bubbles: true, cancelable: true });
    Object.defineProperty(event, "pointerId", { value: pointerId });
    fireEvent(handle, event);
  }
  return { handle, parent, setDirection, pointer, unmount: view.unmount, size: () => parseFloat(parent.style.getPropertyValue(variable)) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("bounds keyboard adjustments and restores each orientation independently", () => {
  const { handle, setDirection, size } = split("transcript", { width: 610 });
  expect(handle).toHaveAttribute("aria-orientation", "vertical");
  expect(handle).toHaveAttribute("aria-valuenow", "30");
  fireEvent.keyDown(handle, { key: "Home" });
  expect(handle.getAttribute("aria-valuenow")).toBe(handle.getAttribute("aria-valuemin"));
  expect(size()).toBe(12);
  fireEvent.keyDown(handle, { key: "ArrowRight" });
  expect(size()).toBe(17);
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(size()).toBe(17);
  setDirection("column");
  expect(handle).toHaveAttribute("aria-orientation", "horizontal");
  expect(handle).toHaveAttribute("aria-valuenow", "30");
  fireEvent.keyDown(handle, { key: "End" });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(size()).toBe(85);
  setDirection("row");
  expect(size()).toBe(17);
  setDirection("column");
  expect(size()).toBe(85);
});

it("resizes Notes with the active pointer and preserves its bounded size across remounts", () => {
  localStorage.setItem("copilot.overlay.notes.horizontal", "500");
  const { handle, parent, pointer, size, unmount } = split("notes");
  expect(size()).toBe(62);
  pointer("pointerdown", 1, 100, 200, 2);
  pointer("pointermove", 1, 100, 300);
  expect(size()).toBe(62);
  pointer("pointerdown", 2, 100, 200);
  expect(handle).toHaveFocus();
  pointer("pointerdown", 3, 100, 200);
  pointer("pointermove", 3, 100, 10);
  expect(size()).toBe(62);
  pointer("pointermove", 2, 200, 158);
  expect(size()).toBeCloseTo(52);
  pointer("pointerup", 2, 200, 158);
  pointer("pointermove", 2, 100, 30);
  expect(size()).toBeCloseTo(52);
  unmount();
  expect(parent.style.getPropertyValue("--ov-notes-size")).toBe("");
  expect(split("notes").size()).toBeCloseTo(52);
});

it("preserves the old drag on its own axis if the layout stacks before pointer release", () => {
  localStorage.setItem("copilot.overlay.transcript.horizontal", "48");
  const { handle, setDirection, pointer, size } = split("transcript");
  pointer("pointerdown", 4, 100);
  pointer("pointermove", 4, 164);
  expect(size()).toBe(40);
  setDirection("column");
  expect(size()).toBe(48);
  pointer("lostpointercapture", 4, 100, 220);
  expect(handle).toHaveAttribute("aria-valuenow", "48");
  setDirection("row");
  expect(size()).toBe(40);
});

it("reserves visible conversation space after the toolbar and footer in a short Notes window", () => {
  const { handle, size } = split("notes", { height: 300, sharedHeight: 173 });
  fireEvent.keyDown(handle, { key: "End" });
  expect(handle).toHaveAttribute("aria-valuemax", "34");
  expect(size()).toBe(34);
  expect(handle.nextElementSibling?.getBoundingClientRect().height).toBeGreaterThanOrEqual(70);
});

it("keeps an out-of-range default and a canceled drag inside the accessible bounds", () => {
  localStorage.setItem("copilot.overlay.transcript.vertical", "invalid");
  const { handle, pointer, size } = split("transcript", { width: 320, defaultPercent: 5 });
  expect(handle).toHaveAttribute("aria-valuemin", "22");
  expect(size()).toBe(22);
  pointer("pointerdown", 1, 0);
  pointer("pointermove", 1, 1000);
  pointer("pointercancel", 1, 1000);
  expect(size()).toBe(85);
  expect(localStorage.getItem("copilot.overlay.transcript.vertical")).toBe("85");
});

it.each(["messages", "composer"] as const)("grows the %s below its divider when dragged or keyed up", pane => {
  const { handle, pointer, size, unmount } = split(pane, { height: 500 });
  pointer("pointerdown", 1, 20, 200);
  expect(handle).toHaveAttribute("data-pane-resizing");
  pointer("pointermove", 1, 20, 150);
  pointer("pointerup", 1, 20, 150);
  expect(handle).not.toHaveAttribute("data-pane-resizing");
  expect(size()).toBe(40);
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(size()).toBe(45);
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(size()).toBe(40);
  unmount();
  expect(split(pane, { height: 500 }).size()).toBe(40);
});
