// Half-duplex practice: playback is stopped before microphone-only recording begins.
// No desktop loopback or call capture is used here.
import { api, inTauri } from "./api";

export class PracticeAudio {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private player: HTMLAudioElement | null = null;
  private url: string | null = null;
  private utterance: SpeechSynthesisUtterance | null = null;
  private monitor: AudioContext | null = null;
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private cancelFinish: (() => void) | null = null;
  private chunks: Blob[] = [];
  private generation = 0;
  private size = 0;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  onPlaybackEnd: () => void = () => {};
  onAnswerEnd: () => void = () => {};
  onInterrupted: (reason: string) => void = () => {};
  stopPlayback() {
    this.generation++;
    if (this.player) {
      this.player.onended = null;
      this.player.onerror = null;
      this.player.pause();
      this.player = null;
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    if (this.utterance) {
      this.utterance.onend = null;
      this.utterance.onerror = null;
      this.utterance = null;
      window.speechSynthesis.cancel();
    }
  }
  private async canOpenMedia() {
    const generation = this.generation;
    const beforeLaunch = launchVersion;
    const captureIdle = !inTauri || (!launches && await api.liveStatus().then(status => status?.captures_audio === false, () => false));
    if (this.generation !== generation) return false;
    if (launches || beforeLaunch !== launchVersion || !captureIdle) {
      throw new CallCaptureActiveError("Replay and practice audio are available when live call capture is idle.");
    }
    return true;
  }
  async speak(base64: string, mime: string) {
    this.stop();
    const generation = this.generation;
    if (!await this.canOpenMedia() || generation !== this.generation) return;
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    this.url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const audio = new Audio(this.url); this.player = audio;
    audio.onended = () => { if (generation === this.generation) { this.stopPlayback(); this.onPlaybackEnd(); } };
    audio.onerror = () => { if (generation === this.generation) { this.stopPlayback(); this.onInterrupted("Question playback stopped. Replay the question to try again."); } };
    try { await audio.play(); } catch (error) { if (generation === this.generation) this.stopPlayback(); throw error; }
  }
  async speakOnDevice(text: string, voice: SpeechSynthesisVoice) {
    this.stop();
    const generation = this.generation;
    if (!await this.canOpenMedia() || generation !== this.generation) return;
    const speech = new SpeechSynthesisUtterance(text);
    this.utterance = speech;
    speech.voice = voice;
    speech.lang = voice.lang;
    speech.onend = () => { if (this.utterance === speech) { this.utterance = null; this.onPlaybackEnd(); } };
    speech.onerror = () => { if (this.utterance === speech) { this.utterance = null; this.onInterrupted("The device voice could not read the question. Try replaying it."); } };
    window.speechSynthesis.speak(speech);
  }
  async start(detectEnd = false) {
    this.stop(); const generation = this.generation;
    if (!await this.canOpenMedia() || generation !== this.generation) return false;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("Microphone recording is unavailable here. Use text instead.");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
    if (generation !== this.generation) { stream.getTracks().forEach(t => t.stop()); return false; }
    this.stream = stream; this.chunks = []; this.size = 0;
    for (const track of stream.getTracks()) track.onended = () => { this.stop(); this.onInterrupted("Microphone disconnected. Your typed answer is preserved."); };
    const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find(t => MediaRecorder.isTypeSupported(t));
    let recorder: MediaRecorder;
    try { recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); } catch (error) { this.release(); throw error; }
    this.recorder = recorder;
    recorder.ondataavailable = e => { this.size += e.data.size; if (this.size > 8 * 1024 * 1024) { this.stop(); this.onInterrupted("Recording reached its size limit. Try a shorter answer or use text."); } else this.chunks.push(e.data); };
    recorder.onerror = () => { this.stop(); this.onInterrupted("Microphone recording failed. Use text or try again."); };
    try { recorder.start(1000); } catch (error) { this.release(); throw error; }
    if (detectEnd) this.watchForSilence(stream);
    this.timeout = setTimeout(() => this.onAnswerEnd(), 300000);
    return true;
  }
  // Wait for sustained speech before a quiet stretch can end the candidate's turn.
  // The explicit finish control also works without a running AudioContext.
  private watchForSilence(stream: MediaStream) {
    if (typeof AudioContext === "undefined") return;
    try {
      const context = new AudioContext();
      this.monitor = context;
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const detector = new AnswerSilenceDetector();
      void context.resume().catch(() => {});
      this.sampleTimer = setInterval(() => {
        if (context.state !== "running") return;
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        if (detector.ended(Math.sqrt(sum / samples.length), performance.now())) {
          this.stopMonitor();
          this.onAnswerEnd();
        }
      }, 100);
    } catch { this.stopMonitor(); }
  }
  private stopMonitor() {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    this.sampleTimer = null;
    if (this.monitor) void this.monitor.close().catch(() => {});
    this.monitor = null;
  }
  async finish(): Promise<Blob | null> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === "inactive") return null;
    if (this.timeout) clearTimeout(this.timeout); this.timeout = null;
    this.stopMonitor();
    return new Promise(resolve => {
      this.cancelFinish = () => resolve(null);
      recorder.onstop = () => {
        this.cancelFinish = null;
        const blob = new Blob(this.chunks, { type: recorder.mimeType });
        this.chunks = [];
        this.release();
        resolve(blob);
      };
      recorder.stop();
    });
  }
  private release() { this.stream?.getTracks().forEach(t => { t.onended = null; t.stop(); }); this.stream = null; this.recorder = null; }
  stop() {
    this.stopPlayback();
    this.stopMonitor();
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = null;
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      this.recorder.onerror = null;
      if (this.recorder.state === "recording") this.recorder.stop();
    }
    this.cancelFinish?.();
    this.cancelFinish = null;
    this.release();
    this.chunks = [];
  }
}

export class AnswerSilenceDetector {
  private voicedSamples = 0;
  private heardSpeech = false;
  private lastVoice = 0;

  ended(rms: number, now: number): boolean {
    if (rms >= 0.015) {
      this.lastVoice = now;
      this.voicedSamples++;
      if (this.voicedSamples >= 3) this.heardSpeech = true;
    } else {
      this.voicedSamples = 0;
    }
    return this.heardSpeech && now - this.lastVoice >= 3000;
  }
}

export function localPracticeVoice(language: string): SpeechSynthesisVoice | undefined {
  if (typeof window === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return;
  const voices = window.speechSynthesis?.getVoices().filter(voice => voice.localService) ?? [];
  const tag = language.toLowerCase();
  return voices.find(voice => voice.lang.toLowerCase() === tag)
    ?? voices.find(voice => voice.lang.toLowerCase().split("-")[0] === tag);
}
export const audioBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(",")[1]); reader.onerror = () => reject(new Error("Could not read microphone recording")); reader.readAsDataURL(blob); });
// Stop History playback and pause any practice room before opening native call capture.
const preCallPauses = new Set<() => void | Promise<void>>();
let launches = 0;
let launchVersion = 0;
export class CallCaptureActiveError extends Error {}
export function registerPracticePause(pause: () => void | Promise<void>) {
  preCallPauses.add(pause);
  return () => { preCallPauses.delete(pause); };
}
export function prepareForRealCall(): Promise<void>;
export function prepareForRealCall<T>(launch: () => Promise<T>): Promise<T>;
export async function prepareForRealCall<T>(launch?: () => Promise<T>): Promise<T | void> {
  launches++;
  launchVersion++;
  try {
    await Promise.all(Array.from(preCallPauses, pause => pause()));
    return await launch?.();
  } finally {
    launches--;
  }
}
