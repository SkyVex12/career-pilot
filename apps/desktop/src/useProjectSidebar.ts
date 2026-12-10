import { useCallback, useRef, useState } from "react";
import { isScreenQuestion, type QuestionView } from "./session";

export function canAskProject(question: QuestionView) {
  return !question.cancelled && !question.speculative && !isScreenQuestion(question) && Boolean(question.text.trim());
}

type RequestedQuestion = { id: string; question: string; requestKey: string };

export function useProjectSidebar(sessionId: string | null) {
  const [panel, setPanel] = useState<{ sessionId: string | null; open: boolean; request: RequestedQuestion | null }>({
    sessionId: null, open: false, request: null,
  });
  const trigger = useRef<HTMLButtonElement | null>(null);
  const open = Boolean(sessionId && panel.sessionId === sessionId && panel.open);
  const close = useCallback(() => {
    setPanel(current => ({ ...current, open: false }));
    if (trigger.current?.isConnected) trigger.current.focus();
  }, []);
  const toggle = (button: HTMLButtonElement) => {
    trigger.current = button;
    setPanel(current => ({
      sessionId, open: !(current.sessionId === sessionId && current.open),
      request: current.sessionId === sessionId ? current.request : null,
    }));
  };
  const ask = useCallback((question: QuestionView, button: HTMLButtonElement) => {
    if (!sessionId || !canAskProject(question)) return;
    trigger.current = button;
    setPanel({ sessionId, open: true, request: { id: question.id, question: question.text, requestKey: crypto.randomUUID() } });
  }, [sessionId]);
  const showApproval = useCallback(() => {
    if (sessionId) setPanel(current => ({ sessionId, open: true, request: current.sessionId === sessionId ? current.request : null }));
  }, [sessionId]);
  return { open, close, toggle, ask, showApproval, request: panel.sessionId === sessionId ? panel.request : null };
}
