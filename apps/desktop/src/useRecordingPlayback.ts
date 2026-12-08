import { useEffect, useRef, useState, type RefObject } from "react";

type Notice = "loading" | "sound" | "stalled" | "error" | null;
const CLOCK_STALL_MS = 2500;
const DATA_STALL_MS = 10000;

export function useRecordingPlayback(media: RefObject<HTMLMediaElement | null>, src: string, hasVideo: boolean) {
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [paused, setPaused] = useState(true);
  const [notice, setNotice] = useState<Notice>(null);
  const wantsPlayback = useRef(true);
  const actions = useRef<{ toggle(): void; retry(): void; retrySound(): void } | null>(null);

  useEffect(() => {
    const el = media.current;
    if (!el) return;
    let active = true;
    let silencedForRecovery = false;
    let seekAfterLoad: number | null = null;
    let clockAt = el.currentTime;
    let observedAt = performance.now();
    let awaitingData = false;
    const normalNotice = () => setNotice(silencedForRecovery ? "sound" : null);
    const resetObservation = () => { clockAt = el.currentTime; observedAt = performance.now(); };
    const start = () => {
      wantsPlayback.current = true;
      resetObservation();
      if (!silencedForRecovery && el.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) setNotice("loading");
      const attempt = el.play();
      void attempt?.catch((e: unknown) => {
        if (!active || (e instanceof DOMException && e.name === "AbortError")) return;
        setPaused(el.paused);
        if (e instanceof DOMException && e.name === "NotAllowedError") normalNotice();
        else setNotice("error");
      });
    };
    const started = () => { wantsPlayback.current = true; setPaused(false); resetObservation(); normalNotice(); };
    const pausedOrEnded = () => {
      wantsPlayback.current = false; setPaused(true); awaitingData = false; resetObservation();
      if (!el.error) normalNotice();
    };
    const clockChanged = () => {
      setTime(el.currentTime || 0);
      if (Math.abs(el.currentTime - clockAt) > 0.035) {
        awaitingData = false; resetObservation(); normalNotice();
      }
    };
    const metadata = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
      if (seekAfterLoad !== null && el.readyState >= HTMLMediaElement.HAVE_METADATA) {
        const target = seekAfterLoad;
        seekAfterLoad = null;
        if (target > 0) el.currentTime = Math.min(target, Number.isFinite(el.duration) ? el.duration : target);
      }
    };
    const seeking = () => { awaitingData = false; resetObservation(); };
    const waiting = () => { if (!el.paused && !el.ended) awaitingData = true; };
    const volumeChanged = () => {
      if (!el.muted && silencedForRecovery) {
        silencedForRecovery = false; resetObservation(); normalNotice();
      }
    };
    const failed = () => setNotice("error");
    const lifecycle = new AbortController();
    const handlers = { play: started, pause: pausedOrEnded, ended: pausedOrEnded, timeupdate: clockChanged,
      loadedmetadata: metadata, durationchange: metadata, seeking, seeked: seeking, waiting, stalled: waiting,
      volumechange: volumeChanged, error: failed };
    for (const [event, handler] of Object.entries(handlers)) el.addEventListener(event, handler, { signal: lifecycle.signal });
    document.addEventListener("visibilitychange", resetObservation, { signal: lifecycle.signal });

    const timer = window.setInterval(() => {
      if (el.paused || el.ended || el.seeking || el.error || document.hidden) { resetObservation(); return; }
      if (Math.abs(el.currentTime - clockAt) > 0.035) { clockChanged(); return; }
      const stillFor = performance.now() - observedAt;
      if (stillFor < 750) return;
      // A Windows audio output can leave the media clock frozen at 20 ms even when
      // readyState is HAVE_ENOUGH_DATA. Check the bytes at the playhead before switching clocks.
      let ahead = 0;
      for (let i = 0; i < el.buffered.length; i++) {
        if (el.buffered.start(i) <= el.currentTime + 0.05 && el.buffered.end(i) >= el.currentTime) {
          ahead = el.buffered.end(i) - el.currentTime; break;
        }
      }
      const buffered = el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && ahead >= 0.3;
      if (!buffered) {
        if (stillFor >= DATA_STALL_MS) setNotice("stalled");
        else if (awaitingData || el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) setNotice("loading");
        return;
      }
      if (stillFor < CLOCK_STALL_MS) return;
      if (hasVideo && !el.muted && el.volume > 0) {
        silencedForRecovery = true;
        el.muted = true;
        setNotice("sound");
        start();
      } else if (stillFor >= DATA_STALL_MS) setNotice("stalled");
    }, 350);

    actions.current = {
      toggle() { if (el.paused || el.ended) start(); else el.pause(); },
      retry() {
        seekAfterLoad = el.ended ? 0 : el.currentTime;
        setNotice("loading"); el.load(); start();
      },
      retrySound() {
        silencedForRecovery = false; el.muted = false;
        resetObservation(); normalNotice();
        if (!el.paused) start();
      },
    };
    metadata();
    setTime(el.currentTime || 0);
    setPaused(el.paused || el.ended);
    if (!el.paused) started();
    else if (wantsPlayback.current && !el.ended) start();
    return () => {
      active = false; actions.current = null;
      lifecycle.abort(); window.clearInterval(timer);
      if (!el.paused) el.pause();
    };
  }, [media, src, hasVideo]);

  return { time, duration, paused, notice, toggle: () => actions.current?.toggle(),
    retry: () => actions.current?.retry(), retrySound: () => actions.current?.retrySound() };
}
