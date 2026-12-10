import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as Alert from "@radix-ui/react-alert-dialog";
import { api, onLiveAudioChanged, onReadingHotkey, request, type LiveAudioStatus, type NarrationVoice, type OverlayHotkeys, type ReadingHotkey } from "./api";
import { spokenAnswerText } from "./spokenAnswerText";
import { NarrationVoicePicker } from "./NarrationVoicePicker";
import { prettyKey } from "./hotkeys";
import { announceOverlayMenu, onOtherOverlayMenu, useOverlayPopover } from "./overlayPopover";
import type { QuestionView, SessionView } from "./session";
import { Banner, Button, Switch, Tooltip } from "./ui";
import { Icon } from "./ui/Icon";
import wearEarbuds from "./assets/wear-earbuds.png";
import screenShareSound from "./assets/screen-share-sound.png";

const unavailable: LiveAudioStatus = {
  isolated: false, reason: "Playback isolation is unavailable for this call. You can continue transcribing the meeting.",
  output_id: null,
};

function readyAnswer(question: QuestionView) {
  return !question.speculative && !question.cancelled && question.fast.done && !question.fast.error && !!question.fast.text.trim();
}

interface ReadRequest {
  id: string;
  questionId: string;
  text: string;
  voiceId: string;
}

let lastHotkeyRevision = 0;
function nextHotkeyRevision() {
  lastHotkeyRevision = Math.max(Date.now() * 1000, lastHotkeyRevision + 1);
  return lastHotkeyRevision;
}

