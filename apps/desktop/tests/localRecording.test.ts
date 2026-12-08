import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const capture = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../src/nativeScreen", () => ({ captureNativeScreen: capture }));
import { recordingMime, startLocalRecording, stopLocalRecording } from "../src/localRecording";

const session = "test-session";
const saved = { id: "file", session_id: session, mode: "audio", size_bytes: 524290, duration_ms: 100, started_at_ms: 1 };
const track = { stop: vi.fn() };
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
  constructor() { encoder = this; }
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
  resume = vi.fn().mockResolvedValue(undefined);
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
  vi.stubGlobal("MediaRecorder", Encoder);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("window", new EventTarget());
  invoke.mockImplementation(async (cmd: string, args?: unknown) => {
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

it("uses supported encodings for each mode, rejects a missing native webview codec", () => {
  expect(recordingMime("audio")).toBe("audio/webm;codecs=opus");
  expect(recordingMime("screen")).toBe("video/webm;codecs=vp8,opus");
  vi.stubGlobal("MediaRecorder", undefined);
  expect(() => recordingMime("screen")).toThrow(/cannot encode/);
});

it("records call PCM, splits large data events, and persists the final chunk before finish", async () => {
  const finished = vi.fn();
  await startLocalRecording(session, "audio", finished);
  expect(capture).not.toHaveBeenCalled();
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
});

it("cancels an open display picker before creating a recording", async () => {
  let picker!: () => void;
  const shown = new Promise<void>(resolve => { picker = resolve; });
  capture.mockImplementation((signal: AbortSignal, purpose: string) => new Promise((_, reject) => {
    expect(purpose).toBe("recording");
    signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
    picker();
  }));
  const opening = startLocalRecording(session, "screen");
  await shown;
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
  const failed = startLocalRecording(session, "audio");
  await expect(startLocalRecording(session, "audio")).rejects.toThrow(/already/);
  await expect(failed).rejects.toThrow("Call ended");
  expect(invoke).toHaveBeenCalledWith("recording_abort", { id: "file" });
});
