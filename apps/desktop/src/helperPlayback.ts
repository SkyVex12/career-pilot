import { invoke } from "@tauri-apps/api/core";
import workletUrl from "./helperPcm.worklet.js?worker&url";

export interface HelperMixer {
  hear(track: MediaStreamTrack, on: boolean): void;
  close(): void;
}

/** A silent graph receives LiveKit tracks. Only the native process renders the mix. */
export async function openHelperMixer(sessionId: string, outputId: string, failed: () => void): Promise<HelperMixer> {
  const context = new AudioContext({ sampleRate: 24_000 });
  const sources = new Map<MediaStreamTrack, { node: MediaStreamAudioSourceNode; decoder: HTMLAudioElement }>();
  let streamId: string | null = null;
  let closed = false;
  const remove = (track: MediaStreamTrack) => {
    const binding = sources.get(track);
    if (!binding) return;
    sources.delete(track);
    binding.node.disconnect();
    binding.decoder.pause();
    binding.decoder.srcObject = null;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const track of sources.keys()) remove(track);
    void context.close().catch(() => {});
    if (streamId) void invoke("close_helper_audio", { streamId }).catch(() => {});
  };
  try {
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "coruby-helper-pcm", {
      channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
    });
    node.connect(context.destination);
    await context.resume();
    streamId = await invoke<string>("open_helper_audio", { sessionId, outputId });
    let sending = false;
    node.port.onmessage = ({ data }: MessageEvent<Int16Array>) => {
      if (closed || !sources.size || sending) return;
      sending = true;
      void invoke("helper_audio_chunk", new Uint8Array(data.buffer as ArrayBuffer), {
        headers: { "x-helper-stream": streamId! },
      }).catch(() => { if (!closed) { close(); failed(); } })
        .finally(() => { sending = false; });
    };
    node.onprocessorerror = () => { if (!closed) { close(); failed(); } };
    return {
      hear(track, on) {
        if (closed) return;
        if (!on) remove(track);
        else if (!sources.has(track)) {
          // Chromium's remote WebRTC receiver can deliver silent Web Audio samples
          // until a media element pulls decoded audio. Keep this private element
          // inaudible from creation; LiveKit never receives a handle that it can unmute.
          const stream = new MediaStream([track]);
          const source = context.createMediaStreamSource(stream);
          const decoder = new Audio();
          decoder.muted = true;
          decoder.volume = 0;
          decoder.srcObject = stream;
          source.connect(node);
          sources.set(track, { node: source, decoder });
          void decoder.play().catch(() => {
            if (sources.get(track)?.decoder === decoder) { close(); failed(); }
          });
        }
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