/** The overlay owns one reader per host session. Closing the audio menu leaves it running. */
export function useLiveAnswerReading(sessionId: string | null, session: SessionView, menuOpen: boolean) {
  const [status, setStatus] = useState<LiveAudioStatus | null>(null);
  const [consent, setConsent] = useState<{ output: string | null } | null>(null);
  const enabled = consent !== null;
  const [voices, setVoices] = useState<NarrationVoice[] | null>(null);
  const [cloudVoices, setCloudVoices] = useState<NarrationVoice[]>([]);
  const catalog = useMemo(() => {
    if (voices === null && !cloudVoices.length) return null;
    const merged = new Map<string, NarrationVoice>();
    for (const item of [...(voices ?? []), ...cloudVoices]) {
      if (!merged.has(item.id)) merged.set(item.id, item);
    }
    return [...merged.values()];
  }, [voices, cloudVoices]);
  const [chosenVoice, setChosenVoice] = useState("");
  const [rate, setRate] = useState(1);
  const rateRef = useRef(1);
  const [pausedId, setPausedId] = useState<string | null>(null);
  const pause = useRef<string | null>(null);
  const nativeId = useRef<string | null>(null);
  const deferredStart = useRef<(() => void) | null>(null);
  const revision = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [queue, setQueue] = useState<ReadRequest[]>([]);
  const seen = useRef(new Set<string>());
  const readVersion = useRef(0);
  const stopping = useRef<Promise<void> | null>(null);
  const disable = useCallback(() => { setQueue([]); setConsent(null); }, []);

  const applyStatus = useCallback((next: LiveAudioStatus | null) => {
    setStatus(next ?? unavailable);
  }, []);
  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      clearTimeout(retry);
      const version = ++readVersion.current;
      const next = await api.liveAudioStatus(sessionId).catch(() => null);
      if (!active || version !== readVersion.current) return;
      applyStatus(next);
      // The overlay can receive the connection before native call binding has finished.
      if (!next) retry = setTimeout(refresh, 1000);
    };
    const off = onLiveAudioChanged(refresh);
    void off.then(refresh, refresh);
    return () => { active = false; clearTimeout(retry); readVersion.current++; void off.then(unlisten => unlisten()).catch(() => {}); };
  }, [sessionId, applyStatus]);

  useEffect(() => {
    if ((!menuOpen && !enabled) || voices !== null || !sessionId) return;
    let active = true;
    void api.liveNarrationVoices().then(list => { if (active) setVoices(list ?? []); },
      () => { if (active) setVoices([]); });
    return () => { active = false; };
  }, [menuOpen, enabled, voices, sessionId]);
  useEffect(() => {
    if (!menuOpen || !sessionId) return;
    let active = true;
    void request<{ voices: NarrationVoice[] }>("GET", "/narration/voices").then(result => {
      if (active && Array.isArray(result?.voices)) setCloudVoices(result.voices.map(item => ({ ...item, source: "cloud" })));
    }).catch(() => {});
    return () => { active = false; };
  }, [menuOpen, sessionId]);

  const language = session.spokenLanguage?.toLowerCase();
  const defaultVoice = useMemo(() => {
    const local = voices?.filter(item => item.source !== "cloud");
    return local?.find(item => item.language.toLowerCase() === language)
      ?? local?.find(item => item.language.toLowerCase().split("-")[0] === language?.split("-")[0])
      ?? local?.[0];
  }, [voices, language]);
  const voice = catalog?.find(item => item.id === chosenVoice) ?? defaultVoice;
  const playbackOutput = consent?.output && status?.isolated && status.output_id === consent.output && voice
    ? consent.output : null;
  // When no endpoint was visible at confirmation, only a positively identified
  // headset may bind automatically. A new default speaker cannot inherit consent.
  useEffect(() => {
    if (!consent || consent.output) return;
    let active = true;
    void api.voiceDevices().then(devices => {
      if (!active) return;
      const device = devices.find(item => item.call && item.private && (!status?.output_id || item.id === status.output_id));
      if (!device) return;
      setConsent(previous => previous === consent ? { output: device.id } : previous);
    }).catch(() => {});
    return () => { active = false; };
  }, [consent, status?.output_id]);
  useLayoutEffect(() => {
    if (!playbackOutput || !sessionId) return;
    let active = true;
    void api.setReadingHotkeys(sessionId, true, nextHotkeyRevision()).catch(reason => {
      if (active) setError("Could not register the read-aloud shortcuts. " + String(reason));
    });
    return () => {
      active = false;
      void api.setReadingHotkeys(sessionId, false, nextHotkeyRevision()).catch(() => {});
    };
  }, [playbackOutput, sessionId]);

  // Record completions even with reading off. A duplicate answer.done, a resumed socket or
  // a later expert pass cannot enqueue this primary again. Delayed chunks must repair any
  // sequence gap before an answer becomes eligible.
  useLayoutEffect(() => {
    const additions: ReadRequest[] = [];
    for (const question of session.questions) {
      if (seen.current.has(question.id) || !readyAnswer(question)) continue;
      if (enabled && !voice) continue;
      seen.current.add(question.id);
      if (!enabled || !voice) continue;
      const text = spokenAnswerText(question.fast.text);
      if (text) additions.push({ id: crypto.randomUUID(), questionId: question.id, text, voiceId: voice.id });
    }
    if (additions.length) setQueue(previous => [...previous, ...additions]);
  }, [session.questions, enabled, voice]);

  // Keep unstarted reads during a temporary route change. Native playback stops
  // immediately on losing the endpoint and an interrupted request is retired below.
  useLayoutEffect(() => {
    setQueue(previous => {
      if (!previous.length) return previous;
      if (!enabled) return [];
      return previous.some(item => session.cancelledIds[item.questionId])
        ? previous.filter(item => !session.cancelledIds[item.questionId]) : previous;
    });
  }, [enabled, session.cancelledIds]);

  const current = playbackOutput && queue[0] && !session.cancelledIds[queue[0].questionId] ? queue[0] : null;
  useLayoutEffect(() => {
    if (!sessionId || !current || !playbackOutput) return;
    let retired = false;
    let playback: Promise<void> | null = null;
    const { text, voiceId, id } = current;
    const start = () => {
      if (retired) return;
      if (pause.current === id) { deferredStart.current = start; return; }
      deferredStart.current = null;
      nativeId.current = id;
      setError(null);
      playback = api.speakLiveAnswer(sessionId, text, voiceId, rateRef.current, id, playbackOutput);
      void playback.then(() => {
        if (retired) return;
        playback = null;
        setQueue(previous => previous.filter(item => item.id !== id));
      }, reason => {
        if (retired) return;
        playback = null;
        setQueue(previous => previous.filter(item => item.id !== id));
        setError(String(reason) || "Could not read this answer on the selected output.");
      });
    };
    // Acknowledging Stop also registers the old request ID with the native player. Even
    // if IPC reordered its original speak, that request can no longer interrupt a replay.
    if (stopping.current) void stopping.current.then(start);
    else start();
    return () => {
      retired = true;
      deferredStart.current = null;
      nativeId.current = null;
      if (!playback) return;
      setQueue(previous => previous[0]?.id === id ? previous.slice(1) : previous);
      const ended = playback;
      const stopped = api.stopLiveAnswer(sessionId, id).catch(() => ended.catch(() => {}));
      stopping.current = stopped;
      void stopped.then(() => { if (stopping.current === stopped) stopping.current = null; });
    };
  }, [sessionId, current, playbackOutput]);

  const latest = useMemo(() => {
    for (let index = session.questions.length - 1; index >= 0; index--) {
      if (readyAnswer(session.questions[index])) return session.questions[index];
    }
  }, [session.questions]);
  const replay = () => {
    if (!playbackOutput || !latest || !voice) return;
    const text = spokenAnswerText(latest.fast.text);
    if (!text) return;
    setError(null);
    setQueue([{ id: crypto.randomUUID(), questionId: latest.id, voiceId: voice.id, text }]);
  };
  const sendControl = () => {
    if (!current || !sessionId || nativeId.current !== current.id) return;
    const change = ++revision.current;
    void api.controlLiveAnswer(sessionId, current.id, pause.current === current.id, rateRef.current, change).catch(reason => {
      if (nativeId.current === current.id && revision.current === change) {
        setQueue(previous => previous.filter(item => item.id !== current.id));
        setError(String(reason));
      }
    });
  };
  const changeRate = (value: number) => {
    const speed = Math.max(0.5, Math.min(2, Math.round(value * 10) / 10));
    if (!Number.isFinite(speed) || speed === rateRef.current) return;
    rateRef.current = speed;
    setRate(speed);
    sendControl();
  };
  const stopContinue = () => {
    if (!current) return;
    pause.current = pause.current === current.id ? null : current.id;
    setPausedId(pause.current);
    if (deferredStart.current && !pause.current) deferredStart.current();
    else sendControl();
  };
  const shortcut = useRef<(action: ReadingHotkey) => void>(() => {});
  useLayoutEffect(() => {
    shortcut.current = action => {
      if (!playbackOutput) return;
      if (action === "read_speed_down") changeRate(rateRef.current - 0.1);
      else if (action === "read_speed_up") changeRate(rateRef.current + 0.1);
      else if (action === "read_stop_continue") stopContinue();
      else if (action === "read_replay") replay();
    };
  });
  useEffect(() => {
    let active = true;
    const off = onReadingHotkey(action => { if (active) shortcut.current(action); });
    return () => { active = false; void off.then(unlisten => unlisten()).catch(() => {}); };
  }, []);
  const enableOnOutput = (output: string | null) => {
    if (!sessionId) return;
    setError(null);
    setConsent({ output });
  };
  return { enabled, playbackOutput, disable, enableOnOutput, voices: catalog, voice, chosenVoice, defaultVoice, chooseVoice: setChosenVoice, rate, changeRate,
    stopContinue, hasCurrent: !!current, paused: !!current && current.id === pausedId, replay, hasAnswer: !!latest && !!playbackOutput, status, error };
}

