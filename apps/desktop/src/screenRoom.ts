import { DisconnectReason, Room, RoomEvent } from "livekit-client";

export interface ScreenToken { url: string; token: string }
export type CurrentRoom = () => boolean;

class ScreenPermissionsError extends Error {}

/** The join grant restricts room rights. This allowlist also restricts who
 * may receive the publisher's single screen track, including future joins. */
export function restrictScreenSubscribers(room: Room, identities: string[]): void {
  try {
    room.localParticipant.setTrackSubscriptionPermissions(false, [...new Set(identities)]
      .map(participantIdentity => ({ participantIdentity, allowAll: true })));
  } catch {
    throw new ScreenPermissionsError("Screen sharing stopped because LiveKit could not restrict who can watch.");
  }
}

/** This owner retains capture across transport loss. The SDK must never
 * republish with a cached token before the API rechecks the grant. */
export function newScreenRoom(): Room {
  return new Room({
    adaptiveStream: false, dynacast: false, stopLocalTrackOnUnpublish: false,
    reconnectPolicy: { nextRetryDelayInMs: () => null },
  });
}

interface ConnectionOptions {
  newRoom(): Room;
  token(): Promise<ScreenToken>;
  listen(room: Room, current: CurrentRoom): void;
  connected(room: Room, current: CurrentRoom): Promise<void>;
  interrupted(): void;
  failed(error: unknown): Promise<void>;
}

const backoff = [500, 1000, 2000];
const terminal = new Set<DisconnectReason>([
  DisconnectReason.DUPLICATE_IDENTITY, DisconnectReason.PARTICIPANT_REMOVED,
  DisconnectReason.ROOM_DELETED, DisconnectReason.ROOM_CLOSED, DisconnectReason.CLIENT_INITIATED,
]);

/** One publisher or viewer scoped to one grant. A retired room cannot
 * publish, deliver a track, or schedule a retry in its successor. */
export class ScreenRoomConnection {
  room: Room | null = null;
  private epoch = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private retries = 0;
  private connectedAt = 0;

  constructor(private options: ConnectionOptions) {}

  async open(): Promise<void> {
    const generation = ++this.epoch;
    const current = () => this.epoch === generation;
    let grant: ScreenToken;
    try {
      grant = await this.options.token();
    } catch (error) {
      if (!current()) return;
      // Tauri exposes API transport and HTTP failures as text. Retry only a
      // transient recheck; an explicit access failure releases the capture.
      const message = error instanceof Error ? error.message : String(error);
      if (this.retries && (/^could not reach /i.test(message) || /\(HTTP 5\d\d\)$/.test(message))) this.retry();
      else await this.options.failed(error);
      return;
    }
    if (!current()) return;
    let room: Room | null = null;
    try {
      room = this.options.newRoom();
      this.room = room;
      room.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        if (!current()) return;
        if (reason !== undefined && terminal.has(reason)) {
          void this.options.failed(new Error("Screen sharing access ended."));
        } else {
          this.retry();
        }
      });
      this.options.listen(room, current);
      await room.connect(grant.url, grant.token, { autoSubscribe: false });
      if (current()) await this.options.connected(room, current);
      if (current()) this.connectedAt = Date.now();
    } catch (error) {
      if (current()) {
        if (this.retries > 0 && !(error instanceof ScreenPermissionsError)) this.retry();
        else await this.options.failed(error);
      }
    } finally {
      if (!current() && room) await room.disconnect(false).catch(() => undefined);
    }
  }

  private retry() {
    if (this.connectedAt && Date.now() - this.connectedAt > 20_000) this.retries = 0;
    this.connectedAt = 0;
    if (this.retries >= backoff.length) {
      void this.options.failed(new Error("Screen sharing was disconnected. Try again."));
      return;
    }
    const retiring = this.close();
    const generation = this.epoch;
    this.options.interrupted();
    this.timer = setTimeout(async () => {
      await retiring;
      if (generation === this.epoch) await this.open();
    }, backoff[this.retries++]);
  }

  async close(): Promise<void> {
    ++this.epoch;
    clearTimeout(this.timer);
    const room = this.room;
    this.room = null;
    if (room) await room.disconnect(false).catch(() => undefined);
  }
}
