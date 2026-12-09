import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { captureNativeScreen, NativeSourceTiles, nativeShares, NATIVE_SCREEN_SIZE } from "../src/nativeScreen";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("livekit-client", () => ({
  Track: { Source: { ScreenShare: "screen_share" } },
  LocalVideoTrack: class {
    source = "unknown";
    constructor(public mediaStreamTrack: MediaStreamTrack) {}
    stop() { this.mediaStreamTrack.stop(); }
  },
}));
const source = { id: 7, kind: "monitor", title: "Main display" } as const;
const frame = { sequence: 1, width: 1920, height: 1080 };
function packet(sequence: number, width: number, height: number) {
  const buffer = new ArrayBuffer(18);
  const header = new DataView(buffer);
  header.setUint32(0, sequence, true);
  header.setUint32(8, width, true);
  header.setUint32(12, height, true);
  return buffer;
}
function sharePacket({ sequence, width, height } = frame) {
  const buffer = new ArrayBuffer(28);
  const header = new DataView(buffer);
  header.setBigUint64(0, BigInt(sequence), true);
  header.setUint32(8, width, true);
  header.setUint32(12, height, true);
  header.setUint32(16, 2_500, true);
  header.setUint32(20, 3_000, true);
  new Uint8Array(buffer, 24).set([0xff, 0xd8, 0xff, 0xd9]);
  return buffer;
}
const noFrame = new ArrayBuffer(0);
let track: MediaStreamTrack;
beforeEach(() => {
  vi.clearAllMocks();
  track = Object.assign(new EventTarget(), { stop: vi.fn() }) as unknown as MediaStreamTrack;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", { configurable: true, value: () => ({ getVideoTracks: () => [track] }) });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() })));
  vi.stubGlobal("Image", class { src = ""; decode = async () => undefined; });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "native_screen_sources") return [source];
    if (command === "native_screen_start") return 42;
    if (command === "native_recording_frame") return (args as { after: number }).after === 0 ? packet(1, 2560, 1440) : new ArrayBuffer(0);
    if (command === "native_screen_frame") return (args as { after: number }).after === 0 ? sharePacket() : noFrame;
    return undefined;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function confirmDisplay() {
  fireEvent.click(await screen.findByRole("radio", { name: "Main display" }));
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
}

it("offers only explicitly selected displays for a remote-control share, including with an older native source list", async () => {
  const windowSource = { id: 18, kind: "window", title: "Private notes" };
  vi.mocked(invoke).mockImplementation(async command => command === "native_screen_sources" ? [windowSource, source] : undefined);
  const share = captureNativeScreen(undefined, "control");
  const cancellation = expect(share).rejects.toMatchObject({ name: "AbortError" });
  expect(await screen.findByRole("dialog", { name: "Choose a display to share" })).toBeVisible();
  expect(await screen.findByRole("radio", { name: source.title })).toBeVisible();
  expect(screen.queryByRole("tab", { name: "Windows" })).toBeNull();
  expect(screen.queryByText(windowSource.title)).toBeNull();
  expect(invoke).toHaveBeenCalledWith("native_screen_sources", { displaysOnly: true });
  expect(invoke).not.toHaveBeenCalledWith("native_screen_thumbnail", { kind: "window", id: 18 });
  expect(screen.getByRole("button", { name: "Share" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await cancellation;
  expect(invoke).not.toHaveBeenCalledWith("native_screen_start", expect.anything());
});

it("rejects a window passed directly as a controllable source", async () => {
  await expect(captureNativeScreen(undefined, "control", { id: 18, kind: "window", title: "Notes" })).rejects.toThrow("entire display");
  expect(invoke).not.toHaveBeenCalledWith("native_screen_start", expect.anything());
});

it("previews application windows first and shares only the explicitly confirmed source", async () => {
  const app = { id: 9, kind: "window", title: "Project notes" } as const;
  const noPreview = { id: 10, kind: "window", title: "Private workspace" } as const;
  const bytes = new Uint8Array([255, 216, 255, 217]).buffer;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "native_screen_sources") return [source, app, noPreview];
    if (command === "native_screen_thumbnail") return args && "id" in args && args.id === app.id ? bytes : new ArrayBuffer(0);
    if (command === "native_screen_start") return 42;
    if (command === "native_screen_frame") return (args as { after: number }).after === 0 ? sharePacket() : noFrame;
    return undefined;
  });
  const createUrl = vi.fn(() => "blob:project-notes");
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = createUrl;
    static revokeObjectURL = revoke;
  });
  const capture = captureNativeScreen();
  const radio = await screen.findByRole("radio", { name: app.title });
  expect(screen.getByRole("tab", { name: "Windows" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Share" })).toBeDisabled();
  await waitFor(() => expect(radio.closest("label")?.querySelector("img")).toHaveAttribute("src", "blob:project-notes"));
  expect(createUrl).toHaveBeenCalledTimes(1);
  expect(invoke).not.toHaveBeenCalledWith("native_screen_thumbnail", { id: source.id, kind: source.kind });
  await userEvent.click(screen.getByRole("tab", { name: "Displays" }));
  fireEvent.click(await screen.findByRole("radio", { name: source.title }));
  screen.getByRole("tab", { name: "Displays" }).focus();
  await userEvent.keyboard("{ArrowLeft}");
  expect(screen.getByRole("button", { name: "Share" })).toBeDisabled();
  const unavailable = await screen.findByRole("radio", { name: noPreview.title });
  unavailable.focus();
  await userEvent.keyboard(" ");
  expect(invoke).not.toHaveBeenCalledWith("native_screen_start", expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const [local] = await capture;
  expect(invoke).toHaveBeenCalledWith("native_screen_start", { id: 10, kind: "window" });
  expect(revoke).toHaveBeenCalledWith("blob:project-notes");
  local.stop();
});

it("ignores a late source list when the picker is cancelled", async () => {
  let list!: (value: typeof source[]) => void;
  vi.mocked(invoke).mockImplementation(async command => command === "native_screen_sources" ? new Promise(resolve => { list = resolve; }) : undefined);
  const capture = captureNativeScreen();
  const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await rejected;
  list([source]); await Promise.resolve();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("native_screen_thumbnail", expect.anything());
});

it("bounds thumbnail requests and discards results after the inline picker closes", async () => {
  const windows = Array.from({ length: 5 }, (_, id) => ({ id, kind: "window" as const, title: "Window " + id }));
  const complete: Array<(value: ArrayBuffer) => void> = [];
  vi.mocked(invoke).mockImplementation(async command => command === "native_screen_thumbnail"
    ? new Promise(resolve => { complete.push(resolve); }) : undefined);
  const create = vi.fn(() => "blob:late");
  vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = vi.fn(); });
  const select = vi.fn();
  const inline = render(<NativeSourceTiles sources={windows} selected={null} onSelect={select} />);
  await waitFor(() => expect(complete).toHaveLength(2));
  inline.rerender(<NativeSourceTiles sources={windows.slice()} selected={windows[0]} onSelect={select} />);
  expect(complete).toHaveLength(2);
  inline.unmount();
  complete.forEach(done => done(new Uint8Array([1, 2]).buffer));
  await Promise.resolve();
  expect(create).not.toHaveBeenCalled();
  expect(complete).toHaveLength(2);
});

it("shows inline recording tiles and starts the selected source directly", async () => {
  const onSelect = vi.fn();
  const inline = render(<NativeSourceTiles sources={[source]} selected={null} onSelect={onSelect} label="Window choices" />);
  fireEvent.click(screen.getByRole("radio", { name: source.title }));
  expect(onSelect).toHaveBeenCalledWith(source);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  inline.unmount();
  const [local] = await captureNativeScreen(undefined, "recording", source);
  expect(invoke).not.toHaveBeenCalledWith("native_screen_sources");
  expect(invoke).toHaveBeenCalledWith("native_screen_start", { id: source.id, kind: source.kind, purpose: "recording" });
  expect(nativeShares.get(track)?.dimensions).toEqual({ width: 2560, height: 1440 });
  expect(nativeShares.get(track)?.setQuality).toBeUndefined();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  local.stop();
  await expect(captureNativeScreen(undefined, "recording")).rejects.toThrow("Choose a display or window");
});

describe("native screen stream ownership", () => {
  it("never starts capture when the picker is cancelled", async () => {
    const capture = captureNativeScreen();
    const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await rejected;
    expect(invoke).not.toHaveBeenCalledWith("native_screen_start", expect.anything());
  });
  it("stops the native stream if the first frame fails", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "native_screen_sources") return [source];
      if (command === "native_screen_start") return 42;
      if (command === "native_screen_frame") throw new Error("Screen Recording permission revoked");
      return undefined;
    });
    const capture = captureNativeScreen();
    const rejected = expect(capture).rejects.toThrow("permission revoked");
    await confirmDisplay();
    await rejected;
    expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 });
  });
  it("keeps the chosen display identity and releases native and video capture once", async () => {
    const capture = captureNativeScreen();
    await confirmDisplay();
    const [local] = await capture;
    expect(nativeShares.get(local.mediaStreamTrack)).toMatchObject(source);
    await nativeShares.get(local.mediaStreamTrack)?.setQuality?.(2160);
    expect(invoke).toHaveBeenCalledWith("native_screen_quality", { token: 42, height: 2160 });
    local.stop();
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 }));
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "native_screen_stop")).toHaveLength(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});

