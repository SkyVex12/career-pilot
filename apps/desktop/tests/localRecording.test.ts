import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const capture = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const shares = vi.hoisted(() => new WeakMap<object, { dimensions: { width: number; height: number } }>());
vi.mock("../src/nativeScreen", () => ({ captureNativeScreen: capture, nativeShares: shares }));
import { listLocalRecordings, openLocalRecording, recordingMime, startLocalRecording, stopLocalRecording } from "../src/localRecording";

const session = "test-session";
const saved = { id: "file", session_id: session, mode: "screen", size_bytes: 524290, duration_ms: 100, started_at_ms: 1 };
const track = { stop: vi.fn() };
const video = { mediaStreamTrack: Object.assign(new EventTarget(), { getSettings: vi.fn() }), stop: vi.fn() };
const chosen = { id: 12, kind: "window" as const, title: "Slides" };
const combined = vi.fn();
const encoderOptions = vi.fn();
const resumed = vi.fn().mockResolvedValue(undefined);
const media = { getTracks: () => [track], getAudioTracks: () => [track] };
const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn() };
const pcm: number[][] = [];
const frames: Uint8Array[] = [];
let encoder: Encoder;

class Encoder {
  static isTypeSupported(type: string) { return type.includes("webm"); }
  state = "inactive";
  ondataavailable?: (e: { data: Blob }) => void;
  onstop?: () => void;
  constructor(_: MediaStream, options: MediaRecorderOptions) { encoder = this; encoderOptions(options); }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array([3])]) });
    this.onstop?.();
  }
}
class Context {
  state = "running";
  get currentTime() { return performance.now() / 1000; }
  resume = resumed;
  close = vi.fn().mockResolvedValue(undefined);
  createMediaStreamDestination() { return { stream: media, channelCount: 1 }; }
  createBuffer(_: number, length: number, rate: number) {
    const samples = new Float32Array(length);
    return { duration: length / rate, getChannelData: () => samples };
  }
  createBufferSource() { return source; }
}

beforeEach(() => {
  vi.clearAllMocks();
  pcm.length = frames.length = 0;
  shares.delete(video.mediaStreamTrack);
  video.mediaStreamTrack.getSettings.mockReturnValue({ width: 1920, height: 1080 });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("MediaRecorder", Encoder);
  vi.stubGlobal("MediaStream", class { constructor(tracks: unknown[]) { combined(tracks); } });
  capture.mockReset().mockResolvedValue([video]);
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("window", new EventTarget());
  invoke.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "native_recording_monitor") return 7;
    if (cmd === "recording_begin") return "file";
    if (cmd === "recording_audio_read") {
      await new Promise(resolve => setTimeout(resolve, 5));
      const samples = [2048, -2048, 0];
      pcm.push(samples);
      return Int16Array.from(samples).buffer;
    }
    if (cmd === "recording_append") frames.push(args as Uint8Array);
    if (cmd === "recording_finish") return saved;
  });
});
afterEach(async () => {
  await stopLocalRecording().catch(() => undefined);
  vi.unstubAllGlobals();
});

it("selects a playable video and audio encoder and rejects video without codec support", () => {
  expect(recordingMime()).toBe("video/webm;codecs=vp9,opus");
  vi.stubGlobal("MediaRecorder", { isTypeSupported: (type: string) => type.startsWith("audio/") });
  expect(() => recordingMime()).toThrow(/no compatible/);
  vi.stubGlobal("MediaRecorder", undefined);
  expect(() => recordingMime()).toThrow(/cannot encode/);
});

it("requires a recording audio track before opening a screen capture or a local file", async () => {
  vi.spyOn(media, "getAudioTracks").mockReturnValueOnce([]);
  await expect(startLocalRecording(session, chosen)).rejects.toThrow(/audio track/);
  expect(capture).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalledWith("recording_begin", expect.anything());
});

it("still lists and opens previously saved audio-only recordings", async () => {
  const historical = { ...saved, mode: "audio" };
  invoke.mockImplementation(async cmd => cmd === "recording_list" ? [historical] : undefined);
  await expect(listLocalRecordings(session)).resolves.toEqual([historical]);
  await openLocalRecording(session, historical.id);
  expect(invoke).toHaveBeenCalledWith("recording_open", { sessionId: session, id: historical.id });
});

it("resolves the overlay's current display in the Record gesture, mixes call PCM, and persists the final video chunk", async () => {
  const finished = vi.fn();
  const opening = startLocalRecording(session, null, finished);
  expect(resumed).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith("native_recording_monitor");
  await opening;
  expect(capture).toHaveBeenCalledWith(expect.any(AbortSignal), "recording", { id: 7, kind: "monitor", title: "Monitor with overlay" });
  expect(combined).toHaveBeenCalledWith([track, video.mediaStreamTrack]);
  expect(invoke).toHaveBeenCalledWith("recording_begin", { sessionId: session, mode: "screen", mime: "video/webm;codecs=vp9,opus" });
  expect(pcm.length).toBe(1);
  expect(source.connect).toHaveBeenCalledOnce();
  encoder.ondataavailable!({ data: new Blob([new Uint8Array(524289).fill(7)]) });
  const first = stopLocalRecording();
  expect(stopLocalRecording()).toBe(first);
  await expect(first).resolves.toEqual(saved);
  const audioCalls = invoke.mock.calls.filter(([c]) => c === "recording_audio_read" || c === "recording_audio_stop");
  expect(audioCalls.map(([c, args]) => c === "recording_audio_stop" ? "stop" : args.wait)).toEqual([true, true, false, "stop"]);
  expect(source.start).toHaveBeenCalledTimes(3);
  expect(frames.map(a => a.byteLength)).toEqual([524288, 1, 1]);
  expect(frames[2][0]).toBe(3);
  const calls = invoke.mock.calls.filter(([c]) => ["recording_append", "recording_finish"].includes(c));
  expect(calls.map(([c]) => c)).toEqual(["recording_append", "recording_append", "recording_append", "recording_finish"]);
  expect(calls.slice(0, 3).map(([, , options]) => options.headers["x-recording-sequence"])).toEqual(["0", "1", "2"]);
  expect(finished).toHaveBeenCalledWith({ recording: saved });
  expect(track.stop).toHaveBeenCalled();
  expect(video.stop).toHaveBeenCalled();
});

