import { afterEach, describe, expect, it, vi } from "vitest";
import { DisconnectReason, RoomEvent, Track, type LocalTrack, type Room } from "livekit-client";
import { ReturnPublisher, ReturnViewer } from "../src/returnScreen";
import { ScreenSenderQuality } from "../src/screenQuality";
import { nativeShares } from "../src/nativeScreen";

function room() {
  const events = new Map<string, (...args: unknown[]) => void>();
  return {
    on(event: string, handler: (...args: unknown[]) => void) { events.set(event, handler); },
    emit(event: string, ...args: unknown[]) { events.get(event)?.(...args); },
    connect: vi.fn(async () => undefined), disconnect: vi.fn(async () => undefined),
    remoteParticipants: new Map(),
    localParticipant: { setTrackSubscriptionPermissions: vi.fn(), publishTrack: vi.fn(async () => undefined) },
  };
}
function fixture() {
  const rooms: ReturnType<typeof room>[] = [];
  const track = { kind: Track.Kind.Video, mediaStreamTrack: new EventTarget(), stop: vi.fn() };
  const capture = vi.fn(async () => [track as unknown as LocalTrack]);
  const token = vi.fn(async () => ({ url: "wss://test.invalid", token: "current" }));
  const grant = { seatId: "a", grantId: "v1", token };
  const deps = { newRoom: () => { const r = room(); rooms.push(r); return r as unknown as Room; }, capture };
  return { rooms, track, capture, token, publisher: new ReturnPublisher(grant, vi.fn(), deps), viewer: new ReturnViewer(grant, vi.fn(), deps) };
}
afterEach(() => vi.useRealTimers());

describe("private return publication and subscription", () => {
  it("starts and stops independently, accepts only the assigned seat's screen, and ignores retired rooms", async () => {
    const f = fixture();
    await f.viewer.start();
    const watching = f.rooms[0];
    expect(watching.connect).toHaveBeenCalledWith("wss://test.invalid", "current", { autoSubscribe: false });
    const screen = { source: Track.Source.ScreenShare, kind: Track.Kind.Video, setSubscribed: vi.fn() };
    const camera = { ...screen, source: Track.Source.Camera, setSubscribed: vi.fn() };
    const track = { kind: Track.Kind.Video, detach: vi.fn(), setPlayoutDelay: vi.fn() };
    const helper = { identity: "seat:a" };
    watching.emit(RoomEvent.TrackPublished, screen, { identity: "seat:b" });
    watching.emit(RoomEvent.TrackPublished, camera, helper);
    expect(camera.setSubscribed).not.toHaveBeenCalled(); expect(screen.setSubscribed).not.toHaveBeenCalled();
    watching.emit(RoomEvent.TrackPublished, screen, helper);
    expect(screen.setSubscribed).toHaveBeenCalledWith(true);
    watching.emit(RoomEvent.TrackSubscribed, track, screen, { identity: "seat:b" });
    expect(f.viewer.state.track).toBeNull();
    watching.emit(RoomEvent.TrackSubscribed, track, screen, helper);
    expect(f.viewer.state.track).toBe(track);
    await f.publisher.start();
    const publishing = f.rooms[1];
    const acl = publishing.localParticipant.setTrackSubscriptionPermissions;
    expect(acl).toHaveBeenLastCalledWith(false, [{ participantIdentity: "host", allowAll: true }]);
    expect(acl.mock.invocationCallOrder[1]).toBeLessThan(publishing.localParticipant.publishTrack.mock.invocationCallOrder[0]);
    expect(publishing.localParticipant.publishTrack).toHaveBeenCalledWith(f.track, expect.objectContaining({
      source: Track.Source.ScreenShare, screenShareEncoding: { maxFramerate: 30, maxBitrate: 5_000_000 },
    }));
    await f.viewer.stop();
    expect(track.detach).toHaveBeenCalled();
    expect(publishing.disconnect).not.toHaveBeenCalled(); expect(f.publisher.state.phase).toBe("live");
    watching.emit(RoomEvent.TrackSubscribed, track, screen, helper);
    expect(f.viewer.state.track).toBeNull();
    await f.publisher.stop(); expect(f.track.stop).toHaveBeenCalled();
  });

  it("reauthorizes a full reconnect with the same capture and stops when the new grant check fails", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.publisher.start();
    f.rooms[0].emit(RoomEvent.Disconnected);
    expect(f.publisher.state.phase).toBe("reconnecting");
    f.token.mockResolvedValueOnce({ url: "wss://test.invalid", token: "replacement" });
    await vi.advanceTimersByTimeAsync(500);
    expect(f.rooms[1].connect).toHaveBeenCalledWith("wss://test.invalid", "replacement", { autoSubscribe: false });
    expect(f.rooms[1].localParticipant.publishTrack).toHaveBeenCalledWith(f.track, expect.anything());
    f.rooms[0].emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
    expect(f.publisher.state.phase).toBe("live");
    f.rooms[1].emit(RoomEvent.Disconnected);
    f.token.mockRejectedValueOnce("Grant has been retired (HTTP 403)");
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.publisher.state.phase).toBe("error"); expect(f.track.stop).toHaveBeenCalled();
    expect(f.capture).toHaveBeenCalledTimes(1); expect(f.rooms).toHaveLength(2);
  });

  it("cleans up a late picker after revoke and never publishes it", async () => {
    const f = fixture();
    let resolve!: (tracks: LocalTrack[]) => void;
    f.capture.mockImplementationOnce(() => new Promise<LocalTrack[]>(done => { resolve = done; }));
    const starting = f.publisher.start();
    await vi.waitFor(() => expect(f.rooms).toHaveLength(1));
    f.rooms[0].emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
    resolve([f.track as unknown as LocalTrack]);
    await starting;
    expect(f.publisher.state.phase).toBe("error"); expect(f.track.stop).toHaveBeenCalled();
    expect(f.rooms[0].localParticipant.publishTrack).not.toHaveBeenCalled(); expect(f.token).toHaveBeenCalledTimes(1);
  });
});

