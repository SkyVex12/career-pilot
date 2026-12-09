import { invoke } from "@tauri-apps/api/core";
import { recordUiFailure } from "./diagnosticEvents";
import { captureNativeScreen, nativeShares, type NativeScreenSource } from "./nativeScreen";

export type RecordingMode = "audio" | "screen";
export type LocalRecording = {
  id: string;
  session_id: string;
  mode: RecordingMode;
  started_at_ms: number;
  duration_ms: number;
  size_bytes: number;
  interrupted?: boolean;
};
type RecordingResult = { recording?: LocalRecording; error?: string };
type Notify = (result: RecordingResult) => void;
const CHUNK_BYTES = 512 * 1024;
const MAX_QUEUE = 16 * 1024 * 1024;
const SAMPLE_RATE = 16000;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const VP9 = "video/webm;codecs=vp9,opus";
const RECORDING_MIMES = [VP9, "video/webm;codecs=vp8,opus", "video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm"];

function supportedMimes() {
  if (typeof MediaRecorder === "undefined") throw new Error("This desktop runtime cannot encode recordings.");
  const supported = RECORDING_MIMES.filter(mime => MediaRecorder.isTypeSupported(mime));
  if (!supported.length) throw new Error("This desktop runtime has no compatible recording encoder.");
  return supported;
}

export function recordingMime(): string { return supportedMimes()[0]; }

function screenVideoBitrate(pixels: number, mime: string) {
  // Give thin text and scrolling code enough bitrate for changing frames. Static frames use
  // far less than this variable-rate target. Cap UHD separately to bound sustained file growth.
  const [bitsPerPixelPerSecond, ceiling] = mime === VP9 ? [3.5, 20_000_000] : [4.5, 24_000_000];
  return Math.round(Math.min(ceiling, Math.max(850_000, pixels * bitsPerPixelPerSecond)) / 1000) * 1000;
}

async function vp9CanKeepUp(width: number, height: number) {
  const capabilities = navigator.mediaCapabilities;
  if (!capabilities?.encodingInfo) return true;
  // Some WebViews implement MediaRecorder but have no encoding estimates. In that case
  // let the actual recorder decide. Capability discovery must not delay native startup.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = await Promise.race([
      capabilities.encodingInfo({ type: "record", video: {
        contentType: "video/webm;codecs=vp9", width, height, framerate: 24,
        bitrate: screenVideoBitrate(width * height, VP9),
      } }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 300); }),
    ]);
    return !info || (info.supported && info.smooth);
  } catch { return true; }
  finally { clearTimeout(timer); }
}

async function createScreenRecorder(stream: MediaStream, track: MediaStreamTrack, candidates: string[]) {
  // The first decoded native frame is authoritative. WebView canvas track settings
  // can still report its default 300×150 surface when the recorder is constructed.
  const frame = nativeShares.get(track)?.dimensions ?? track.getSettings?.();
  const width = frame?.width || 1920, height = frame?.height || 1080;
  if (candidates.length > 1 && candidates[0] === VP9 && !(await vp9CanKeepUp(width, height))) {
    candidates = [...candidates.slice(1), VP9];
  }
  let failure: unknown;
  for (const mime of candidates) {
    try {
      const recorder = new MediaRecorder(stream, { mimeType: mime,
        videoBitsPerSecond: screenVideoBitrate(width * height, mime),
        audioBitsPerSecond: mime.includes("mp4") ? 64_000 : 48_000,
      });
      return { recorder, mime };
    } catch (error) { failure = error; }
  }
  throw new Error("Could not start a compatible screen recording encoder. " + message(failure));
}

export const listLocalRecordings = (sessionId: string) =>
  invoke<LocalRecording[]>("recording_list", { sessionId });
export const openLocalRecording = (sessionId: string, id: string) =>
  invoke<void>("recording_open", { sessionId, id });
export const revealLocalRecording = (sessionId: string, id: string) =>
  invoke<void>("recording_reveal", { sessionId, id });
export const deleteLocalRecording = (sessionId: string, id: string) =>
  invoke<void>("recording_delete", { sessionId, id });

// One encoder per overlay. Native capture already aligns both call channels with the same
// clock and echo-cancels the microphone. The Web Audio graph feeds only the encoder.
class LocalRecorder {
  private readonly cancel = new AbortController();
  private context?: AudioContext;
  private destination?: MediaStreamAudioDestinationNode;
  private video?: Awaited<ReturnType<typeof captureNativeScreen>>[number];
  private recorder?: MediaRecorder;
  private id?: string;
  private audioStarted = false;
  private startedAt = 0;
  private nextAudio = 0;
  private pumping?: Promise<void>;
  private writes = Promise.resolve();
  private queuedBytes = 0;
  private written = 0;
  private sequence = 0;
  private writeError = "";
  private interruption = "";
  private finishPromise?: Promise<LocalRecording | null>;
  private didStop?: () => void;
  opening?: Promise<void>;

