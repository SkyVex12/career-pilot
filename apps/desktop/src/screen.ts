// Guest seats' screen (ARCHITECTURE.md, "Guest seats", phases 4 and 5): the host shares their
// screen with the guests the host lets see it (`device.view`), and may let one guest who holds
// `device.control` drive it with their mouse and keys. WebRTC through LiveKit, in a room of its
// own (`screen-<session id>`), apart from voice: the host's token can only share the screen
// (and talk to guests over data), a guest's can watch and send quality or control requests.
//
// The host. The browser lets a page capture the screen only right after a click in it, so the
// share runs in the window where the host clicked (the overlay or the main window), and the
// windows agree through `screen:cmd` / `screen:status` events: one window shares, the others
// show its status and drive it. App windows follow the explicit Stealth preference; with
// Stealth off, the shared display includes them like other visible windows.
//
// Control (phase 5). Only while the host shares a whole screen, only a guest whose seat holds
// `device.control` (the host's windows pass the list on as it changes), and only after the
// host lets that guest control: then the guest's events (data, topic `input`) are handed to
// the app (remote.rs), which places them on the shared monitor. One guest at a time. It ends
// with Stop control, the Stop control hotkey, the guest's grant going away, the share ending,
// or the guest letting go; the app then lets go of every key and button the guest held.
//
// The guest watches in the main window (Watching, on the Call screen), which joins the room
// while their seat has `device.view`. Revoking view access removes the participant;
// changing control eligibility preserves the room and still requires explicit host consent.
import {
  Room,
  RoomEvent,
  Track,
  createLocalScreenTracks,
  type LocalTrack,
  type RemoteParticipant,
  type RemoteTrack,
} from "livekit-client";
import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { rest } from "./api";
import { isMac, isWindows } from "./platform";
import { captureNativeScreen, chooseSharedDisplay, nativeShares, NATIVE_SCREEN_SIZE, type NativeScreenSource } from "./nativeScreen";
import { newScreenRoom, restrictScreenSubscribers, ScreenRoomConnection, type CurrentRoom } from "./screenRoom";
import { SCREEN_QUALITIES, screenPublishOptions, ScreenSenderQuality, type ScreenQuality } from "./screenQuality";
export { ENCODING, SCREEN_CODEC, SCREEN_QUALITIES, type ScreenQuality } from "./screenQuality";

export const HOST = "host";

export interface Person {
  identity: string;
  name: string;
}

export interface ControlRequest extends Person { sessionId: string; requestId: string; expiresAt: number }
export const CONTROL_REQUEST_MS = 60_000;
const isQuality = (value: unknown): value is ScreenQuality => typeof value === "string" && Object.prototype.hasOwnProperty.call(SCREEN_QUALITIES, value);

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Monitor {
  id: string;
  rect: Rect;
  primary: boolean;
  pixels?: [number, number];
  /** Windows/WebRTC source ID, matched by native display device name (not array order). */
  capture_id?: number;
}

/** One event of a controlling guest (remote.rs `Input`); x and y are 0 to 1 across the picture. */
export type InputEvent =
  | { t: "move"; x: number; y: number }
  | { t: "down" | "up"; button: number; x: number; y: number }
  | { t: "wheel"; dx: number; dy: number }
  | { t: "key_down" | "key_up"; code: string };

export interface ScreenStatus {
  host: "off" | "starting" | "on";
  reconnecting?: boolean;
  qualityCeiling?: ScreenQuality | null;
  /** False while the sharing window lacks a viewer list for this exact call. */
  viewAccessReady?: boolean;
  sessionId: string | null;
  /** What the host shares: "monitor" (a whole screen), "window", or null when unknown. */
  surface: string | null;
  /** The guest controlling the screen now. */
  controller: Person | null;
  /** Guests who asked to control. */
  asking: ControlRequest[];
  /** Guests the host stopped (Stop control, the hotkey): the UI takes their Control away. */
  stopped: Person[];
  error: string | null;
}

export const SCREEN_OFF: ScreenStatus = { host: "off", sessionId: null, surface: null, controller: null, asking: [], stopped: [], error: null };

type ScreenCmd =
  | { cmd: "stop"; sessionId?: string }
  | { cmd: "switch_display"; sessionId: string }
  | { cmd: "quality_ceiling"; sessionId: string; ceiling: ScreenQuality | null }
  | { cmd: "status" }
  | { cmd: "controllers"; sessionId: string | null; allowed: Person[]; viewers?: Person[] }
  | { cmd: "control"; person: ControlRequest }
  | { cmd: "decline"; request: ControlRequest }
  | { cmd: "control_off" };

/** Why control ended: the host stopped it (their Control is then taken away), the guest gave
 * it back (they take it again with Take control), or something else did (the grant went, the
 * guest left, the share stopped). */
export type EndedBy = "host" | "guest" | "other";

const CMD = "screen:cmd";
const STATUS = "screen:status";
/** Data topics: the guest's events and asks, the host's word on control, and the controlling
 * guest's ping (the host sends it straight back) to time the input path. */
export const TOPIC = { input: "input", ask: "ask", invited: "invited_control", ready: "screen_control_ready", release: "release", control: "control", ping: "ping", pong: "pong", quality: "screen_quality", qualityStatus: "screen_quality_status" } as const;
/** At most this many of a guest's events a second; the rest are dropped. */
export const MAX_EVENTS_PER_S = 600;


export interface Grant {
  url: string;
  token: string;
}

/** What sharing needs from the world; the tests fake it. */
export interface HostDeps {
  newRoom(): Room;
  /** The screen picker (getDisplayMedia): must run right after the host's click. */
  capture(signal?: AbortSignal, displaysOnly?: boolean, chosen?: NativeScreenSource): Promise<LocalTrack[]>;
  chooseDisplay?(signal?: AbortSignal): Promise<NativeScreenSource>;
  token(sessionId: string): Promise<Grant>;
  checkInvitedControl?(sessionId: string, seatId: string): Promise<{ valid_for_ms: number }>;
  monitors(): Promise<Monitor[]>;
  begin(target: Rect): Promise<void>;
  input(events: InputEvent[]): Promise<void>;
  end(): Promise<void>;
  now(): number;
}

