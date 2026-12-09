import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import type { MockInterviewSnapshot } from "./mockInterview";
import { audioBase64, localPracticeVoice, PracticeAudio } from "./practiceAudio";

type Turn = { sessionId: string; questionId: string; text: string; language: string; microphone: boolean; speech: boolean };
type Recording = { request_id: string; content_type: string; audio_base64: string };
type Phase = MockInterviewSnapshot["phase"];

/** The workspace owns both voices even when the floating window has focus. */
export function useMockInterviewAudio(turn: Turn | null, readAloud: boolean,
  onAnswer: (questionId: string, text: string) => void, onError: (message: string | null) => void) {
  const [audio] = useState(() => new PracticeAudio());
  const [phase, setPhase] = useState<Phase>("idle");
  const currentPhase = useRef<Phase>("idle");
  const changePhase = (next: Phase) => { currentPhase.current = next; setPhase(next); };
  const [retryRecording, setRetryRecording] = useState<Recording | null>(null);
  const latest = useRef({ turn, onError, onAnswer });
  latest.current = { turn, onError, onAnswer };
  const epoch = useRef(0);
  const autoListen = useRef(false);
  const presented = useRef("");
  const turnKey = turn ? turn.sessionId + "/" + turn.questionId : "";
  const [voicesRevision, updateVoices] = useState(0);
  useEffect(() => {
    const synth = window.speechSynthesis;
    const update = () => updateVoices(revision => revision + 1);
    synth?.addEventListener("voiceschanged", update);
    synth?.getVoices();
    return () => synth?.removeEventListener("voiceschanged", update);
  }, []);
  const deviceVoice = turn && localPracticeVoice(turn.language);
  const canSpeak = Boolean(turn && (turn.speech || deviceVoice));
  const canRecord = !!turn?.microphone && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
  const valid = (ticket: number, target: Turn) => epoch.current === ticket
    && latest.current.turn?.sessionId === target.sessionId && latest.current.turn?.questionId === target.questionId;

  const stop = () => {
    epoch.current++;
    audio.stop();
    changePhase("idle");
  };
  const stopByUser = () => {
    autoListen.current = false;
    presented.current = turnKey;
    stop();
  };
  const enter = (listen?: boolean) => {
    stop();
    presented.current = "";
    if (listen !== undefined) autoListen.current = listen;
    setRetryRecording(null);
  };
  const record = async () => {
    const target = latest.current.turn;
    if (!target?.microphone || !canRecord || ["opening_mic", "listening", "transcribing"].includes(currentPhase.current)) return;
    presented.current = target.sessionId + "/" + target.questionId;
    stop();
    const ticket = epoch.current;
    onError(null);
    changePhase("opening_mic");
    autoListen.current = true;
    setRetryRecording(null);
    try {
      if (await audio.start(true) && valid(ticket, target)) changePhase("listening");
    } catch (error) {
      if (valid(ticket, target)) {
        autoListen.current = false;
        changePhase("idle");
        onError("Could not open your microphone. Check microphone access or type your answer. " + String(error));
      }
    }
  };
  const speak = async () => {
    const target = latest.current.turn;
    if (!target || !canSpeak) return;
    stop();
    const ticket = epoch.current;
    onError(null);
    changePhase("speaking");
    audio.onPlaybackEnd = () => {
      if (!valid(ticket, target)) return;
      changePhase("idle");
      if (autoListen.current) void record();
    };
    try {
      if (target.speech) {
        try {
          const data = await request<{ audio_base64: string; content_type: string }>("GET",
            `/practice/sessions/${target.sessionId}/questions/${target.questionId}/speech-json`);
          if (valid(ticket, target)) await audio.speak(data.audio_base64, data.content_type);
          return;
        } catch (error) {
          if (!valid(ticket, target)) return;
          if (!localPracticeVoice(target.language)) throw error;
        }
      }
      const voice = localPracticeVoice(target.language);
      if (!voice) throw new Error("No device voice is available for this language.");
      await audio.speakOnDevice(target.text, voice);
    } catch (error) {
      if (valid(ticket, target)) { changePhase("idle"); onError("Could not play the interview question. " + String(error)); }
    }
  };

  const transcribe = async (target: Turn, recording: Recording, ticket: number) => {
    changePhase("transcribing");
    try {
      const result = await request<{ text: string; silence: boolean }>("POST",
        `/practice/sessions/${target.sessionId}/transcribe-json`, recording);
      if (!valid(ticket, target)) return;
      setRetryRecording(null);
      const text = result.text.trim();
      if (result.silence || !text) onError("No speech was recognized. Try the microphone again or type your answer.");
      else latest.current.onAnswer(target.questionId, text);
    } catch (error) {
      if (valid(ticket, target)) onError("Transcription failed. Retry this recording or type your answer. " + String(error));
    } finally {
      if (valid(ticket, target)) changePhase("idle");
    }
  };
  const finish = async () => {
    const target = latest.current.turn;
    if (!target || currentPhase.current !== "listening") return;
    const ticket = epoch.current;
    changePhase("transcribing");
    try {
      const blob = await audio.finish();
      if (!valid(ticket, target)) return;
      if (!blob?.size) throw new Error("No microphone audio was captured.");
      const encoded = await audioBase64(blob);
      if (!valid(ticket, target)) return;
      const recording = { request_id: crypto.randomUUID(), content_type: blob.type, audio_base64: encoded };
      setRetryRecording(recording);
      await transcribe(target, recording, ticket);
    } catch (error) {
      if (valid(ticket, target)) { changePhase("idle"); onError(String(error)); }
    }
  };
  const retry = () => {
    if (!turn || !retryRecording || currentPhase.current !== "idle") return;
    onError(null);
    void transcribe(turn, retryRecording, epoch.current);
  };
  audio.onAnswerEnd = () => void finish();
  audio.onInterrupted = message => { stop(); autoListen.current = false; onError(message); };

  useEffect(() => {
    setRetryRecording(null);
    return () => stop();
  }, [turnKey]);
  useEffect(() => {
    if (!canRecord && ["listening", "opening_mic", "transcribing"].includes(currentPhase.current)) {
      stop();
      setRetryRecording(null);
    }
  }, [canRecord]);
  useEffect(() => {
    if (!turnKey || presented.current === turnKey) return;
    if (readAloud && canSpeak) {
      presented.current = turnKey;
      void speak();
    } else if (autoListen.current && canRecord) {
      presented.current = turnKey;
      void record();
    }
  }, [turnKey, readAloud, canSpeak, canRecord, voicesRevision]);
  return { phase, canSpeak, canRecord, canRetry: canRecord && !!retryRecording, enter, stop, stopByUser, speak, record, finish, retry };
}