it("closes an aborted source picker without starting capture", async () => {
  const controller = new AbortController();
  const capture = captureNativeScreen(controller.signal);
  const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
  await screen.findByRole("dialog", { name: "Choose what to share" });
  controller.abort();
  await rejected;
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("native_screen_start", expect.anything());
});

it("releases a token returned after cancellation during native startup", async () => {
  let finishStart!: (token: number) => void;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "native_screen_sources") return [source];
    if (command === "native_screen_start") return new Promise<number>(resolve => { finishStart = resolve; });
    return undefined;
  });
  const controller = new AbortController();
  const capture = captureNativeScreen(controller.signal);
  const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
  await confirmDisplay();
  await waitFor(() => expect(finishStart).toBeDefined());
  controller.abort();
  finishStart(42);
  await rejected;
  expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 });
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "native_screen_frame")).toHaveLength(0);
});

it("stops native capture immediately when the first frame is cancelled", async () => {
  let finishFrame!: () => void;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "native_screen_sources") return [source];
    if (command === "native_screen_start") return 42;
    if (command === "native_screen_frame") return new Promise<null>(resolve => { finishFrame = () => resolve(null); });
    return undefined;
  });
  const controller = new AbortController();
  const capture = captureNativeScreen(controller.signal);
  const rejected = expect(capture).rejects.toMatchObject({ name: "AbortError" });
  await confirmDisplay();
  await waitFor(() => expect(finishFrame).toBeDefined());
  controller.abort();
  expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 });
  finishFrame();
  await rejected;
});