export const hostDeps: HostDeps = {
  newRoom: newScreenRoom,
  chooseDisplay: chooseSharedDisplay,
  capture: (signal, displaysOnly, chosen) => {
    if (isMac() || isWindows()) return captureNativeScreen(signal, displaysOnly ? "control" : "sharing", chosen);
    if (displaysOnly) return Promise.reject(new Error("Remote control requires the Windows or macOS desktop app."));
    return createLocalScreenTracks({
      audio: false,
      // Captured at up to 60 frames, so control can send them all (ENCODING).
      resolution: { width: 1920, height: 1080, frameRate: 60 },
      contentHint: "detail",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "exclude",
      systemAudio: "exclude",
    });
  },
  token: (sessionId) => rest.hostScreen(sessionId),
  checkInvitedControl: (sessionId, seatId) => rest.checkInvitedControl(sessionId, seatId),
  monitors: () => invoke<Monitor[]>("remote_monitors"),
  begin: (target) => invoke<void>("remote_begin", { target }),
  input: (events) => invoke<void>("remote_input", { events }),
  end: () => invoke<void>("remote_end"),
  now: () => Date.now(),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The monitors whose shape matches the shared picture (a whole-screen share is one monitor,
 * maybe scaled down, never cropped). */
export function matchingMonitors(monitors: Monitor[], width: number, height: number): Monitor[] {
  if (!(width > 0 && height > 0)) return monitors;
  const ratio = width / height;
  return monitors.filter((m) => {
    const [w, h] = m.pixels ?? [m.rect.w, m.rect.h];
    return h > 0 && Math.abs(w / h - ratio) < 0.02;
  });
}

/** Bind input to the display chosen by the capture picker. Chromium exposes the Windows
 * EnumDisplayDevices source ID in the track label; native Mac capture keeps its display ID.
 * A known but missing source must never fall back to another display of the same size. */
export function sharedMonitor(monitors: Monitor[], track: MediaStreamTrack): Monitor | null {
  const native = nativeShares.get(track);
  if (native) return native.kind === "monitor" ? monitors.find((m) => m.id === (native.monitor_id ?? String(native.id))) ?? null : null;
  const settings = track.getSettings();
  if (settings.displaySurface !== "monitor") return null;
  if (track.label?.startsWith("screen:")) {
    const source = /^screen:(\d+):0$/.exec(track.label);
    if (!source) return null; // A native-picker session or whole-desktop source is not one monitor.
    const id = Number(source[1]);
    return monitors.find((m) => m.capture_id === id) ?? null;
  }
  // Other capture implementations do not expose a source identity. Only an unambiguous
  // whole-screen shape may be used; identical displays remain view-only.
  const fit = matchingMonitors(monitors, settings.width ?? 0, settings.height ?? 0);
  return fit.length === 1 ? fit[0] : null;
}

const sameMonitor = (a: Monitor, b: Monitor) => a.id === b.id && a.capture_id === b.capture_id &&
  a.rect.x === b.rect.x && a.rect.y === b.rect.y && a.rect.w === b.rect.w && a.rect.h === b.rect.h;

/** The host's share in one window. */
export class HostScreen {
  status: ScreenStatus = SCREEN_OFF;
  room: Room | null = null;
  private tracks: LocalTrack[] = [];
  private allowed: Person[] = [];
  private viewers: Person[] = [];
  private permissionsSessionId: string | null = null;
  private approved: ControlRequest | null = null;
  private invited: ControlRequest | null = null;
  private controlUntil = Infinity;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private renewalTimer: ReturnType<typeof setTimeout> | undefined;
  private requestTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private requestCooldown = new Map<string, number>();
  private quality: ScreenQuality = "1080p";
  private qualityQueue = Promise.resolve();
  private qualityLast = new Map<string, number>();
  private qualityHints = new Map<string, ScreenQuality>();
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  /** The newest move that came while the app was busy: only where the pointer ends up counts. */
  private spare: InputEvent | null = null;
  private window = { start: 0, count: 0 };
  /** The display chosen for this share. Control never selects a different display. */
  private target: Monitor | null = null;
  private controlEpoch = 0;
  private granting = false;
  private stopping = false;
  private shareEpoch = 0;
  private captureAbort: AbortController | null = null;
  private choosingDisplay = false;
  private connection: ScreenRoomConnection | null = null;
  private senderQuality: ScreenSenderQuality | null = null;

  constructor(
    private deps: HostDeps,
    private publish: (s: ScreenStatus) => void,
  ) {}

  private set(patch: Partial<ScreenStatus>) {
    this.status = { ...this.status, ...patch };
    this.publish(this.status);
    if (patch.host === "on") this.notifyReady(this.viewers);
  }

  private notifyReady(people: Person[]): void {
    if (!people.length || this.status.host !== "on") return;
    const display = this.status.surface === "monitor" && this.target !== null;
    void this.room?.localParticipant.publishData(encoder.encode(JSON.stringify({ display })), {
      reliable: true, destinationIdentities: people.map(p => p.identity), topic: TOPIC.ready,
    }).catch(() => undefined);
  }

  get sharing(): boolean {
    return this.room !== null;
  }

  /** Call from the click itself: the picker comes first, while the click still counts. */
  async share(sessionId: string, displaysOnly = false, chosen?: NativeScreenSource): Promise<void> {
    if (this.room || this.status.host !== "off") return;
    if (this.permissionsSessionId && this.permissionsSessionId !== sessionId) {
      this.allowed = []; this.viewers = [];
    }
    const epoch = ++this.shareEpoch;
    const captureAbort = new AbortController();
    this.captureAbort = captureAbort;
    this.stopping = false;
    const current = () => !this.stopping && epoch === this.shareEpoch;
    this.set({ host: "starting", sessionId, error: null });
    let tracks: LocalTrack[] = [];

    try {
      tracks = await this.deps.capture(captureAbort.signal, displaysOnly, chosen);
    } catch (error) {
      if (!current()) return;
      const cancelled = error instanceof DOMException && ["AbortError", "NotAllowedError"].includes(error.name);
      this.set({ host: "off", sessionId: null, surface: null, error: cancelled ? null : String(error instanceof Error ? error.message : error) });
      return;
    }
    if (!current()) { for (const track of tracks) track.stop(); return; }
    try {
      this.tracks = tracks;
      const video = tracks.find(t => t.kind === Track.Kind.Video);
      if (!video) throw new Error("No screen was chosen.");
      const media = video.mediaStreamTrack;
      const surface = nativeShares.get(media)?.kind ?? media.getSettings().displaySurface ?? null;
      if (media.readyState === "ended") throw new Error(nativeShares.get(media)?.error || "Screen capture ended before sharing was ready.");
      media.addEventListener("ended", () => {
        if (current()) void this.stop(nativeShares.get(media)?.error ?? null);
      });
      if (nativeShares.has(media)) media.addEventListener(NATIVE_SCREEN_SIZE, () => {
        if (current()) void this.qualityStatus();
      });
      // Identify control targets alongside ICE; a window never accepts input.
      const monitor = surface === "monitor"
        ? this.deps.monitors().then(all => sharedMonitor(all, media)).catch(() => null) : Promise.resolve(null);
      if (displaysOnly) {
        const target = await monitor;
        if (!current()) return;
        if (!target) throw new Error("The selected display could not be identified. Choose it again to share with remote control.");
        this.target = target;
      }
      this.senderQuality = new ScreenSenderQuality(video);
      const connection = new ScreenRoomConnection({
        newRoom: this.deps.newRoom,
        token: () => this.deps.token(sessionId),
        listen: (room, owned) => {
          this.room = room;
          this.applyViewAccess(room, sessionId);
          this.listenToViewers(room, () => current() && owned());
        },
        connected: async (room, owned) => {
          if (!current() || !owned()) return;
          if (media.readyState === "ended") throw new Error("The selected screen is no longer available.");
          // Send on the connected signal transport before negotiating any track.
          this.applyViewAccess(room, sessionId);
          await room.localParticipant.publishTrack(video, screenPublishOptions);
          if (!current() || !owned()) return;
          this.senderQuality?.start();
          this.set({ host: "on", surface, reconnecting: false, error: null });
          const target = await monitor;
          if (current() && owned() && target && !this.target) {
            this.target = target;
            this.notifyReady(this.viewers);
          }
        },
        interrupted: () => {
          this.room = null;
          this.senderQuality?.suspend();
          this.qualityLast.clear();
          this.qualityHints.clear();
          this.approved = null;
          for (const timer of this.requestTimers.values()) clearTimeout(timer);
          this.requestTimers.clear();
          this.set({ reconnecting: true, asking: [] });
          void this.endControl(null);
        },
        failed: error => this.stop(error instanceof Error ? error.message : String(error)),
      });
      this.connection = connection;
      await connection.open();
    } catch (error) {
      if (current()) await this.stop(error instanceof Error ? error.message : String(error));
    }
  }

  async switchDisplay(sessionId: string): Promise<void> {
    if (this.status.sessionId !== sessionId || this.status.host !== "on" || this.status.surface === "monitor" ||
        this.choosingDisplay || !this.deps.chooseDisplay) return;
    const epoch = this.shareEpoch;
    this.choosingDisplay = true;
    try {
      // Keep the current window visible until the host confirms the replacement display.
      const display = await this.deps.chooseDisplay(this.captureAbort?.signal);
      if (epoch !== this.shareEpoch || display.kind !== "monitor") return;
      await this.stop(null);
      if (this.shareEpoch === epoch + 1 && this.permissionsSessionId === sessionId) {
        await this.share(sessionId, true, display);
      }
    } catch (reason) {
      if (epoch === this.shareEpoch && !(reason instanceof DOMException && reason.name === "AbortError")) {
        this.set({ error: reason instanceof Error ? reason.message : String(reason) });
      }
    } finally { this.choosingDisplay = false; }
  }

  private applyViewAccess(room: Room, sessionId: string) {
    const ready = this.permissionsSessionId === sessionId;
    const permitted = ready ? this.viewers.map(person => person.identity).filter(id => id.startsWith("seat:")) : [];
    restrictScreenSubscribers(room, permitted);
    if (this.status.viewAccessReady !== ready) this.set({ viewAccessReady: ready });
  }

  private listenToViewers(room: Room, current: CurrentRoom) {
    room.on(RoomEvent.Reconnecting, () => {
      if (!current()) return;
      for (const pending of this.status.asking) void this.decline(pending, "Screen connection interrupted");
      void this.endControl(null);
    });
    room.on(RoomEvent.DataReceived, (payload, who, _kind, topic) => {
      if (current() && who) void this.data(payload, who, topic);
    });
    room.on(RoomEvent.ParticipantDisconnected, who => {
      if (!current()) return;
      if (this.invited?.identity === who.identity) this.invited = null;
      if (this.status.controller?.identity === who.identity) void this.endControl(null);
      const request = this.status.asking.find(p => p.identity === who.identity);
      if (request) void this.decline(request, "Assistant disconnected");
      this.qualityLast.delete(who.identity);
      this.qualityHints.delete(who.identity);
      this.scheduleQuality();
    });
    room.on(RoomEvent.ParticipantConnected, who => {
      if (!current()) return;
      void this.qualityStatus(who.identity);
      this.scheduleQuality();
    });
  }

  async stop(error: string | null): Promise<void> {
    const epoch = ++this.shareEpoch;
    for (const timer of this.requestTimers.values()) clearTimeout(timer);
    this.requestTimers.clear(); this.requestCooldown.clear(); this.approved = null;
    this.qualityLast.clear(); this.quality = "1080p";
    this.qualityHints.clear();
    this.captureAbort?.abort();
    this.captureAbort = null;
    this.stopping = true;
    const releasing = this.endControl(null);
    const connection = this.connection;
    this.connection = null;
    this.room = null;
    this.senderQuality?.stop();
    this.senderQuality = null;
    for (const t of this.tracks) t.stop();
    this.tracks = [];
    this.target = null;
    if (epoch === this.shareEpoch && (connection || this.status.host !== "off" || error)) this.set({ ...SCREEN_OFF, stopped: this.status.stopped, error });
    try { await connection?.close(); } finally { await releasing; }
  }

  // --- Control ---------------------------------------------------------------------------

  /** Eligibility follows the live session roster. Invitation-based control also verifies the stored host decision. */
  setAllowed(allowed: Person[], viewerList?: Person[], sessionId?: string | null): void {
    if (sessionId !== undefined) {
      if (this.status.sessionId && sessionId !== this.status.sessionId) return;
    }
    const viewers = viewerList ?? (sessionId === undefined ? allowed : []);
    this.permissionsSessionId = viewerList ? sessionId ?? null : null;
    const revoked = this.allowed.filter(p => !allowed.some(q => q.identity === p.identity));
    const added = allowed.filter(p => !this.allowed.some(q => q.identity === p.identity));
    this.allowed = allowed;
    this.viewers = viewers;
    if (this.room && this.status.sessionId) {
      try { this.applyViewAccess(this.room, this.status.sessionId); }
      catch (error) { void this.stop(error instanceof Error ? error.message : String(error)); return; }
    }
    for (const identity of this.qualityHints.keys()) if (!viewers.some(person => person.identity === identity)) this.qualityHints.delete(identity);
    this.scheduleQuality();
    if (this.approved && revoked.some(p => p.identity === this.approved?.identity)) void this.decline(this.approved, "Control permission removed");
    const may = (identity: string) => allowed.some(a => a.identity === identity) && viewers.some(a => a.identity === identity);
    if (this.invited && !may(this.invited.identity)) this.invited = null;
    this.notifyReady(added);
    if (this.status.controller && !may(this.status.controller.identity)) void this.endControl(null);
    for (const request of this.status.asking) {
      if (!viewers.some(p => p.identity === request.identity)) void this.decline(request, "Screen access removed");
    }
    const stopped = this.status.stopped.filter(p => may(p.identity));
    if (stopped.length !== this.status.stopped.length) this.set({ stopped });
    if (this.approved && may(this.approved.identity)) void this.allow(this.approved);
  }

  private present(identity: string): boolean {
    const there = (this.room as { remoteParticipants?: Map<string, unknown> } | null)?.remoteParticipants;
    return there instanceof Map ? there.has(identity) : true;
  }

  private requested(request: ControlRequest): boolean {
    if (request.sessionId !== this.status.sessionId || request.expiresAt <= this.deps.now() ||
        !this.viewers.some(p => p.identity === request.identity) || !this.present(request.identity)) return false;
    if (this.invited === request) return this.permissionsSessionId === request.sessionId && !this.status.controller &&
      this.allowed.some(p => p.identity === request.identity) && !this.status.stopped.some(p => p.identity === request.identity);
    return this.status.asking.some(p => p.identity === request.identity && p.requestId === request.requestId &&
      p.sessionId === request.sessionId && p.expiresAt > this.deps.now());
  }

  private async acceptInvitation(request: ControlRequest): Promise<void> {
    if (this.invited?.identity === request.identity && this.invited.requestId === request.requestId) return;
    if (this.invited || this.granting || this.approved || this.status.controller) {
      await this.tell(request.identity, false, request.requestId, "Remote control is in use.");
      return;
    }
    const room = this.room;
    if (!room?.remoteParticipants?.has(request.identity) || !request.identity.startsWith("seat:") || !this.deps.checkInvitedControl) return;
    this.invited = request;
    try {
      if (!this.requested(request)) throw new Error();
      const start = this.deps.now();
      const { valid_for_ms } = await this.deps.checkInvitedControl(request.sessionId, request.identity.slice(5));
      const until = start + valid_for_ms;
      if (!Number.isSafeInteger(valid_for_ms) || until <= this.deps.now() || !this.requested(request) ||
          this.room !== room || this.granting || this.approved) throw new Error();
      await this.allow(request, until);
    } catch {
      if (this.invited === request) {
        this.requestCooldown.set(request.identity, this.deps.now() + 2000);
        await this.tell(request.identity, false, request.requestId, "Remote control is unavailable for this invitation.");
      }
    } finally {
      if (this.invited === request) this.invited = null;
    }
  }

  private maintainInvitation(person: ControlRequest, until: number, epoch: number): void {
    const now = this.deps.now();
    this.controlUntil = Math.min(until, now + 30_000);
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      if (this.controlEpoch === epoch) void this.endControl(null);
    }, this.controlUntil - now);
    if (until <= now + 15_000) return;
    this.renewalTimer = setTimeout(async () => {
      const start = this.deps.now();
      try {
        const renewed = await this.deps.checkInvitedControl?.(person.sessionId, person.identity.slice(5));
        if (this.controlEpoch !== epoch) return;
        if (!renewed || !Number.isSafeInteger(renewed.valid_for_ms) || start + renewed.valid_for_ms <= this.deps.now() ||
            this.deps.now() >= this.controlUntil) throw new Error();
        this.maintainInvitation(person, start + renewed.valid_for_ms, epoch);
      } catch {
        if (this.controlEpoch === epoch) await this.endControl(null);
      }
    }, 15_000);
  }

  async decline(request: ControlRequest, reason = "Request declined"): Promise<void> {
    if (request.sessionId !== this.status.sessionId || !this.status.asking.some(p => p.identity === request.identity && p.requestId === request.requestId)) return;
    if (this.approved?.requestId === request.requestId && this.approved.identity === request.identity) { this.approved = null; this.controlEpoch += 1; }
    clearTimeout(this.requestTimers.get(request.identity)); this.requestTimers.delete(request.identity);
    this.requestCooldown.set(request.identity, this.deps.now() + 10_000);
    this.set({ asking: this.status.asking.filter(p => p.requestId !== request.requestId || p.identity !== request.identity) });
    await this.tell(request.identity, false, request.requestId, reason);
  }

  /** Let this guest control the display already chosen in the sharing picker. */
  async allow(person: ControlRequest, invitedUntil?: number): Promise<void> {
    if (!this.requested(person) || this.granting) return;
    if (invitedUntil === undefined) this.approved = person;
    // The host's API grant may arrive on the session stream after its HTTP response.
    // Retain this exact approval until the capability arrives, expires, or is cancelled.
    if (!this.allowed.some(p => p.identity === person.identity)) return;
    this.granting = true;
    let epoch = this.controlEpoch;
    const stillAllowed = () => epoch === this.controlEpoch && !this.stopping && this.status.host === "on" &&
      (invitedUntil === undefined || (this.invited === person && this.deps.now() < invitedUntil)) &&
      this.allowed.some((a) => a.identity === person.identity) && this.requested(person);
    try {
      if (!this.room || this.status.host !== "on") throw new Error("Share your screen first.");
      if (this.status.surface !== "monitor") throw new Error("Share a whole screen to let an assistant control it.");
      if (!this.allowed.some((a) => a.identity === person.identity)) throw new Error(`${person.name} may not control your screen.`);
      const all = await this.deps.monitors();
      if (!stillAllowed()) return;
      const target = this.target && all.find((m) => sameMonitor(m, this.target!));
      if (!target) throw new Error("The shared display could not be identified. Stop sharing and share that display again to allow control.");
      if (this.status.controller && this.status.controller.identity !== person.identity) {
        epoch += 1; // Our endControl invalidates the old grant; another stop still cancels us.
        await this.endControl(null);
      }
      // Native input may already be executing when control ends. Finish that old
      // epoch before opening a new one, so delayed keys never enter a new grant.
      await this.queue;
      if (!stillAllowed()) return;
      await this.deps.begin(target.rect);
      if (!stillAllowed()) {
        await this.deps.end();
        return;
      }
      this.approved = null;
      if (invitedUntil !== undefined) {
        this.maintainInvitation(person, invitedUntil, epoch);
      }
      clearTimeout(this.requestTimers.get(person.identity)); this.requestTimers.delete(person.identity);
      this.set({ controller: { identity: person.identity, name: person.name }, asking: this.status.asking.filter((p) => p.identity !== person.identity), error: null });
      await this.tell(person.identity, true, person.requestId);
      await this.tune("control");
    } catch (e) {
      if (epoch === this.controlEpoch) {
        const error = e instanceof Error ? e.message : String(e);
        this.set({ error });
        if (invitedUntil !== undefined) await this.tell(person.identity, false, person.requestId, error);
        else await this.decline(person, error);
      }
    } finally {
      this.granting = false;
    }
  }

  /** Control ends: the app lets go of everything the guest held, and the guest is told. */
  async endControl(error: string | null, by: EndedBy = "other"): Promise<void> {
    this.controlEpoch += 1;
    this.invited = null;
    clearTimeout(this.expiryTimer);
    clearTimeout(this.renewalTimer);
    this.controlUntil = Infinity;
    const was = this.status.controller;
    let stopped = this.status.stopped;
    if (by === "host") {
      for (const request of this.status.asking) void this.decline(request, "The host stopped remote control");
      this.approved = null;
      // The host's stop holds for every guest who could take over, until Control is given again.
      stopped = [...stopped, ...this.allowed.filter((p) => !stopped.some((q) => q.identity === p.identity))];
    }
    if (!was && !this.granting) {
      if (stopped !== this.status.stopped) this.set({ stopped });
      return;
    }
    this.set({ controller: null, stopped, error: error ?? this.status.error });
    this.spare = null;
    try {
      await this.deps.end();
    } finally {
      if (was) await this.tell(was.identity, false);
      if (was) await this.tune("watch");
    }

  }

  private async tune(mode: "watch" | "control"): Promise<void> {
    await this.senderQuality?.configure(this.quality, mode === "control");
  }

  private async tell(identity: string, on: boolean, requestId?: string, reason?: string): Promise<void> {
    try {
      await this.room?.localParticipant.publishData(encoder.encode(JSON.stringify({ on, ...(requestId ? { requestId } : {}), ...(reason ? { reason } : {}) })), {
        reliable: true,
        destinationIdentities: [identity],
        topic: TOPIC.control,
      });
    } catch {
      // The guest is gone; control is over on this side either way.
    }
  }

  private async qualityStatus(identity?: string, error?: string): Promise<void> {
    const track = this.tracks.find(t => t.kind === Track.Kind.Video)?.mediaStreamTrack;
    const settings = track ? nativeShares.get(track)?.dimensions ?? track.getSettings() : undefined;
    await this.room?.localParticipant.publishData(encoder.encode(JSON.stringify({ quality: this.quality,
      width: settings?.width, height: settings?.height, ...(error ? { error } : {}) })), {
      reliable: true, ...(identity ? { destinationIdentities: [identity] } : {}), topic: TOPIC.qualityStatus,
    }).catch(() => undefined);
  }

  async setQualityCeiling(ceiling: ScreenQuality | null): Promise<void> {
    if (ceiling !== null && !isQuality(ceiling)) return;
    this.set({ qualityCeiling: ceiling });
    await this.scheduleQuality();
  }

  private scheduleQuality(requester?: string): Promise<void> {
    const room = this.room;
    if (!room) return Promise.resolve();
    this.qualityQueue = this.qualityQueue.then(async () => {
      if (room !== this.room) return;
      const viewers = this.viewers.filter(person => this.present(person.identity));
      const requests = viewers.map(person => this.qualityHints.get(person.identity) ?? "1080p");
      // There is one forward layer. Preserve the highest detail an active
      // viewer needs within the host's ceiling; the sender can still adapt down.
      let quality = requests.reduce<ScreenQuality>((top, value) =>
        SCREEN_QUALITIES[value].height > SCREEN_QUALITIES[top].height ? value : top, requests.length ? "720p" : "1080p");
      const limit = this.status.qualityCeiling;
      if (limit && SCREEN_QUALITIES[quality].height > SCREEN_QUALITIES[limit].height) quality = limit;
      if (quality === this.quality) {
        if (requester) await this.qualityStatus(requester);
        return;
      }
      try {
        await this.senderQuality?.configure(quality, !!this.status.controller);
        if (room !== this.room) return;
        this.quality = quality;
        await this.qualityStatus();
      } catch (error) {
        if (room === this.room) await this.qualityStatus(requester, error instanceof Error ? error.message : "Resolution could not be changed.");
      }
    });
    return this.qualityQueue;
  }

  private async data(payload: Uint8Array, who: RemoteParticipant, topic?: string): Promise<void> {
    const viewer = this.viewers.find(p => p.identity === who.identity);
    if (!viewer || !this.present(who.identity) || payload.byteLength > 65_536) return;
    if (topic === TOPIC.ready && payload.byteLength <= 16) {
      this.notifyReady([viewer]);
      return;
    }
    if (topic === TOPIC.quality) {
      if (payload.byteLength > 256) return;
      let quality: unknown;
      try { quality = JSON.parse(decoder.decode(payload)).quality; } catch { return; }
      if (!isQuality(quality)) return;
      const now = this.deps.now();
      if (now - (this.qualityLast.get(who.identity) ?? -Infinity) < 1000) return;
      this.qualityLast.set(who.identity, now);
      this.qualityHints.set(who.identity, quality);
      await this.scheduleQuality(who.identity);
      return;
    }
    if (topic === TOPIC.ask || topic === TOPIC.invited) {
      if (this.status.host !== "on" || payload.byteLength > 256 || this.status.controller?.identity === who.identity) return;
      let requestId: unknown;
      try { requestId = JSON.parse(decoder.decode(payload)).requestId; } catch { return; }
      if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) return;
      if (this.status.asking.some(p => p.identity === who.identity)) return;
      if (this.status.surface !== "monitor" || (this.requestCooldown.get(who.identity) ?? 0) > this.deps.now()) {
        await this.tell(who.identity, false, requestId, this.status.surface !== "monitor" ? "Remote control requires sharing an entire display." : "Please wait before requesting control again.");
        return;
      }
      if (!this.status.sessionId) return;
      const request = { ...viewer, sessionId: this.status.sessionId, requestId, expiresAt: this.deps.now() + CONTROL_REQUEST_MS };
      if (topic === TOPIC.invited) {
        await this.acceptInvitation(request);
        return;
      }
      this.set({ asking: [...this.status.asking, request] });
      this.requestTimers.set(who.identity, setTimeout(() => void this.decline(request, "Request expired"), CONTROL_REQUEST_MS));
      return;
    }
    if (topic === TOPIC.release) {
      if (this.invited?.identity === who.identity) this.invited = null;
      const request = this.status.asking.find(p => p.identity === who.identity);
      if (request) await this.decline(request, "Request cancelled");
      if (this.status.controller?.identity === who.identity) await this.endControl(null, "guest");
      return;
    }
    const person = this.allowed.find(a => a.identity === who.identity);
    if (!person) return; // Metadata is allowed for viewers, input is not.
    if (topic === TOPIC.ping) {
      // Straight back, untouched: the guest times the round trip of its input.
      if (this.status.controller?.identity === who.identity && payload.length <= 64) {
        void this.room?.localParticipant
          .publishData(new Uint8Array(payload), { reliable: false, destinationIdentities: [who.identity], topic: TOPIC.pong })
          .catch(() => undefined);
      }
      return;
    }
    if (topic !== TOPIC.input || this.status.controller?.identity !== who.identity) return;
    if (this.deps.now() >= this.controlUntil) { await this.endControl(null); return; }
    let events: InputEvent[];
    try {
      const parsed = JSON.parse(decoder.decode(payload)) as { events?: unknown };
      if (!Array.isArray(parsed.events)) return;
      events = parsed.events as InputEvent[];
    } catch {
      return;
    }
    // At most MAX_EVENTS_PER_S a second.
    const now = this.deps.now();
    if (now - this.window.start >= 1000) this.window = { start: now, count: 0 };
    const room = MAX_EVENTS_PER_S - this.window.count;
    if (room <= 0) return;
    events = events.slice(0, room);
    if (events.length === 0) return;
    this.window.count += events.length;
    // Moves never wait in line: while the app is busy, only the newest is kept, and it goes
    // next. Anything else goes in order, after the move kept before it.
    if (this.pending > 0 && events.every((e) => e.t === "move")) {
      this.spare = events[events.length - 1];
      return;
    }
    if (this.spare) {
      events = [this.spare, ...events];
      this.spare = null;
    }
    await this.run(events);
  }

  private run(events: InputEvent[]): Promise<void> {
    const epoch = this.controlEpoch;
    this.pending += 1;
    this.queue = this.queue
      .then(() => epoch === this.controlEpoch && this.status.controller && this.deps.now() < this.controlUntil ? this.deps.input(events) : undefined)
      .catch((error) => {
        if (epoch === this.controlEpoch) return this.endControl(error instanceof Error ? error.message : String(error), "host");
      })
      .finally(() => {
        this.pending -= 1;
        const spare = this.spare;
        if (this.pending === 0 && spare && this.status.controller) {
          this.spare = null;
          void this.run([spare]);
        }
      });
    return this.queue;
  }
}

