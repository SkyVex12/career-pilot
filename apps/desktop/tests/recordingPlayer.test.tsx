import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ipc } from "./ipc";
import { mockConvertFileSrc, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RecordingPlayer } from "../src/RecordingPlayer";
import type { RecordingMode } from "../src/localRecording";

beforeEach(() => {
  vi.useFakeTimers();
  mockConvertFileSrc("windows");
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function player(mode: RecordingMode = "screen") {
  render(<RecordingPlayer clip={{ id: "clip", session_id: "session", mode, duration_ms: 70000, started_at_ms: 0, size_bytes: 10485760 }} onExternalError={vi.fn()} />);
  const el = screen.getByLabelText("Session recording") as HTMLVideoElement;
  const data = { paused: false, seeking: false, readyState: 4, end: 22 };
  for (const key of ["paused", "seeking", "readyState"] as const) {
    Object.defineProperty(el, key, { configurable: true, get: () => data[key] });
  }
  Object.defineProperty(el, "buffered", { configurable: true, get: () => ({
    length: data.end > 0 ? 1 : 0, start: () => 0, end: () => data.end,
  }) });
  el.currentTime = 0.02;
  fireEvent.play(el);
  return { el, data };
}
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it("recovers from a buffered audio clock frozen at 20 ms and supports an explicit sound retry", () => {
  const { el } = player();
  expect(el.muted).toBe(false);
  advance(3100);
  expect(el.muted).toBe(true);
  expect(screen.getByRole("button", { name: "Retry sound" })).toBeVisible();
  el.currentTime = 4.6;
  fireEvent.timeUpdate(el);
  expect(screen.getByLabelText("Playback time")).toHaveTextContent("0:04 / 1:10");
  fireEvent.click(screen.getByRole("button", { name: "Retry sound" }));
  expect(el.muted).toBe(false);
  expect(screen.queryByRole("button", { name: "Retry sound" })).toBeNull();
  for (let n = 0; n < 6; n++) { el.currentTime += 0.9; advance(900); }
  expect(el.muted).toBe(false);
});

it("preserves intentional pauses and seeks, and distinguishes waiting for bytes from an audio stall", () => {
  const { el, data } = player();
  data.paused = true;
  fireEvent.pause(el);
  advance(12000);
  expect(el.muted).toBe(false);
  data.paused = false;
  data.seeking = true;
  fireEvent.seeking(el);
  advance(7000);
  expect(el.muted).toBe(false);
  data.seeking = false;
  data.readyState = 2;
  data.end = 0;
  fireEvent.seeked(el);
  fireEvent.waiting(el);
  advance(1300);
  expect(screen.getByText("Loading recording…")).toBeVisible();
  advance(10500);
  expect(screen.getByRole("button", { name: "Retry playback" })).toBeVisible();
  expect(el.muted).toBe(false);
});

it("keeps an audio-only recording audible and offers recovery when its clock stops", () => {
  const { el } = player("audio");
  advance(12000);
  expect(el.muted).toBe(false);
  expect(screen.getByRole("button", { name: "Open in system player" })).toBeVisible();
});

it("shows the native frame at 100% and keeps the same player while panning or fitting", () => {
  const { el } = player();
  Object.defineProperties(el, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  fireEvent.loadedMetadata(el);
  expect(screen.getByText("1920 × 1080")).toBeVisible();
  fireEvent.click(screen.getByRole("radio", { name: "100%" }));
  expect(el).toHaveAttribute("data-size", "actual");
  fireEvent.keyDown(screen.getByRole("region", { name: /Pan recording/ }), { key: "ArrowRight" });
  expect(el.style.objectPosition).not.toBe("50% 50%");
  fireEvent.click(screen.getByRole("radio", { name: "Fit" }));
  expect(screen.getByLabelText("Session recording")).toBe(el);
  expect(el).toHaveAttribute("data-size", "fit");
});

function fullscreenFixture(initiallyFull = false, entering?: Promise<void>) {
  mockWindows("main");
  let nativeFull = initiallyFull;
  let current: Element | null = null;
  const set = vi.fn(async (value: boolean) => {
    if (value && entering) await entering;
    nativeFull = value;
  });
  ipc.handle("plugin:window|is_fullscreen", () => nativeFull);
  ipc.handle("plugin:window|set_fullscreen", args => set(args.value as boolean));
  const update = (element: Element | null) => {
    current = element;
    document.dispatchEvent(new Event("fullscreenchange"));
  };
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => current });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: async function (this: Element) { update(this); } });
  Object.defineProperty(document, "exitFullscreen", { configurable: true, value: async () => { update(null); } });
  return { set, current: () => current, nativeFull: () => nativeFull, externalExit: () => { nativeFull = false; window.dispatchEvent(new Event("resize")); } };
}

afterEach(() => {
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
  Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
});

it("fills the native window and restores it through Escape or the exit button", async () => {
  const mode = fullscreenFixture();
  player();
  const enter = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Full screen" })); });
  await enter();
  expect(mode.nativeFull()).toBe(true);
  expect(mode.current()?.tagName).toBe("FIGURE");
  await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
  expect(mode.nativeFull()).toBe(false);
  expect(mode.current()).toBeNull();
  await enter();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Exit full screen" })); });
  expect(mode.set.mock.calls).toEqual([[true], [false], [true], [false]]);
});

it("leaves a pre-existing native fullscreen window in place when its player closes", async () => {
  const mode = fullscreenFixture(true);
  const { el } = player();
  await act(async () => { await el.requestFullscreen(); });
  expect(screen.getByRole("button", { name: "Exit full screen" })).toBeVisible();
  await act(async () => { cleanup(); });
  expect(mode.current()).toBeNull();
  expect(mode.nativeFull()).toBe(true);
  expect(mode.set).not.toHaveBeenCalled();
});

it("restores the window if the player closes before native fullscreen entry finishes", async () => {
  let resolve!: () => void;
  const mode = fullscreenFixture(false, new Promise<void>(finish => { resolve = finish; }));
  player();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Full screen" })); });
  expect(mode.set.mock.calls).toEqual([[true]]);
  await act(async () => { cleanup(); resolve(); });
  expect(mode.current()).toBeNull();
  expect(mode.nativeFull()).toBe(false);
  expect(mode.set.mock.calls).toEqual([[true], [false]]);
});

it("leaves document fullscreen when the desktop returns the player to a window", async () => {
  const mode = fullscreenFixture();
  player();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Full screen" })); });
  await act(async () => { mode.externalExit(); });
  expect(mode.current()).toBeNull();
  expect(screen.getByRole("button", { name: "Full screen" })).toBeVisible();
});
