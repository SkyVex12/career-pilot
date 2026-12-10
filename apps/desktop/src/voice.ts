// Guest seats' voice (ARCHITECTURE.md, "Guest seats", phase 2): a guest talks to the host, and
// only the host hears it. WebRTC through LiveKit, in the main window's webview (LiveKit's
// JavaScript SDK): no native WebRTC in the app. The voice lives in the main window alone; both
// windows drive it with `voice:cmd` events and show its `voice:status`.
//
// The host hears guests on the call's selected output. Voice turns on by itself once a guest
// may talk. During transcription the WebView supplies PCM to CoRuby's isolated native
// player. A call with capture disabled can use the WebView's normal speaker routing.
//
// The guest's microphone is open only while they talk (the track stops on mute), with the
// browser's echo cancellation, noise suppression and gain control.
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack, type RemoteAudioTrack } from "livekit-client";
import { emit, listen } from "@tauri-apps/api/event";
import { api, onEvent, onLiveAudioChanged, onSettingsChanged, rest, type VoiceDevice } from "./api";
import { openHelperMixer, type HelperMixer } from "./helperPlayback";

export type VoiceCmd =
  | { cmd: "outputs" }
  | { cmd: "host_on"; sessionId: string; allowed: string[]; expectedOutput?: string }
  | { cmd: "host_off" }
  | { cmd: "host_mute"; on: boolean }
  | { cmd: "host_allowed"; identities: string[] }
  | { cmd: "guest_on"; seatId: string }
  | { cmd: "guest_talk"; on: boolean }
  | { cmd: "guest_off" }
  | { cmd: "status" };

export interface VoiceOutput {
  deviceId: string;
  label: string;
}

export interface VoiceStatus {
  host: "off" | "checking" | "on";
  hostMuted: boolean;
  /** The native endpoint or browser device playing guests. Null when off. */
  device: string | null;
  guest: "off" | "connecting" | "on";
  talking: boolean;
  outputs: VoiceOutput[];
  error: string | null;
  waitingForIsolation?: boolean;
}

export const VOICE_OFF: VoiceStatus = { host: "off", hostMuted: false, device: null, guest: "off", talking: false, outputs: [], error: null };

const CMD = "voice:cmd";
const STATUS = "voice:status";

/** Ask the main window's voice to do something (from either window). */
/** A device's name as Windows gives it. Chromium appends a USB device's vendor:product id,
 * "Speakers (Logi USB Headset) (046d:0a64)", which Windows' own name does not have. */
export function windowsName(label: string): string {
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "").trim();
}

export function voiceCommand(c: VoiceCmd): Promise<void> {
  return emit(CMD, c);
}

/** Follow the voice's status (from either window). */
export function onVoiceStatus(f: (s: VoiceStatus) => void): Promise<() => void> {
  return listen<VoiceStatus>(STATUS, (e) => f(e.payload));
}

/** What the controller needs from the world; the tests fake it. */
export interface VoiceDeps {
  captureOutput(sessionId: string): Promise<string | null>;
  openMixer: typeof openHelperMixer;
  newRoom(): Room;
  newAudio(): HTMLAudioElement;
  devices(): Promise<MediaDeviceInfo[]>;
  callOutput(): Promise<VoiceDevice | null>;
  /** One short microphone grant, so device names are readable (WebView2 hides them before). */
  unlockLabels(): Promise<void>;
  hostToken(sessionId: string): Promise<{ url: string; token: string }>;
  guestToken(seatId: string): Promise<{ url: string; token: string }>;
  onDeviceChange(f: () => void, followDefault?: boolean): () => void;
}

class IsolationUnavailable extends Error {
  constructor(readonly outputId: string | null, reason: string) { super(reason); }
}