let mine: HostScreen | null = null;

/** In each window: this window's share, answering `screen:cmd` when it is the one sharing. */
export function startScreenHost(deps: HostDeps = hostDeps): () => void {
  const host = new HostScreen(deps, (s) => void emit(STATUS, s));
  mine = host;
  const off = listen<ScreenCmd>(CMD, (e) => {
    const c = e.payload;
    if (c.cmd === "controllers") return host.setAllowed(c.allowed, c.viewers, c.sessionId);
    if (!host.sharing && host.status.host === "off") return;
    if (c.cmd === "stop") { if (!c.sessionId || c.sessionId === host.status.sessionId) void host.stop(null); }
    else if (c.cmd === "switch_display") void host.switchDisplay(c.sessionId);
    else if (c.cmd === "quality_ceiling") { if (c.sessionId === host.status.sessionId) void host.setQualityCeiling(c.ceiling); }
    else if (c.cmd === "control") void host.allow(c.person);
    else if (c.cmd === "decline") void host.decline(c.request);
    else if (c.cmd === "control_off") void host.endControl(null, "host");
    else void emit(STATUS, host.status);
  });
  // The Stop control hotkey (remote.rs has ended it already).
  const offHotkey = listen("remote:stopped", () => void host.endControl(null, "host"));
  return () => {
    if (mine === host) mine = null;
    void off.then((f) => f());
    void offHotkey.then((f) => f());
    void host.stop(null);
  };
}

