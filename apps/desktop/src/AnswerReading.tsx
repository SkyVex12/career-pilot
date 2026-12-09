import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { spokenAnswerText } from "./spokenAnswerText";
import { CallCaptureActiveError, localPracticeVoice, PracticeAudio, registerPracticePause } from "./practiceAudio";
import type { QuestionView } from "./session";
import { IconButton } from "./ui";
import { Icon } from "./ui/Icon";

type Pass = "fast" | "deep";
type Selection = { questionId: string; pass: Pass };
type Action = (question: QuestionView, pass: Pass, onlyVisiblePass: boolean) => ReactNode;
const ReadingAction = createContext<Action>(() => null);

export function AnswerAction({ question, pass, onlyVisiblePass = false }: { question: QuestionView; pass: Pass; onlyVisiblePass?: boolean }) {
  const action = useContext(ReadingAction);
  return question[pass].text.trim() ? action(question, pass, onlyVisiblePass) : null;
}

/** History uses a local device voice and the system output. Only one answer plays at a time. */
export function ReplayAnswers({ language, children }: { language: string; children: ReactNode }) {
  const [audio] = useState(() => new PracticeAudio());
  const [playing, setPlaying] = useState<Selection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const findVoice = useCallback(() => localPracticeVoice(language) ?? localPracticeVoice(language.split("-")[0]), [language]);
  const [voice, setVoice] = useState(findVoice);
  useEffect(() => registerPracticePause(() => { audio.stopPlayback(); setPlaying(null); }), [audio]);
  useEffect(() => {
    const update = () => setVoice(findVoice());
    const synth = window.speechSynthesis;
    synth?.addEventListener("voiceschanged", update);
    update();
    setPlaying(null);
    return () => { synth?.removeEventListener("voiceschanged", update); audio.stopPlayback(); };
  }, [audio, findVoice]);
  const action = useCallback<Action>((q, pass, onlyVisiblePass) => {
    const active = playing?.questionId === q.id && playing.pass === pass;
    const stop = () => {
      audio.stopPlayback();
      setPlaying(null);
      setError(null);
    };
    const read = async () => {
      if (!voice) return;
      stop();
      const text = spokenAnswerText(q[pass].text);
      if (!text) return;
      const failed = (reason?: unknown) => {
        audio.stopPlayback();
        setPlaying(null);
        setError(reason instanceof CallCaptureActiveError ? reason.message : "The device voice could not read this answer. Try playing it again.");
      };
      audio.onInterrupted = failed;
      audio.onPlaybackEnd = () => setPlaying(null);
      setPlaying({ questionId: q.id, pass });
      try { await audio.speakOnDevice(text, voice); }
      catch (reason) { failed(reason); }
    };
    return <>
      {(active || (onlyVisiblePass && playing?.questionId === q.id)) &&
        <IconButton size="sm" label="Stop reading answer" icon={<Icon name="square" size={15} />} onClick={stop} />}
      {!active && <IconButton size="sm" label="Read answer aloud" icon={<Icon name="headphones" size={15} />}
        title={voice ? "Read aloud on the system audio output" : `Install a local voice for ${language} to read this answer aloud`}
        disabled={!voice} onClick={read} />}
    </>;
  }, [audio, playing, voice, language]);
  return <ReadingAction.Provider value={action}>
    {error && <span className="ov-read-error" role="alert">{error}</span>}
    {children}
  </ReadingAction.Provider>;
}