export function LiveAnswerReading({ session, hotkeys }: { session: SessionView; hotkeys: OverlayHotkeys }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<{ output: string | null } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const reader = useLiveAnswerReading(session.sessionId, session, open);
  const { status } = reader;
  const close = useCallback(() => setOpen(false), []);
  const position = useOverlayPopover(open && !confirmation, close, trigger, panel);
  useEffect(() => {
    if (trigger.current) return onOtherOverlayMenu(trigger.current, close);
  }, [close]);
  useLayoutEffect(() => {
    if (open && trigger.current) {
      announceOverlayMenu(trigger.current);
      panel.current?.focus({ preventScroll: true });
    }
  }, [open]);
  const dismiss = useCallback(() => setConfirmation(null), []);
  useLayoutEffect(() => {
    if (confirmation && (!open || (confirmation.output && status?.output_id && status.output_id !== confirmation.output))) dismiss();
  }, [confirmation, status?.output_id, open, dismiss]);
  const confirm = () => {
    if (!confirmation || !session.sessionId) return;
    reader.enableOnOutput(confirmation.output);
    dismiss();
  };
  const toggle = (on: boolean) => {
    if (on) setConfirmation({ output: status?.output_id ?? null });
    else reader.disable();
  };
  const hint = !reader.enabled ? "Hear new answers in your earbuds."
    : !status ? "Checking your audio output…"
    : !status.isolated && status.output_id ? "Waiting for private playback. Reading will resume automatically on your earbuds."
    : !status.isolated || !status.output_id ? status.reason || unavailable.reason
    : reader.voices === null ? "Loading device voices…"
    : !reader.voice ? reader.voices.length ? "Choose a voice to read answers aloud." : "Install a device voice to read answers aloud."
    : !reader.playbackOutput ? "Waiting for the earbuds you confirmed. Reconnect them to resume reading." : undefined;
  const shortcutHint = (label: string, action: ReadingHotkey) =>
    [label, prettyKey(hotkeys[action] || "")].filter(Boolean).join(" · ");
  const slowerKey = prettyKey(hotkeys.read_speed_down || "");
  const fasterKey = prettyKey(hotkeys.read_speed_up || "");
  const speedHints = [slowerKey && `Slower ${slowerKey}`, fasterKey && `Faster ${fasterKey}`].filter(Boolean).join(" · ");
  const stopLabel = reader.paused ? "Continue" : "Stop";
  return <>
    <Button ref={trigger} size="sm" className="ov-reading-trigger" aria-label="Reading aloud" title="Reading aloud"
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} aria-describedby={id + "-state"}
      onClick={() => setOpen(value => !value)} icon={<Icon name="headphones" size={15} />}>
      <span className="ov-reading-trigger-text">Reading aloud</span><span aria-hidden="true" className={reader.enabled ? "ov-reading-dot is-on" : "ov-reading-dot"} />
    </Button>
    <span id={id + "-state"} className="ui-visually-hidden">Read-aloud is {reader.enabled ? "on" : "off"}.</span>
    {open && createPortal(<div id={id} ref={panel} className="ov-menu ov-reading-menu" role="dialog" aria-label="Reading aloud" tabIndex={-1} style={position}>
      <div className="ov-reading-settings">
        <Switch label="Read answers aloud" checked={reader.enabled} disabled={!session.sessionId} onChange={toggle} hint={hint} />
        <div className="ov-reading-speed">
          <label htmlFor={id + "-speed"}>Reading speed <span>{reader.rate}×</span></label>
          <Tooltip content={speedHints || "Use the arrow keys to adjust speed."}>
            <input id={id + "-speed"} type="range" min="0.5" max="2" step="0.1" value={reader.rate}
              aria-valuetext={reader.rate + " times normal speed"} onChange={e => reader.changeRate(Number(e.target.value))} />
          </Tooltip>
          <div className="ov-reading-ends" aria-hidden="true"><span>Slower</span><span>Faster</span></div>
        </div>
        <NarrationVoicePicker voices={reader.voices} choice={reader.chosenVoice} defaultVoice={reader.defaultVoice} choose={reader.chooseVoice} />
        {reader.error && <Banner tone="danger">{reader.error}</Banner>}
      </div>
      {reader.enabled && <div className="ov-reading-actions" role="group" aria-label="Answer playback">
        <Tooltip content={shortcutHint(reader.paused ? "Continue this answer" : "Stop reading", "read_stop_continue")}>
          <Button size="sm" variant="ghost" icon={<Icon name={reader.paused ? "play" : "stop"} size={15} />}
            onClick={reader.stopContinue} disabled={!reader.hasCurrent}>{stopLabel}</Button>
        </Tooltip>
        <Tooltip content={shortcutHint("Replay the latest answer", "read_replay")}>
          <Button size="sm" variant="ghost" icon={<Icon name="replay" size={15} />}
            onClick={reader.replay} disabled={!reader.hasAnswer}>Replay</Button>
        </Tooltip>
      </div>}
    </div>, document.body)}
    <Alert.Root open={!!confirmation} onOpenChange={value => { if (!value) dismiss(); }}>
      <Alert.Portal>
        <Alert.Overlay className="ui-scrim" />
        <Alert.Content className="ui-dialog ui-confirm ov-earbud-dialog" onCloseAutoFocus={event => {
          event.preventDefault();
          (panel.current?.querySelector<HTMLButtonElement>('[role="switch"]:enabled') ?? trigger.current)?.focus({ preventScroll: true });
        }}>
          <Alert.Title className="ui-dialog-title">Keep answers private</Alert.Title>
          <Alert.Description asChild>
            <div className="ov-earbud-guide">
              <figure>
                <img src={wearEarbuds} width="40" height="40" alt="" />
                <figcaption><strong>Wear earbuds</strong><span>Keep answers out of your mic.</span></figcaption>
              </figure>
              <figure>
                <img src={screenShareSound} width="40" height="40" alt="" />
                <figcaption><strong>Sharing your screen?</strong><span>Turn off “Share sound”.</span></figcaption>
              </figure>
            </div>
          </Alert.Description>
          <div className="ui-dialog-foot">
            <Alert.Cancel asChild><Button size="sm" variant="ghost">Cancel</Button></Alert.Cancel>
            <Button size="sm" variant="primary" onClick={() => void confirm()}>Start reading</Button>
          </div>
        </Alert.Content>
      </Alert.Portal>
    </Alert.Root>
  </>;
}