/** Share the screen from this window: call it in the click handler. */
export function shareScreen(sessionId: string, displaysOnly = false): Promise<void> {
  if (!mine) return Promise.reject(new Error("Screen sharing is not ready in this window."));
  return mine.share(sessionId, displaysOnly);
}

export const switchSharedDisplay = (sessionId: string) => emit(CMD, { cmd: "switch_display", sessionId } satisfies ScreenCmd);

/** Stop sharing, in whichever window shares. */
export function stopScreen(sessionId?: string): Promise<void> {
  if (!sessionId || sessionId === mine?.status.sessionId) void mine?.stop(null);
  return emit(CMD, { cmd: "stop", ...(sessionId ? { sessionId } : {}) } satisfies ScreenCmd);
}

export function setHostQualityCeiling(sessionId: string, ceiling: ScreenQuality | null): Promise<void> {
  return emit(CMD, { cmd: "quality_ceiling", sessionId, ceiling } satisfies ScreenCmd);
}

/** Tell the sharing window who may control now (the seats holding `device.control`). */
export function screenControllers(sessionId: string | null, allowed: Person[], viewers: Person[] = []): Promise<void> {
  return emit(CMD, { cmd: "controllers", sessionId, allowed, viewers } satisfies ScreenCmd);
}

/** Let a guest control the shared screen. */
export function allowControl(person: ControlRequest): Promise<void> {
  return emit(CMD, { cmd: "control", person } satisfies ScreenCmd);
}