export const browserDeps: VoiceDeps = {
  captureOutput: async (sessionId) => {
    const status = await api.liveAudioStatus(sessionId);
    if (status.captures_audio === false) return null;
    if (!status.isolated || !status.output_id) throw new IsolationUnavailable(status.output_id, status.reason || "Assistant audio needs playback isolation. Check Live audio.");
    return status.output_id;
  },
  openMixer: openHelperMixer,
  newRoom: () =>
    new Room({
      adaptiveStream: false,
      dynacast: false,
      webAudioMix: false,
      stopLocalTrackOnUnpublish: true,
      audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      publishDefaults: { stopMicTrackOnMute: true },
    }),
  newAudio: () => new Audio(),
  devices: () => navigator.mediaDevices.enumerateDevices(),
  callOutput: async () => (await api.voiceDevices()).find((device) => device.call) ?? null,
  unlockLabels: async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
  },
  hostToken: (sessionId) => rest.hostVoice(sessionId),
  guestToken: (seatId) => rest.guestVoice(seatId),
  onDeviceChange: (f, followDefault = false) => {
    navigator.mediaDevices.addEventListener("devicechange", f);
    const offSettings = onSettingsChanged(f);
    const offAudio = onLiveAudioChanged(f);
    // Older WebKit does not expose output devices and may not report an output-only change.
    const timer = followDefault ? setInterval(f, 1000) : undefined;
    if (followDefault) window.addEventListener("focus", f);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", f);
      void offSettings.then(off => off());
      void offAudio.then(off => off());
      clearInterval(timer);
      window.removeEventListener("focus", f);
    };
  },
};

type Routable = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

/** An element routed to `deviceId` before anything plays on it; refused if it cannot be. */
export async function routed(el: HTMLAudioElement, deviceId: string): Promise<HTMLAudioElement> {
  const r = el as Routable;
  if (typeof r.setSinkId === "function") await r.setSinkId(deviceId);
  else if (deviceId !== "") throw new Error("This window cannot choose an output device.");
  return el;
}

export class VoiceController {
  status: VoiceStatus = { ...VOICE_OFF };
  private room: Room | null = null;
  private role: "host" | "guest" | null = null;
  private mixer: HelperMixer | null = null;
  private deviceId = "";
  private callOutputId: string | null = null;
  private checkingDevice = false;
  private checkAgain = false;
  private allowed = new Set<string>();
  private elements = new Map<RemoteTrack, { identity: string; element: HTMLAudioElement | null }>();
  private hostSessionId: string | null = null;
  private epoch = 0;
  private talkQueue: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | null = null;

  constructor(
    private deps: VoiceDeps,
    private publish: (s: VoiceStatus) => void,
  ) {}

  private set(patch: Partial<VoiceStatus>) {
    this.status = { ...this.status, ...patch };
    this.publish(this.status);
  }

  sessionChanged(sessionId: string | null) {
    if (!sessionId || ((this.status.host !== "off" || this.status.waitingForIsolation) && this.hostSessionId !== sessionId)) {
      void this.stop(null);
    }
  }

  async handle(c: VoiceCmd): Promise<void> {
    let operationEpoch = this.epoch;
    try {
      switch (c.cmd) {
        case "status":
          return this.publish(this.status);
        case "outputs":
          return await this.outputs();
        case "host_on": {
          const pending = this.hostOn(c.sessionId, c.allowed, c.expectedOutput);
          operationEpoch = this.epoch;
          return await pending;
        }
        case "host_off":
          return await this.stop(null);
        case "host_mute":
          this.set({ hostMuted: c.on });
          if (c.on && this.status.waitingForIsolation) return await this.stop(null);
          return this.applyMutes();
        case "host_allowed":
          this.allowed = new Set(c.identities);
          if (!this.allowed.size && this.status.waitingForIsolation) return await this.stop(null);
          return this.applyMutes();
        case "guest_on": {
          const pending = this.guestOn(c.seatId);
          operationEpoch = this.epoch;
          return await pending;
        }
        case "guest_talk":
          return await this.talk(c.on);
        case "guest_off":
          return await this.stop(null);
      }
    } catch (e) {
      if (operationEpoch !== this.epoch) return;
      const message = e instanceof Error ? e.message : String(e);
      if (c.cmd === "host_on" || c.cmd === "guest_on") await this.stop(message);
      else this.set({ error: message });
    }
  }