it("cancels a running native stream and video track exactly once", async () => {
  const controller = new AbortController();
  const capture = captureNativeScreen(controller.signal);
  await confirmDisplay();
  const [local] = await capture;
  controller.abort();
  local.stop();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "native_screen_stop")).toHaveLength(1);
});

it("stops the video track on a later native frame failure even without an ended listener", async () => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "native_screen_sources") return [source];
    if (command === "native_screen_start") return 42;
    if (command === "native_screen_frame") {
      if ((args as { after: number }).after === 0) return sharePacket();
      throw new Error("Display disconnected");
    }
    return undefined;
  });
  const capture = captureNativeScreen();
  await confirmDisplay();
  const [local] = await capture;
  await waitFor(() => expect(track.stop).toHaveBeenCalledTimes(1));
  expect(nativeShares.get(local.mediaStreamTrack)?.error).toBe("Display disconnected");
  expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 });
});

it("publishes dimensions only after the resized native frame has been decoded and drawn", async () => {
  let latest = { sequence: 1, width: 1920, height: 1080 };
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "native_screen_sources") return [source];
    if (command === "native_screen_start") return 42;
    if (command === "native_screen_frame") return (args as { after: number }).after < latest.sequence ? sharePacket(latest) : noFrame;
    return undefined;
  });
  const capture = captureNativeScreen();
  await confirmDisplay();
  const [local] = await capture;
  const resize = vi.fn();
  track.addEventListener(NATIVE_SCREEN_SIZE, resize);
  try {
    await nativeShares.get(track)?.setQuality?.(2160);
    expect(resize).not.toHaveBeenCalled();
    expect(nativeShares.get(track)?.dimensions).toEqual({ width: 1920, height: 1080 });
    latest = { sequence: 2, width: 3840, height: 2160 };
    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1));
    expect(nativeShares.get(track)?.dimensions).toEqual({ width: 3840, height: 2160 });
    latest = { ...latest, sequence: 3 };
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("native_screen_frame", { token: 42, after: 3 }));
    expect(resize).toHaveBeenCalledTimes(1);
  } finally { local.stop(); }
});

