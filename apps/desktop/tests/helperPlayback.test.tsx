import { afterEach, expect, it, vi } from "vitest";
import { openHelperMixer } from "../src/helperPlayback";
import { ipc } from "./ipc";

afterEach(() => vi.unstubAllGlobals());

it("keeps a silent decoder pulling each allowed WebRTC track until mute or close", async () => {
  ipc.handle("open_helper_audio", () => "stream-id");
  ipc.handle("close_helper_audio", () => undefined);
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const createMediaStreamSource = vi.fn(() => source);
  vi.stubGlobal("AudioContext", class {
    audioWorklet = { addModule: async () => {} };
    destination = {};
    createMediaStreamSource = createMediaStreamSource;
    resume = async () => {};
    close = async () => {};
  });
  vi.stubGlobal("AudioWorkletNode", class { port = {}; connect() {} });
  vi.stubGlobal("MediaStream", class { constructor(readonly tracks: MediaStreamTrack[]) {} });
  class Decoder {
    muted = false;
    volume = 1;
    stream: MediaStream | null = null;
    play = vi.fn(async () => {});
    pause = vi.fn();
    constructor() { decoders.push(this); }
    set srcObject(stream: MediaStream | null) {
      if (stream) {
        expect(this.muted).toBe(true);
        expect(this.volume).toBe(0);
      }
      this.stream = stream;
    }
  }
  const decoders: Decoder[] = [];
  vi.stubGlobal("Audio", Decoder);

  const mixer = await openHelperMixer("call", "earbuds", vi.fn());
  const track = {} as MediaStreamTrack;
  mixer.hear(track, true);
  mixer.hear(track, true);
  expect(decoders).toHaveLength(1);
  expect(decoders[0].play).toHaveBeenCalledOnce();
  expect(createMediaStreamSource).toHaveBeenCalledWith(decoders[0].stream);
  mixer.hear(track, false);
  expect(decoders[0].pause).toHaveBeenCalledOnce();
  expect(decoders[0].stream).toBeNull();
  mixer.hear(track, true);
  mixer.close();
  expect(decoders[1].pause).toHaveBeenCalledOnce();
  expect(decoders[1].stream).toBeNull();
  expect(source.disconnect).toHaveBeenCalledTimes(2);
});