export function declineControl(request: ControlRequest): Promise<void> {
  return emit(CMD, { cmd: "decline", request } satisfies ScreenCmd);
}

/** End a guest's control now. */
export function endControl(): Promise<void> {
  return emit(CMD, { cmd: "control_off" } satisfies ScreenCmd);
}

/** Follow the share's status from either window. */
export function onScreenStatus(f: (s: ScreenStatus) => void): Promise<() => void> {
  return listen<ScreenStatus>(STATUS, (e) => f(e.payload));
}

export function askScreenStatus(): Promise<void> {
  return emit(CMD, { cmd: "status" } satisfies ScreenCmd);
}

// --- The guest ----------------------------------------------------------------------------

export interface GuestDeps {
  newRoom(): Room;
  token(seatId: string): Promise<Grant & { control?: boolean; can_request_control?: boolean; control_on_share?: boolean }>;
}

export const guestDeps: GuestDeps = {
  newRoom: newScreenRoom,
  token: (seatId) => rest.guestScreen(seatId),
};

export interface GuestScreenState {
  state: "connecting" | "waiting" | "watching" | "off";
  /** May this current screen viewer ask the host for control? */
  control: boolean;
  invitedControl?: boolean;
  display?: boolean;
  quality?: ScreenQuality;
  qualityError?: string | null;
  /** The host lets this guest control now. */
  controlling: boolean;
  /** This guest asked, and the host has not answered. */
  asked: boolean;
  error: string | null;
}

