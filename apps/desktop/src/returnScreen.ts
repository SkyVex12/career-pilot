import {
  RoomEvent, Track, type LocalTrack, type RemoteParticipant, type RemoteTrack,
  type RemoteTrackPublication, type Room,
} from "livekit-client";
import { captureNativeScreen, nativeShares } from "./nativeScreen";
import { newScreenRoom, restrictScreenSubscribers, ScreenRoomConnection, type CurrentRoom, type ScreenToken } from "./screenRoom";
import { screenPublishOptions, ScreenSenderQuality, type ScreenQuality } from "./screenQuality";

export interface ReturnScreenGrant {
  seatId: string;
  grantId: string;
  /** Must mint for this exact grant ID, including on full reconnect. */
  token(): Promise<ScreenToken>;
}
export interface ReturnScreenState {
  phase: "off" | "starting" | "waiting" | "live" | "reconnecting" | "error";
  track: RemoteTrack | null;
  error: string | null;
}
export type ReturnState = ReturnScreenState;
interface ReturnDeps {
  newRoom(): Room;
  capture(signal: AbortSignal): Promise<LocalTrack[]>;
}
const defaults: ReturnDeps = {
  newRoom: newScreenRoom,
  capture: signal => captureNativeScreen(signal, { viewOnly: true }),
};

class ReturnScreen {
  state: ReturnScreenState = { phase: "off", track: null, error: null };
  private connection: ScreenRoomConnection | null = null;
  private capture: LocalTrack | null = null;
  private abort?: AbortController;
  private quality?: ScreenSenderQuality;
  private ceiling: ScreenQuality = "1080p";

  constructor(private publishing: boolean, private grant: ReturnScreenGrant,
    private onChange: (state: ReturnScreenState) => void, private deps: ReturnDeps) {}

  private set(phase: ReturnScreenState["phase"], track: RemoteTrack | null = null, error: string | null = null) {
    if (this.state.track && this.state.track !== track) this.state.track.detach();
    this.state = { phase, track, error };
    this.onChange(this.state);
  }

  protected async setCeiling(next: ScreenQuality | null) {
    const ceiling = next ?? "1080p";
    this.ceiling = ceiling;
    await this.quality?.configure(ceiling, false);
  }

  async start() {
    if (this.connection) return;
    const abort = new AbortController();
    this.abort = abort;
    const active = () => !abort.signal.aborted;
    this.set("starting");
    // Start the source picker from the click. No track reaches a room until
    // both the picker and that room's fresh token check have succeeded.
    const picked = this.publishing ? this.pick(abort) : Promise.resolve(null);
    if (!active()) return;
    const connection = new ScreenRoomConnection({
      newRoom: this.deps.newRoom,
      token: () => this.grant.token(),
      listen: (room, current) => {
        if (this.publishing) restrictScreenSubscribers(room, ["host"]);
        else this.listenForScreen(room, current);
      },
      connected: async (room, current) => {
        if (!this.publishing) {
          // Initial participants need not produce a TrackPublished event.
          for (const who of room.remoteParticipants.values())
            for (const publication of who.trackPublications.values()) this.subscribe(publication, who);
          if (!this.state.track) this.set("waiting");
          return;
        }
        const track = await picked;
        if (!track || !active() || !current()) return;
        if (track.mediaStreamTrack.readyState === "ended") throw new Error("The selected screen is no longer available.");
        restrictScreenSubscribers(room, ["host"]);
        await room.localParticipant.publishTrack(track, screenPublishOptions);
        if (!active() || !current()) return;
        await this.quality?.configure(this.ceiling, false);
        if (!active() || !current()) return;
        this.quality?.start();
        this.set("live");
      },
      interrupted: () => {
        this.quality?.suspend();
        if (active()) this.set("reconnecting");
      },
      failed: error => this.finish(String(error instanceof Error ? error.message : error)),
    });
    this.connection = connection;
    await connection.open();
  }

  private async pick(abort: AbortController): Promise<LocalTrack | null> {
    try {
      const tracks = await this.deps.capture(abort.signal);
      const chosen = tracks.find(track => track.kind === Track.Kind.Video);
      for (const track of tracks) if (track !== chosen || abort.signal.aborted) track.stop();
      if (abort.signal.aborted) return null;
      if (!chosen) throw new Error("No screen was chosen.");
      this.capture = chosen;
      this.quality = new ScreenSenderQuality(chosen);
      chosen.mediaStreamTrack.addEventListener("ended", () => {
        if (!abort.signal.aborted) void this.finish(nativeShares.get(chosen.mediaStreamTrack)?.error ?? null);
      }, { once: true });
      return chosen;
    } catch (error) {
      if (!abort.signal.aborted) {
        const cancelled = error instanceof DOMException && ["NotAllowedError", "AbortError"].includes(error.name);
        await this.finish(cancelled ? null : String(error instanceof Error ? error.message : error));
      }
      return null;
    }
  }

  private matches(pub: RemoteTrackPublication, who: RemoteParticipant): boolean {
    return who.identity === `seat:${this.grant.seatId}` && pub.kind === Track.Kind.Video && pub.source === Track.Source.ScreenShare;
  }

  private subscribe(pub: RemoteTrackPublication, who: RemoteParticipant) {
    if (this.matches(pub, who)) pub.setSubscribed(true);
  }

  private listenForScreen(room: Room, current: CurrentRoom) {
    const accept = (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
      if (!current() || !this.matches(pub, who) || pub.isMuted || track.kind !== Track.Kind.Video) return;
      try { track.setPlayoutDelay(0); } catch { /* Optional WebView hint. */ }
      this.set("live", track);
    };
    room.on(RoomEvent.TrackPublished, (pub, who) => { if (current()) this.subscribe(pub, who); });
    room.on(RoomEvent.TrackSubscribed, accept);
    room.on(RoomEvent.TrackUnsubscribed, track => {
      if (current() && this.state.track === track) this.set("waiting");
    });
    room.on(RoomEvent.TrackMuted, pub => {
      if (current() && this.state.track && pub.track === this.state.track) this.set("waiting");
    });
    room.on(RoomEvent.TrackUnmuted, (pub, who) => {
      if (pub.track && who !== room.localParticipant) accept(pub.track as RemoteTrack, pub as RemoteTrackPublication, who as RemoteParticipant);
    });
  }

  stop(): Promise<void> { return this.finish(null); }

  private async finish(error: string | null) {
    const connection = this.connection;
    this.connection = null;
    this.abort?.abort();
    this.quality?.stop();
    this.quality = undefined;
    this.capture?.stop();
    this.capture = null;
    this.set(error ? "error" : "off", null, error);
    await connection?.close();
  }
}

/** UI owns one instance per authenticated grant and stops it on replacement. */
export class ReturnPublisher extends ReturnScreen {
  constructor(grant: ReturnScreenGrant, onChange: (state: ReturnScreenState) => void, deps = defaults) {
    super(true, grant, onChange, deps);
  }
  setQuality(quality: ScreenQuality | null): Promise<void> { return this.setCeiling(quality); }
}
export class ReturnViewer extends ReturnScreen {
  constructor(grant: ReturnScreenGrant, onChange: (state: ReturnScreenState) => void, deps = defaults) {
    super(false, grant, onChange, deps);
  }
}