it("retains recording geometry and aspect as a window changes shape, and timestamps a still frame", async () => {
  vi.useFakeTimers();
  const bitmap = { close: vi.fn() };
  vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
  const context = { drawImage: vi.fn(), fillRect: vi.fn() };
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const requestFrame = vi.fn();
  Object.assign(track, { requestFrame });
  const capture = vi.spyOn(HTMLCanvasElement.prototype, "captureStream");
  let sequence = 1;
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "native_screen_start") return 42;
    if (cmd === "native_recording_frame") {
      if ((args as { after: number }).after >= sequence) return new ArrayBuffer(0);
      return sequence === 1 ? packet(sequence, 1440, 2560) : packet(sequence, 1920, 1080);
    }
  });
  try {
    const [local] = await captureNativeScreen(undefined, "recording", source);
    try {
      expect(capture).toHaveBeenCalledWith(24);
      expect(requestFrame).toHaveBeenCalledOnce();
      expect(nativeShares.get(track)?.dimensions).toEqual({ width: 1440, height: 2560 });
      sequence = 2;
      await vi.advanceTimersByTimeAsync(100);
      expect(context.drawImage).toHaveBeenCalledWith(bitmap, 0, 875, 1440, 810);
      expect(context.fillRect).toHaveBeenCalledWith(0, 0, 1440, 2560);
      expect(bitmap.close).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1300);
      expect(requestFrame).toHaveBeenCalledTimes(2);
      expect(nativeShares.get(track)?.dimensions).toEqual({ width: 1440, height: 2560 });
      expect(invoke).not.toHaveBeenCalledWith("native_screen_frame", expect.anything());
    } finally { local.stop(); }
  } finally { vi.useRealTimers(); }
});

it("releases the native recording lease after a malformed binary frame", async () => {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "native_screen_start") return 42;
    if (command === "native_recording_frame") return new ArrayBuffer(5);
  });
  await expect(captureNativeScreen(undefined, "recording", source)).rejects.toThrow("incomplete frame");
  expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 });
});

it("decodes Tauri postMessage byte replies on a WebKit runtime without ImageBitmap", async () => {
  const createURL = vi.fn(() => "blob:recording-frame");
  const revoke = vi.fn();
  vi.stubGlobal("createImageBitmap", undefined);
  vi.stubGlobal("URL", class extends URL { static createObjectURL = createURL; static revokeObjectURL = revoke; });
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "native_screen_start") return 42;
    if (cmd === "native_recording_frame") return (args as {after: number}).after === 0
      ? Array.from(new Uint8Array(packet(1, 800, 450))) : [];
  });
  const [local] = await captureNativeScreen(undefined, "recording", source);
  try {
    expect(nativeShares.get(track)?.dimensions).toEqual({ width: 800, height: 450 });
    expect(revoke).toHaveBeenCalledWith("blob:recording-frame");
  } finally { local.stop(); }
});

it("decodes lossless native text frames through the same recording stream", async () => {
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "native_screen_start") return 42;
    if (cmd === "native_recording_frame") {
      if ((args as { after: number }).after > 0) return new ArrayBuffer(0);
      const bytes = new Uint8Array(24);
      bytes.set(new Uint8Array(packet(1, 1920, 1080)).subarray(0, 16));
      bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 16);
      return bytes.buffer;
    }
  });
  const [local] = await captureNativeScreen(undefined, "recording", source);
  try {
    expect(createImageBitmap).toHaveBeenCalledWith(expect.objectContaining({ type: "image/png" }));
    expect(nativeShares.get(track)?.dimensions).toEqual({ width: 1920, height: 1080 });
  } finally { local.stop(); }
});

it("keeps a return capture view-only, sets native cadence, and exposes bridge timing", async () => {
  const capture = captureNativeScreen(undefined, { viewOnly: true });
  await screen.findByText("Only the host can view this source.");
  await confirmDisplay();
  const [local] = await capture;
  try {
    expect(invoke).toHaveBeenCalledWith("native_screen_start", { id: 7, kind: "monitor", viewOnly: true });
    const native = nativeShares.get(track);
    expect(native?.timing).toMatchObject({ captureMs: 2.5, skippedFrames: 0 });
    await native?.setQuality?.(720, 15);
    expect(invoke).toHaveBeenCalledWith("native_screen_quality", { token: 42, height: 720, fps: 15 });
  } finally { local.stop(); }
});

it("rejects a malformed binary header before creating a canvas video track", async () => {
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "native_screen_sources") return [source];
    if (command === "native_screen_start") return 42;
    if (command === "native_screen_frame") return new ArrayBuffer(12);
    return undefined;
  });
  const capture = captureNativeScreen();
  const rejected = expect(capture).rejects.toThrow("frame length");
  await confirmDisplay();
  await rejected;
  expect(createImageBitmap).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("native_screen_stop", { token: 42 });
});

it("releases the binary object URL after JPEG decoding on a WebView without bitmap support", async () => {
  vi.stubGlobal("createImageBitmap", undefined);
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:native-screen");
    static revokeObjectURL = revoke;
  });
  vi.stubGlobal("Image", class { src = ""; decode = async () => undefined; });
  const capture = captureNativeScreen();
  await confirmDisplay();
  const [local] = await capture;
  try { expect(revoke).toHaveBeenCalledWith("blob:native-screen"); }
  finally { local.stop(); }
});