export const GUEST_OFF: GuestScreenState = { state: "off", control: false, controlling: false, asked: false, error: null };

/** A guest's view of the host's screen: joins, follows the host's track, comes back when the
 * API takes it out (its grants changed) while it may still watch. */
export class GuestScreen {
  state: GuestScreenState = GUEST_OFF;
  room: Room | null = null;
  track: RemoteTrack | null = null;
  inputMs: number | null = null;
  private closed = false;
  private retries = 0;
  private requestId: string | null = null;
  private attemptedInvitation = false;
  private requestTimer: ReturnType<typeof setTimeout> | undefined;
  private epoch = 0;

  constructor(
    private deps: GuestDeps,
    private seatId: string,
    private onChange: (s: GuestScreenState, track: RemoteTrack | null) => void,
    private wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private now: () => number = () => performance.now(),
  ) {}

  private set(patch: Partial<GuestScreenState>) {
    if (this.closed) return;
    this.state = { ...this.state, ...patch };
    if (!this.state.controlling) this.inputMs = null;
    this.onChange(this.state, this.track);
  }

  async ping(): Promise<void> {
    if (!this.state.controlling) return;
    await this.publish(TOPIC.ping, { t: this.now() }, false);
  }

  async open(): Promise<void> {
    if (this.closed || this.room) return;
    const epoch = ++this.epoch;
    let room: Room | null = null;
    const current = () => !this.closed && epoch === this.epoch;
    this.track = null;
    this.set({ ...GUEST_OFF, state: "connecting" });
    try {
      const grant = await this.deps.token(this.seatId);
      if (!current()) return;
      room = this.deps.newRoom();
      const connectedRoom = room;
      this.room = room;
      const ownsRoom = () => current() && this.room === connectedRoom;
      let connected = false;
      const tryInvitation = () => {
        if (!connected || !this.track || !this.state.display || !this.state.invitedControl || this.attemptedInvitation) return;
        this.attemptedInvitation = true;
        void this.ask().catch(error => { if (ownsRoom()) this.set({ error: String(error) }); });
      };
      room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub: unknown, who: RemoteParticipant) => {
        if (!ownsRoom() || who.identity !== HOST || track.kind !== Track.Kind.Video) return;
        try { track.setPlayoutDelay(0); } catch { /* Older WebViews retain their own buffer. */ }
        this.track = track;
        this.set({ state: "watching", error: null });
        if (connected) void this.publish(TOPIC.ready, {}).catch(() => undefined);
        tryInvitation();
      });
      room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        if (!ownsRoom() || track !== this.track) return;
        this.track = null;
        void this.release(false).catch(() => undefined);
        this.set({ display: undefined });
        this.set({ state: "waiting", controlling: false, asked: false });
      });
      room.on(RoomEvent.Reconnecting, () => {
        if (!ownsRoom()) return;
        // A reconnect never preserves remote input consent.
        clearTimeout(this.requestTimer); this.requestId = null;
        void this.publish(TOPIC.release, {}).catch(() => undefined);
        this.set({ state: "connecting", controlling: false, asked: false });
      });
      room.on(RoomEvent.Reconnected, () => {
        if (!ownsRoom()) return;
        this.set({ state: this.track ? "watching" : "waiting" });
      });
      room.on(RoomEvent.DataReceived, (payload: Uint8Array, who?: RemoteParticipant, _kind?: unknown, topic?: string) => {
        if (!ownsRoom() || who?.identity !== HOST) return;
        if (topic === TOPIC.ready) {
          try {
            const { display } = JSON.parse(decoder.decode(payload));
            if (typeof display === "boolean") { this.set({ display }); tryInvitation(); }
          } catch { /* A malformed source announcement grants nothing. */ }
          return;
        }
        if (topic === TOPIC.pong) {
          try {
            const sent = (JSON.parse(decoder.decode(payload)) as { t?: unknown }).t;
            if (typeof sent === "number" && this.state.controlling) this.inputMs = Math.max(0, this.now() - sent);
          } catch { /* Not our ping. */ }
          return;
        }
        if (topic === TOPIC.qualityStatus) {
          try {
            const body = JSON.parse(decoder.decode(payload));
            if (isQuality(body.quality)) this.set({ quality: body.quality, qualityError: typeof body.error === "string" ? body.error : null });
          } catch { /* Malformed status. */ }
          return;
        }
        if (topic !== TOPIC.control) return;
        try {
          const body = JSON.parse(decoder.decode(payload)) as { on?: unknown; requestId?: unknown; reason?: unknown };
          if (body.on === true && (!this.requestId || body.requestId !== this.requestId)) return;
          if (body.on !== true && body.requestId && body.requestId !== this.requestId) return;
          clearTimeout(this.requestTimer); this.requestId = null;
          this.set({ controlling: body.on === true, asked: false, error: typeof body.reason === "string" ? body.reason : null });
        } catch { /* Ignore malformed control messages. */ }
      });
      room.on(RoomEvent.Disconnected, () => { if (ownsRoom()) void this.reopen(connectedRoom); });
      // Set the permission before connect: host control may arrive during connect.
      this.set({ control: grant.can_request_control === true || grant.control === true, invitedControl: grant.control_on_share === true });
      await room.connect(grant.url, grant.token, { autoSubscribe: true });
      if (!ownsRoom()) {
        await room.disconnect();
        return;
      }
      this.retries = 0;
      connected = true;
      this.set({ state: this.track ? "watching" : "waiting" });
      if (this.track) void this.publish(TOPIC.ready, {}).catch(() => undefined);
      tryInvitation();
    } catch (e) {
      if (!current()) {
        if (room) await room.disconnect().catch(() => undefined);
        return;
      }
      this.room = null;
      this.track = null;
      if (room) await room.disconnect().catch(() => undefined);
      const message = e instanceof Error ? e.message : String(e);
      if (this.retries && (room || /^could not reach /i.test(message) || /\(HTTP 5\d\d\)$/.test(message))) {
        await this.reopen(null);
      } else {
        this.set({ ...GUEST_OFF, error: message });
      }
    }
  }

  private async publish(topic: string, body: unknown, reliable = true): Promise<void> {
    if (this.closed) return;
    await this.room?.localParticipant.publishData(encoder.encode(JSON.stringify(body)), {
      reliable, destinationIdentities: [HOST], topic,
    });
  }

  async setQuality(quality: ScreenQuality): Promise<void> {
    if (!isQuality(quality) || this.state.state !== "watching") return;
    await this.publish(TOPIC.quality, { quality });
  }

  async ask(): Promise<void> {
    if (!this.state.control || this.state.controlling || this.state.asked || !this.room || this.closed) return;
    this.requestId = crypto.randomUUID();
    this.set({ asked: true, error: null });
    this.requestTimer = setTimeout(() => {
      this.requestId = null; this.set({ asked: false, error: "Control request expired. You can request again." });
      void this.publish(TOPIC.release, {}).catch(() => undefined);
    }, CONTROL_REQUEST_MS);
    try { await this.publish(this.state.invitedControl && this.state.display ? TOPIC.invited : TOPIC.ask, { requestId: this.requestId }); }
    catch (error) { clearTimeout(this.requestTimer); this.requestId = null; this.set({ asked: false }); throw error; }
  }

  async release(explicit = true): Promise<void> {
    if (explicit) this.attemptedInvitation = true;
    clearTimeout(this.requestTimer); this.requestId = null;
    // Release locally even if the connection fails while the command is in flight.
    this.set({ controlling: false, asked: false });
    await this.publish(TOPIC.release, {});
  }

  async send(events: InputEvent[]): Promise<void> {
    if (!this.state.controlling || events.length === 0 || this.closed) return;
    await this.publish(TOPIC.input, { events }, !events.every((e) => e.t === "move"));
  }

  private async reopen(room: Room | null): Promise<void> {
    if (this.closed || this.room !== room) return;
    const epoch = ++this.epoch;
    clearTimeout(this.requestTimer); this.requestId = null;
    this.room = null;
    this.track = null;
    if (this.retries >= 3) {
      this.set({ ...GUEST_OFF, error: "The shared screen was disconnected. Try connecting again." });
      return;
    }
    this.retries += 1;
    this.set({ state: "connecting", controlling: false, asked: false });
    await this.wait(500 * this.retries);
    if (!this.closed && epoch === this.epoch) await this.open();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Tell the host before disconnect so held keys/buttons are released promptly.
    const room = this.room;
    const release = this.state.controlling || this.state.asked ? this.publish(TOPIC.release, {}).catch(() => undefined) : Promise.resolve();
    clearTimeout(this.requestTimer); this.requestId = null;
    this.closed = true;
    this.epoch += 1;
    this.room = null;
    this.track = null;
    this.state = GUEST_OFF;
    this.inputMs = null;
    await release;
    if (room) await room.disconnect().catch(() => undefined);
  }
}