it("cancels a pending monitor lookup and ignores its late result", async () => {
  let resolveMonitor!: (id: number) => void;
  invoke.mockImplementation(cmd => cmd === "native_recording_monitor" ? new Promise(resolve => { resolveMonitor = resolve; }) : undefined);
  const opening = startLocalRecording(session, null);
  const rejected = expect(opening).rejects.toMatchObject({ name: "AbortError" });
  await expect(stopLocalRecording()).resolves.toBeNull();
  await rejected;
  resolveMonitor(9);
  await Promise.resolve();
  expect(capture).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalledWith("recording_begin", expect.anything());
});

it("cancels capture of an explicitly chosen window without opening a picker or a file", async () => {
  let picker!: () => void;
  const shown = new Promise<void>(resolve => { picker = resolve; });
  capture.mockImplementation((signal: AbortSignal, purpose: string, selected: unknown) => new Promise((_, reject) => {
    expect(purpose).toBe("recording");
    expect(selected).toEqual(chosen);
    signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
    picker();
  }));
  const opening = startLocalRecording(session, chosen);
  await shown;
  expect(invoke).not.toHaveBeenCalledWith("native_recording_monitor");
  const rejection = expect(opening).rejects.toThrow("cancelled");
  await expect(stopLocalRecording()).resolves.toBeNull();
  await rejection;
  expect(invoke.mock.calls.some(([c]) => c === "recording_begin")).toBe(false);
});

it("refuses a concurrent start and frees a failed native audio subscription", async () => {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "recording_begin") return "file";
    if (cmd === "recording_audio_start") throw new Error("Call ended");
  });
  const failed = startLocalRecording(session, chosen);
  await expect(startLocalRecording(session, chosen)).rejects.toThrow(/already/);
  await expect(failed).rejects.toThrow("Call ended");
  expect(invoke).toHaveBeenCalledWith("recording_abort", { id: "file" });
  expect(video.stop).toHaveBeenCalled();
});

it("fails when a selected window closes instead of recording audio alone or selecting another display", async () => {
  capture.mockRejectedValue(new Error("Window closed"));
  await expect(startLocalRecording(session, chosen)).rejects.toThrow("Window closed");
  expect(invoke).not.toHaveBeenCalledWith("native_recording_monitor");
  expect(invoke).not.toHaveBeenCalledWith("recording_begin", expect.anything());
});

it.each([
  { width: 640, height: 360, bitrate: 850_000 },
  { width: 1920, height: 1080, bitrate: 7_258_000 },
  { width: 1440, height: 2560, bitrate: 12_902_000 },
  { width: 3840, height: 2160, bitrate: 20_000_000 },
])("sets a bounded encoder target for the first $width×$height native frame", async ({ width, height, bitrate }) => {
  video.mediaStreamTrack.getSettings.mockReturnValue({ width: 300, height: 150 });
  shares.set(video.mediaStreamTrack, { dimensions: { width, height } });
  await startLocalRecording(session, chosen);
  expect(encoderOptions).toHaveBeenCalledWith({
    mimeType: "video/webm;codecs=vp9,opus", videoBitsPerSecond: bitrate, audioBitsPerSecond: 48_000,
  });
});

it("uses the faster supported fallback if this WebView cannot encode VP9 smoothly at the requested geometry", async () => {
  const encodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: false });
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  await startLocalRecording(session, chosen);
  expect(encodingInfo).toHaveBeenCalledWith({ type: "record", video: {
    contentType: "video/webm;codecs=vp9", width: 1920, height: 1080, framerate: 24, bitrate: 7_258_000,
  } });
  expect(encoderOptions).toHaveBeenCalledWith({
    mimeType: "video/webm;codecs=vp8,opus", videoBitsPerSecond: 9_331_000, audioBitsPerSecond: 48_000,
  });
  expect(invoke).toHaveBeenCalledWith("recording_begin", { sessionId: session, mode: "screen", mime: "video/webm;codecs=vp8,opus" });
});

it("tries other containers if the installed WebView advertises a codec but rejects it at construction", async () => {
  vi.stubGlobal("MediaRecorder", class extends Encoder {
    static isTypeSupported() { return true; }
    constructor(stream: MediaStream, options: MediaRecorderOptions) {
      if (!options.mimeType?.includes("mp4")) throw new Error("Encoder unavailable");
      super(stream, options);
    }
  });
  await startLocalRecording(session, chosen);
  expect(encoderOptions).toHaveBeenCalledWith({
    mimeType: "video/mp4;codecs=avc1,mp4a.40.2", videoBitsPerSecond: 9_331_000, audioBitsPerSecond: 64_000,
  });
  expect(invoke).toHaveBeenCalledWith("recording_begin", { sessionId: session, mode: "screen", mime: "video/mp4;codecs=avc1,mp4a.40.2" });
});