it("reduces only the CPU-limited sender's capture cadence, then recovers with hysteresis", async () => {
  vi.useFakeTimers();
  const controlled = (initialReason: string) => {
    let frames = 0;
    const conditions = { reason: initialReason };
    const media = new EventTarget() as MediaStreamTrack;
    const setQuality = vi.fn(async () => undefined);
    nativeShares.set(media, { id: 1, title: "Editor", kind: "window", setQuality });
    const sender = {
      getParameters: () => ({ encodings: [{}] }), setParameters: vi.fn(async () => undefined),
      getStats: async () => {
        frames += 15;
        return new Map([["out", { id: "stream", type: "outbound-rtp", kind: "video", timestamp: Date.now(),
          framesEncoded: frames, totalEncodeTime: 0.005 * frames, qualityLimitationReason: conditions.reason }]]);
      },
    };
    const quality = new ScreenSenderQuality({ mediaStreamTrack: media, sender } as unknown as LocalTrack);
    quality.start();
    return { quality, setQuality, conditions };
  };
  const forward = controlled("none"), reverse = controlled("cpu");
  try {
    await vi.advanceTimersByTimeAsync(4100);
    expect(reverse.setQuality).toHaveBeenCalledWith(1080, 15);
    expect(forward.setQuality).not.toHaveBeenCalled();
    reverse.conditions.reason = "none";
    await vi.advanceTimersByTimeAsync(19_000);
    expect(reverse.setQuality).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reverse.setQuality).toHaveBeenLastCalledWith(1080, 30);
    expect(forward.setQuality).not.toHaveBeenCalled();
  } finally { forward.quality.stop(); reverse.quality.stop(); }
});