// --- How fast the guest sees the screen ---------------------------------------------------

/** What the guest's readout shows; null where the browser did not say. */
export interface ViewStats {
  /** Network round trip to the media server, ms. */
  networkMs: number | null;
  /** Frames shown a second. */
  fps: number | null;
  /** Time to decode a frame, ms (over the last interval). */
  decodeMs: number | null;
  /** Time a frame waits in the receive buffer, ms (over the last interval). */
  bufferMs: number | null;
  /** The codec, e.g. "H264". */
  codec: string | null;
  width?: number | null;
  height?: number | null;
}

/** The running totals one interval is measured against. */
export interface StatsSample {
  decodeS: number;
  decoded: number;
  bufferS: number;
  emitted: number;
}

type Stat = Record<string, unknown> & { type?: string; id?: string };
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const ms = (s: number) => Math.round(s * 10_000) / 10; // seconds to ms, one decimal

/** Read a video receiver's stats (getStats) against the previous sample. */
export function readStats(report: Iterable<Stat>, prev: StatsSample | null): { stats: ViewStats; sample: StatsSample | null } {
  const all = [...report];
  const byId = new Map(all.filter((s) => typeof s.id === "string").map((s) => [s.id as string, s]));
  const inbound = all.find((s) => s.type === "inbound-rtp" && (s.kind === "video" || s.mediaType === "video"));
  const stats: ViewStats = { networkMs: null, fps: null, decodeMs: null, bufferMs: null, codec: null };

  // The pair the connection runs on: the transport says which, else the nominated one.
  const transport = all.find((s) => s.type === "transport");
  const chosen = typeof transport?.selectedCandidatePairId === "string" ? byId.get(transport.selectedCandidatePairId) : undefined;
  const pair = chosen ?? all.find((s) => s.type === "candidate-pair" && s.nominated === true && s.state === "succeeded");
  const rtt = num(pair?.currentRoundTripTime);
  if (rtt !== null) stats.networkMs = Math.round(rtt * 1000);
  if (num(inbound?.frameWidth)) stats.width = num(inbound?.frameWidth);
  if (num(inbound?.frameHeight)) stats.height = num(inbound?.frameHeight);
  if (!inbound) return { stats, sample: null };

  const fps = num(inbound.framesPerSecond);
  if (fps !== null) stats.fps = Math.round(fps);
  const codec = typeof inbound.codecId === "string" ? byId.get(inbound.codecId) : undefined;
  if (typeof codec?.mimeType === "string") stats.codec = codec.mimeType.split("/")[1] ?? null;

  const sample: StatsSample = {
    decodeS: num(inbound.totalDecodeTime) ?? 0,
    decoded: num(inbound.framesDecoded) ?? 0,
    bufferS: num(inbound.jitterBufferDelay) ?? 0,
    emitted: num(inbound.jitterBufferEmittedCount) ?? 0,
  };
  if (prev) {
    const frames = sample.decoded - prev.decoded;
    if (frames > 0) stats.decodeMs = ms((sample.decodeS - prev.decodeS) / frames);
    const out = sample.emitted - prev.emitted;
    if (out > 0) stats.bufferMs = ms((sample.bufferS - prev.bufferS) / out);
  }
  return { stats, sample };
}

/** Where a point of the element falls in the picture shown with `object-fit: contain`, 0 to 1
 * each way; null in the bars around it. */
export function pictureSpot(
  px: number,
  py: number,
  box: { left: number; top: number; width: number; height: number },
  videoWidth: number,
  videoHeight: number,
): { x: number; y: number } | null {
  if (!(box.width > 0 && box.height > 0 && videoWidth > 0 && videoHeight > 0)) return null;
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const w = videoWidth * scale;
  const h = videoHeight * scale;
  const x = (px - box.left - (box.width - w) / 2) / w;
  const y = (py - box.top - (box.height - h) / 2) / h;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}
