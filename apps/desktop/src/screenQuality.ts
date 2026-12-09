import { Track, type LocalTrack, type TrackPublishOptions } from "livekit-client";
import { nativeShares } from "./nativeScreen";

export const SCREEN_QUALITIES = {
  "720p": { width: 1280, height: 720, bitrate: 3_000_000 },
  "1080p": { width: 1920, height: 1080, bitrate: 5_000_000 },
  "1440p": { width: 2560, height: 1440, bitrate: 10_000_000 },
  "2160p": { width: 3840, height: 2160, bitrate: 18_000_000 },
} as const;
export type ScreenQuality = keyof typeof SCREEN_QUALITIES;
export const ENCODING = {
  watch: { maxBitrate: 5_000_000, maxFramerate: 30, degradation: "maintain-resolution" },
  control: { maxBitrate: 8_000_000, maxFramerate: 60, degradation: "balanced" },
} as const;

export const SCREEN_CODEC = "h264";
export const screenPublishOptions: TrackPublishOptions = {
  source: Track.Source.ScreenShare,
  videoCodec: SCREEN_CODEC, simulcast: false,
  screenShareEncoding: { maxBitrate: ENCODING.watch.maxBitrate, maxFramerate: ENCODING.watch.maxFramerate },
  degradationPreference: ENCODING.watch.degradation,
};

interface Tier { height: number; fps: number; bitrate: number }
function tierFor(quality: ScreenQuality, control: boolean, level: number, motion: boolean, isNative: boolean): Tier {
  const { height, bitrate } = SCREEN_QUALITIES[quality];
  if (level >= 2) return { height: 720, fps: 15, bitrate: 1_500_000 };
  if (level === 1) return motion
    ? { height: 720, fps: 24, bitrate: 3_000_000 }
    : { height, fps: 15, bitrate: Math.min(bitrate, 3_000_000) };
  return { height, fps: control && !isNative ? 60 : 30, bitrate: bitrate * (control ? 1.6 : 1) };
}

/** All counters, capture constraints and caps here belong to exactly one publication. */
export class ScreenSenderQuality {
  private timer?: ReturnType<typeof setInterval>;
  private ceiling: ScreenQuality = "1080p";
  private control = false;
  private level = 0;
  private motion = false;
  private bad = 0;
  private healthy = 0;
  private applied = tierFor("1080p", false, 0, false, true);
  private previous?: RTCOutboundRtpStreamStats;
  private busy = false;
  private closed = false;
  private resumed = false;
  private epoch = 0;
  private queue = Promise.resolve();

  constructor(private track: LocalTrack) {}

  start(): void {
    if (this.resumed) {
      this.resumed = false;
      void this.configure(this.ceiling, this.control).catch(() => undefined);
    }
    if (this.closed || this.timer || !this.track.sender?.getStats) return;
    this.timer = setInterval(() => void this.sample(), 1000);
  }

  stop(): void {
    this.closed = true;
    this.suspend();
  }

  suspend(): void {
    ++this.epoch;
    clearInterval(this.timer);
    this.timer = undefined;
    this.previous = undefined;
    this.bad = this.healthy = 0;
    this.resumed = true;
  }

  configure(ceiling: ScreenQuality, control: boolean): Promise<void> {
    return this.schedule(async () => {
      await this.apply(ceiling, control, this.level);
      this.ceiling = ceiling;
      this.control = control;
    });
  }

  private schedule(work: () => Promise<void>): Promise<void> {
    const task = this.queue.then(() => this.closed ? undefined : work());
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async apply(ceiling: ScreenQuality, control: boolean, level: number) {
    const media = this.track.mediaStreamTrack;
    const native = nativeShares.get(media);
    const tier = tierFor(ceiling, control, level, this.motion, !!native);
    const cadenceChanged = this.applied.fps !== tier.fps;
    if (tier.height !== this.applied.height || cadenceChanged) {
      if (native?.setQuality) {
        if (cadenceChanged) await native.setQuality(tier.height, tier.fps);
        else await native.setQuality(tier.height);
      } else if (media.applyConstraints) {
        const width = Math.floor(tier.height * 16 / 9);
        await media.applyConstraints({
          height: { ideal: tier.height, max: tier.height }, width: { ideal: width, max: width },
          frameRate: { ideal: tier.fps, max: tier.fps },
        });
      }
    }
    if (this.closed) return;
    this.applied = tier;
    const sender = this.track.sender;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      for (const encoding of params.encodings) {
        encoding.maxBitrate = tier.bitrate;
        encoding.maxFramerate = tier.fps;
      }
      params.degradationPreference = control || (level > 0 && this.motion) ? "balanced" : "maintain-resolution";
      await sender.setParameters(params);
    } catch { /* A WebView can reject dynamic RTP caps; capture constraints still bound the work. */ }
  }

  private async sample() {
    if (this.closed || this.busy) return;
    this.busy = true;
    const epoch = this.epoch;
    try {
      const report = await this.track.sender?.getStats();
      if (this.epoch !== epoch || this.closed || !report) return;
      const all: RTCStats[] = [];
      report.forEach(stat => all.push(stat));
      const out = all.find(stat => stat.type === "outbound-rtp" &&
        (stat as RTCOutboundRtpStreamStats).kind === "video") as RTCOutboundRtpStreamStats | undefined;
      const prev = this.previous;
      this.previous = out;
      if (!out || !prev || out.id !== prev.id || out.ssrc !== prev.ssrc || out.timestamp <= prev.timestamp) return;
      const frames = (out.framesEncoded ?? 0) - (prev.framesEncoded ?? 0);
      const encodeMs = frames > 0 ? 1000 * ((out.totalEncodeTime ?? 0) - (prev.totalEncodeTime ?? 0)) / frames : 0;
      const reason = out.qualityLimitationReason;
      const native = nativeShares.get(this.track.mediaStreamTrack);
      const timing = native?.timing;
      const frameBudget = 1000 / this.applied.fps;
      const captureBehind = frames > 0 && !!timing &&
        (timing.captureMs + timing.decodeDrawMs > frameBudget || timing.frameAgeMs > 2 * frameBudget);
      const pressure = reason === "cpu" || reason === "bandwidth" || encodeMs > frameBudget || captureBehind;
      const transport = report.get(out.transportId ?? "") as RTCTransportStats | undefined;
      const route = transport?.selectedCandidatePairId ? report.get(transport.selectedCandidatePairId) as RTCIceCandidatePairStats : undefined;
      const higher = tierFor(this.ceiling, this.control, Math.max(0, this.level - 1), this.motion, !!native);
      const hasHeadroom = route?.availableOutgoingBitrate === undefined || route.availableOutgoingBitrate >= higher.bitrate * 1.15;
      this.bad = pressure ? this.bad + 1 : 0;
      this.healthy = !pressure && frames > 0 && hasHeadroom ? this.healthy + 1 : 0;
      const next = this.bad >= 3 ? Math.min(2, this.level + 1)
        : this.healthy >= 20 ? Math.max(0, this.level - 1) : this.level;
      if (next === this.level) return;
      if (this.level === 0) this.motion = reason === "bandwidth" && 1000 * frames / (out.timestamp - prev.timestamp) >= 23;
      this.bad = this.healthy = 0;
      await this.schedule(async () => {
        await this.apply(this.ceiling, this.control, next);
        this.level = next;
      });
    } catch { /* Receiver and capture support vary; keep sending at the last accepted tier. */ }
    finally { this.busy = false; }
  }
}