  private async outputs(): Promise<void> {
    let list = await this.deps.devices();
    if (!list.some((d) => d.kind === "audiooutput") || list.some((d) => d.kind === "audiooutput" && !d.label)) {
      await this.deps.unlockLabels();
      list = await this.deps.devices();
    }
    // The "default" and "communications" entries follow Windows' choice: never a fixed device.
    const outputs = list
      .filter((d) => d.kind === "audiooutput" && d.deviceId !== "default" && d.deviceId !== "communications" && d.label)
      .map((d) => ({ deviceId: d.deviceId, label: d.label }));
    this.set({ outputs });
  }

  private async hostOn(sessionId: string, allowed: string[], expectedOutput?: string): Promise<void> {
    if (this.room || this.status.host === "checking") return;
    this.stopWatching?.();
    this.stopWatching = null;
    const epoch = ++this.epoch;
    const current = () => epoch === this.epoch;
    const muted = this.hostSessionId === sessionId && this.status.hostMuted;
    this.hostSessionId = sessionId;
    this.allowed = new Set(allowed);
    this.set({ host: "checking", hostMuted: muted, error: null, waitingForIsolation: Boolean(expectedOutput) });
    let nativeOutput: string | null;
    try { nativeOutput = await this.deps.captureOutput(sessionId); }
    catch (error) {
      const output = expectedOutput ?? (error instanceof IsolationUnavailable ? error.outputId : null)
        ?? (await this.deps.callOutput().catch(() => null))?.id;
      if (current() && output) {
        await this.waitForOutput(sessionId, output, error instanceof Error ? error.message : String(error), !expectedOutput);
        return;
      }
      throw error;
    }
    if (!current()) return;
    if (expectedOutput && nativeOutput !== expectedOutput) {
      await this.waitForOutput(sessionId, expectedOutput, "Waiting for the original audio output.", false);
      return;
    }
    const call = nativeOutput ? null : await this.deps.callOutput();
    if (!current()) return;
    const probe = nativeOutput ? null : this.deps.newAudio();
    const canRoute = typeof (probe as Routable | null)?.setSinkId === "function";
    let deviceId = "";
    if (canRoute) {
      await this.outputs();
      if (!current()) return;
      const matches = call ? this.status.outputs.filter((output) => windowsName(output.label).toLowerCase() === windowsName(call.name).toLowerCase()) : [];
      if (matches.length !== 1) throw new Error("Assistant audio could not find the session's output. Check Session audio and try again.");
      deviceId = matches[0].deviceId;
    } else if (!nativeOutput && !call?.system_default) {
      throw new Error("Set the system sound output to the selected playback device, then try assistant audio again.");
    }
    if (probe) await routed(probe, deviceId);
    if (!current()) return;
    const grant = await this.deps.hostToken(sessionId);
    if (!current()) return;
    if (nativeOutput) {
      // The native mixer closes itself on failure. Rejoin only if the route failed.
      const mixerFailed = async (reason: string) => {
        if (!current()) return;
        const output = await this.deps.captureOutput(sessionId).catch(() => null);
        if (!current()) return;
        if (output !== nativeOutput) return this.waitForOutput(sessionId, nativeOutput, "Waiting for your audio output.");
        return this.stop(reason);
      };
      let mixer: HelperMixer;
      try {
        mixer = await this.deps.openMixer(sessionId, nativeOutput, () => {
          void mixerFailed("Assistant playback stopped. Check Live audio and try again.");
        });
      } catch (error) {
        await mixerFailed(error instanceof Error ? error.message : String(error));
        return;
      }
      if (!current()) { mixer.close(); return; }
      this.mixer = mixer;
      deviceId = nativeOutput;
    }
    const room = this.deps.newRoom();
    this.room = room;
    this.role = "host";
    this.deviceId = deviceId;
    this.callOutputId = nativeOutput ?? call!.id;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub: unknown, who: RemoteParticipant) => {
      if (this.room !== room || !current() || track.kind !== Track.Kind.Audio) return;
      void this.play(track, who.identity);
    });
    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
      if (this.room === room && current()) this.drop(track);
    });
    room.on(RoomEvent.Disconnected, () => { if (this.room === room && current()) void this.stop("Voice was disconnected."); });
    this.stopWatching = this.deps.onDeviceChange(() => { if (current()) void this.watchDevice(); }, !nativeOutput && !canRoute);
    await room.connect(grant.url, grant.token, { autoSubscribe: true });
    if (this.room !== room || !current()) { await room.disconnect(); return; }
    const outputReady = await this.hasCallOutput().catch(() => false);
    if (this.room !== room) return;
    if (!outputReady) {
      await this.outputLost("The session's sound output changed. Check Session audio and try assistant audio again.");
      return;
    }
    this.set({ host: "on", device: deviceId, error: null, waitingForIsolation: false });
    this.applyMutes();
  }

  private outputLost(reason: string): Promise<void> {
    return this.mixer && this.hostSessionId && this.callOutputId
      ? this.waitForOutput(this.hostSessionId, this.callOutputId, "Waiting for your audio output.") : this.stop(reason);
  }

  private async waitForOutput(sessionId: string, outputId: string, reason: string, checkNow = true) {
    const stopped = this.stop(reason, true);
    const epoch = this.epoch;
    const retry = async () => {
      await stopped;
      if (this.epoch !== epoch) return;
      const output = await this.deps.captureOutput(sessionId).catch(() => null);
      if (this.epoch === epoch && output === outputId && this.allowed.size && !this.status.hostMuted) {
        await this.handle({ cmd: "host_on", sessionId, allowed: [...this.allowed], expectedOutput: outputId });
      }
    };
    this.stopWatching = this.deps.onDeviceChange(() => void retry(), true);
    if (checkNow) void retry();
    await stopped;
  }

  private async hasCallOutput(): Promise<boolean> {
    const id = this.callOutputId;
    if (this.mixer && this.hostSessionId) return id === await this.deps.captureOutput(this.hostSessionId);
    const usesDefault = this.deviceId === "";
    const current = await this.deps.callOutput();
    return current !== null && current.id === id && (!usesDefault || current.system_default === true);
  }

  /** A binding is tracked before routing starts, so unsubscribe/stop can cancel it. */
  private async play(track: RemoteTrack, who: string): Promise<void> {
    if (this.elements.has(track)) return;
    const room = this.room;
    const binding = { identity: who, element: null as HTMLAudioElement | null };
    this.elements.set(track, binding);
    const current = () => !!room && this.room === room && this.elements.get(track) === binding;
    try {
      if (!(await this.hasCallOutput().catch(() => false))) {
        if (current()) await this.outputLost("The session's audio output changed.");
        return;
      }
      if (!current()) return;
      if (this.mixer) {
        this.muteTrack(track, binding);
        return;
      }
      const el = this.deps.newAudio();
      binding.element = el;
      // LiveKit attach resets element.muted. Its persistent volume must be zero before
      // attaching, then both controls are reapplied after attach and on preference changes.
      el.muted = true; el.volume = 0;
      await routed(el, this.deviceId);
      if (!current()) { el.pause(); el.srcObject = null; return; }
      (track as RemoteAudioTrack).setVolume?.(0);
      track.attach(el);
      this.muteTrack(track, binding);
      await el.play();
      if (!current()) { el.pause(); el.srcObject = null; }
    } catch {
      const stillCurrent = current();
      if (this.elements.get(track) === binding) this.drop(track);
      if (stillCurrent) await this.stop("Assistant audio could not use the session's output. Check Session audio and try again.");
    }
  }

  private muteTrack(track: RemoteTrack, binding: { identity: string; element: HTMLAudioElement | null }) {
    const muted = this.status.hostMuted || !this.allowed.has(binding.identity);
    if (this.mixer) {
      this.mixer.hear(track.mediaStreamTrack, !muted);
      return;
    }
    (track as RemoteAudioTrack).setVolume?.(muted ? 0 : 1);
    if (binding.element) { binding.element.volume = muted ? 0 : 1; binding.element.muted = muted; }
  }

  private applyMutes() {
    for (const [track, binding] of this.elements) this.muteTrack(track, binding);
  }

  private drop(track: RemoteTrack) {
    const binding = this.elements.get(track);
    this.elements.delete(track);
    if (this.mixer) {
      this.mixer.hear(track.mediaStreamTrack, false);
      return;
    }
    if (binding?.element) {
      binding.element.muted = true; binding.element.volume = 0;
      binding.element.pause(); binding.element.srcObject = null;
      track.detach(binding.element);
    } else track.detach();
  }

  private async watchDevice(): Promise<void> {
    if (this.role !== "host" || !this.room) return;
    if (this.checkingDevice) {
      this.checkAgain = true;
      return;
    }
    this.checkingDevice = true;
    const room = this.room;
    try {
      const selected = await this.hasCallOutput();
      const available = selected && (this.mixer !== null || this.deviceId === "" ||
        (await this.deps.devices()).some((d) => d.kind === "audiooutput" && d.deviceId === this.deviceId));
      if (!available && this.room === room) await this.outputLost("The session's audio output changed or disconnected. Try again to hear assistants on the selected output.");
    } catch {
      if (this.room === room) await this.outputLost("Assistant audio could not check the session's output, so it stopped. Try again.");
    } finally {
      this.checkingDevice = false;
      if (this.checkAgain) {
        this.checkAgain = false;
        void this.watchDevice();
      }
    }
  }

  private async guestOn(seatId: string): Promise<void> {
    if (this.room || this.status.guest === "connecting") return;
    const epoch = ++this.epoch;
    this.set({ guest: "connecting", error: null });
    const grant = await this.deps.guestToken(seatId);
    if (epoch !== this.epoch) return;
    const room = this.deps.newRoom();
    this.room = room;
    this.role = "guest";
    room.on(RoomEvent.Disconnected, () => { if (this.room === room && epoch === this.epoch) void this.stop("Voice was disconnected."); });
    await room.connect(grant.url, grant.token, { autoSubscribe: false });
    if (this.room !== room || epoch !== this.epoch) { await room.disconnect(); return; }
    this.set({ guest: "on", talking: false });
  }

  private async talk(on: boolean): Promise<void> {
    const room = this.room;
    const epoch = this.epoch;
    if (this.role !== "guest" || !room) {
      if (on) throw new Error("Voice is not connected.");
      return;
    }
    const update = this.talkQueue.catch(() => undefined).then(async () => {
      if (this.room !== room || epoch !== this.epoch) return;
      await room.localParticipant.setMicrophoneEnabled(on);
      if (this.room === room && epoch === this.epoch) this.set({ talking: on });
      else if (on) await room.localParticipant.setMicrophoneEnabled(false).catch(() => undefined);
    });
    this.talkQueue = update;
    await update;
  }

  private async stop(error: string | null, waitingForIsolation = false): Promise<void> {
    const room = this.room;
    this.epoch += 1;
    this.room = null;
    this.role = null;
    this.callOutputId = null;
    this.stopWatching?.();
    this.stopWatching = null;
    for (const track of [...this.elements.keys()]) this.drop(track);
    this.mixer?.close();
    this.mixer = null;
    this.set({ host: "off", device: null, guest: "off", talking: false, error, waitingForIsolation });
    if (room) await room.disconnect().catch(() => undefined);
  }
}

/** In the main window only: the one voice controller, driven by `voice:cmd` events. */
export function startVoice(deps: VoiceDeps = browserDeps): () => void {
  const controller = new VoiceController(deps, (s) => void emit(STATUS, s));
  let disposed = false;
  // Stop and mute must not wait behind a token request or room connection. The controller
  // guards async setup by generation and serializes only microphone enable/disable calls.
  const off = listen<VoiceCmd>(CMD, (e) => {
    if (!disposed) void controller.handle(e.payload);
  });
  // End also tears down a no-capture host's WebView speaker before a new call starts.
  const offSession = onEvent(({ event }) => {
    if (disposed) return;
    if (event.kind === "stopped") controller.sessionChanged(null);
    if (event.kind === "connection" && event.state.state === "live") controller.sessionChanged(event.state.session_id);
  });
  return () => {
    disposed = true;
    void off.then((f) => f());
    void offSession.then(f => f());
    void controller.handle({ cmd: "host_off" });
  };
}