  constructor(private sessionId: string, private source: NativeScreenSource | null, private onStopped?: Notify) {}

  private checkStarting() {
    if (this.cancel.signal.aborted) throw new DOMException("Recording cancelled", "AbortError");
  }
  private args() { return { sessionId: this.sessionId, id: this.id }; }

  private resumeAudio(): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = this.cancel.signal;
      const abort = () => finish(new DOMException("Recording cancelled", "AbortError"));
      const timer = setTimeout(() => finish(new Error("The recording audio clock did not start. Try starting the recording again.")), 3500);
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      this.context!.resume().then(() => finish(), finish);
    });
  }

  private resolveSource(): Promise<NativeScreenSource> {
    if (this.source) return Promise.resolve(this.source);
    return new Promise((resolve, reject) => {
      const signal = this.cancel.signal;
      const abort = () => reject(new DOMException("Recording cancelled", "AbortError"));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      invoke<number>("native_recording_monitor").then(id => {
        if (!Number.isInteger(id) || id < 0) throw new Error("Could not locate the overlay's display.");
        resolve({ id, kind: "monitor", title: "Monitor with overlay" });
      }).catch(reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  async open() {
    const candidates = supportedMimes();
    try {
      // Chromium can clock the encoder without opening or feeding a speaker device.
      // WebKit ignores the optional sink and uses its normal media clock.
      this.context = new AudioContext({ sinkId: { type: "none" } } as AudioContextOptions);
      // Unlock Web Audio and resolve the overlay's current monitor in the same Record gesture.
      const [, source] = await Promise.all([this.resumeAudio(), this.resolveSource()]);
      this.checkStarting();
      this.destination = this.context.createMediaStreamDestination();
      this.destination.channelCount = 1;
      const [audio] = this.destination.stream.getAudioTracks();
      if (!audio) throw new Error("The call has no recording audio track.");
      const [video] = await captureNativeScreen(this.cancel.signal, "recording", source);
      if (!video) throw new Error("The selected screen has no video track.");
      this.video = video;
      this.checkStarting();
      const encoding = await createScreenRecorder(new MediaStream([audio, video.mediaStreamTrack]), video.mediaStreamTrack, candidates);
      this.checkStarting();
      this.recorder = encoding.recorder;
      this.id = await invoke<string>("recording_begin", { sessionId: this.sessionId, mode: "screen", mime: encoding.mime });
      this.checkStarting();
      await invoke("recording_audio_start", this.args());
      this.audioStarted = true;
      this.checkStarting();
      const first = await this.readFirstSamples();
      this.checkStarting();
      this.recorder.ondataavailable = event => this.enqueue(event.data);
      this.recorder.onerror = () => this.interrupt("The local media encoder stopped unexpectedly.");
      this.recorder.onstop = () => {
        this.didStop?.();
        if (!this.finishPromise) this.interrupt("The local encoder ended the recording.");
      };
      this.video?.mediaStreamTrack.addEventListener("ended", this.screenEnded);
      window.addEventListener("pagehide", this.pageHidden, { once: true });
      this.startedAt = performance.now();
      this.recorder.start(500);
      this.schedule(first);
      this.pumping = this.pump();
    } catch (error) {
      this.cancel.abort();
      await this.release();
      if (this.id) await invoke("recording_abort", { id: this.id }).catch(() => undefined);
      throw error;
    }
  }

  private screenEnded = () => this.interrupt("The selected display or window stopped supplying video.");
  private pageHidden = () => { void this.stop().catch(() => undefined); };
  private interrupt(reason: string) {
    this.interruption ||= reason;
    void this.stop().catch(() => undefined);
  }

  private async readSamples(wait = true) {
    return new Int16Array(await invoke<ArrayBuffer>("recording_audio_read", { ...this.args(), wait }));
  }
  private async readFirstSamples() {
    const deadline = performance.now() + 2500;
    while (performance.now() < deadline) {
      this.checkStarting();
      const samples = await this.readSamples();
      if (samples.length) return samples;
      await delay(20);
    }
    throw new Error("The call audio did not start. Check the call audio devices and try again.");
  }
  private schedule(samples: Int16Array) {
    if (!samples.length) return;
    const context = this.context!;
    const buffer = context.createBuffer(1, samples.length, SAMPLE_RATE);
    const out = buffer.getChannelData(0);
    for (let i = 0; i < out.length; i++) out[i] = samples[i] / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.destination!);
    source.onended = () => source.disconnect();
    const at = Math.max(context.currentTime + 0.015, this.nextAudio || context.currentTime + 0.1);
    source.start(at);
    this.nextAudio = at + buffer.duration;
  }
  private async pump() {
    while (!this.cancel.signal.aborted) {
      try {
        const samples = await this.readSamples();
        if (this.cancel.signal.aborted) { this.schedule(samples); return; }
        if (this.context?.state !== "running" || this.nextAudio > this.context.currentTime + 2) {
          throw new Error("The recording audio clock was interrupted.");
        }
        this.schedule(samples);
      } catch (error) {
        if (!this.cancel.signal.aborted) this.interrupt(message(error));
        return;
      }
    }
  }

  private enqueue(blob: Blob) {
    if (!blob.size || this.writeError) return;
    if (this.queuedBytes + blob.size > MAX_QUEUE) {
      this.writeError = "The local disk could not keep up with the recording.";
      this.interrupt(this.writeError);
      return;
    }
    this.queuedBytes += blob.size;
    this.writes = this.writes.then(async () => {
      if (this.writeError) return;
      for (let offset = 0; offset < blob.size; offset += CHUNK_BYTES) {
        const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK_BYTES).arrayBuffer());
        await invoke("recording_append", bytes, { headers: {
          "x-recording-id": this.id!, "x-recording-sequence": String(this.sequence),
        } });
        this.sequence++;
        this.written += bytes.byteLength;
      }
    }).catch(error => {
      this.writeError = message(error);
      this.interrupt(this.writeError);
    }).finally(() => { this.queuedBytes -= blob.size; });
  }

  stop(): Promise<LocalRecording | null> {
    // Install the promise before abort listeners or recorder events can request another stop.
    this.finishPromise ??= Promise.resolve().then(() => this.finish());
    return this.finishPromise;
  }

  private async finish(): Promise<LocalRecording | null> {
    this.cancel.abort();
    try {
      await this.opening;
    } catch {
      return null; // open() already discarded the unused file and released devices.
    }
    const id = this.id;
    if (!id || !this.recorder) return null;
    const durationMs = Math.max(1, Math.round(performance.now() - this.startedAt));
    let result: RecordingResult = {};
    try {
      await this.pumping;
      // Take the final native samples and render them before flushing the codec.
      if (this.audioStarted) {
        try { this.schedule(await this.readSamples(false)); } catch { /* call ended */ }
        await invoke("recording_audio_stop", this.args()).catch(() => undefined);
        this.audioStarted = false;
      }
      const deadline = performance.now() + 3200;
      while (this.context?.state === "running" && this.context.currentTime < this.nextAudio && performance.now() < deadline) {
        await delay(Math.min(80, Math.max(5, (this.nextAudio - this.context.currentTime) * 1000)));
      }
      if (this.recorder.state !== "inactive") {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("The recording encoder did not finish.")), 5000);
          this.didStop = () => { clearTimeout(timer); resolve(); };
          this.recorder!.stop();
        });
      }
      await this.writes;
      if (this.writeError || !this.written) throw new Error(this.writeError || this.interruption || "No recording data was produced.");
      const recording = await invoke<LocalRecording>("recording_finish", { id, durationMs });
      result = { recording, ...(this.interruption ? { error: this.interruption } : {}) };
      return recording;
    } catch (error) {
      await invoke("recording_abort", { id }).catch(() => undefined);
      result = { error: message(error) };
      throw error;
    } finally {
      await this.release();
      this.onStopped?.(result);
    }
  }

  private async release() {
    window.removeEventListener("pagehide", this.pageHidden);
    this.video?.mediaStreamTrack.removeEventListener("ended", this.screenEnded);
    if (this.recorder) {
      this.recorder.onstop = null;
      this.recorder.onerror = null;
      this.recorder.ondataavailable = null;
      if (this.recorder.state !== "inactive") this.recorder.stop();
    }
    this.video?.stop();
    this.destination?.stream.getTracks().forEach(track => track.stop());
    if (this.audioStarted) {
      await invoke("recording_audio_stop", this.args()).catch(() => undefined);
      this.audioStarted = false;
    }
    if (this.context && this.context.state !== "closed") await this.context.close().catch(() => undefined);
  }
}

let current: LocalRecorder | null = null;

export async function startLocalRecording(sessionId: string, source: NativeScreenSource | null, onStopped?: Notify) {
  if (current) throw new Error("A recording is already starting or in progress.");
  const recorder = new LocalRecorder(sessionId, source, result => {
    if (current === recorder) current = null;
    if (result.error) recordUiFailure("recording_error");
    onStopped?.(result);
  });
  current = recorder;
  try {
    recorder.opening = recorder.open();
    await recorder.opening;
  } catch (error) {
    if (current === recorder) current = null;
    if (!(error instanceof DOMException && error.name === "AbortError")) recordUiFailure("recording_error", error);
    throw error;
  }
}

export function stopLocalRecording(): Promise<LocalRecording | null> {
  return current?.stop() ?? Promise.resolve(null);
}
