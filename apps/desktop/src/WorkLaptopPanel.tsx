import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { QuestionView } from "./session";
import { canAskProject } from "./useProjectSidebar";
import { IconButton } from "./ui";
import { Icon } from "./ui/Icon";
import { createWorkspaceSettings } from "./workspaceSettings";
import { useStandaloneProjectChat, WorkConnectorAsk, type WorkQuestionRequest } from "./WorkConnectorAsk";

interface WorkLaptopPanelProps {
  questions: readonly QuestionView[];
  overlay?: boolean;
  open: boolean;
  onClose: () => void;
  onApprovalPending?: () => void;
  requestedQuestion?: WorkQuestionRequest | null;
  sessionId?: string;
}

export function WorkLaptopPanel({ questions, overlay = false, open, onClose, onApprovalPending, requestedQuestion, sessionId }: WorkLaptopPanelProps) {
  const [everOpened, setEverOpened] = useState(open);
  const [settings] = useState(createWorkspaceSettings);
  const { view, failed } = useSyncExternalStore(settings.subscribe, settings.getReadState);
  const previousScope = useRef<string | null>(null);
  const blockedRequest = useRef<string | undefined>(undefined);
  const panel = useRef<HTMLElement>(null);
  const mounted = everOpened || open;
  useLayoutEffect(() => {
    if (open) panel.current?.focus({ preventScroll: true });
  }, [open, requestedQuestion?.requestKey]);
  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);
  useEffect(() => {
    if (!mounted) return;
    settings.start();
    return settings.stop;
  }, [mounted, settings]);

  const candidates = useMemo(() => mounted ? questions
    .filter(canAskProject)
    .map(q => ({ id: q.id, question: q.text })) : [], [mounted, questions]);
  const scope = view?.ready && !view.account_changing && !failed ? view.account_scope ?? null : null;
  const profile = view?.settings?.profile ?? null;
  const standaloneId = useStandaloneProjectChat(scope, profile, sessionId);
  const workspace = scope == null ? null : JSON.stringify([scope, profile]);
  if (previousScope.current != null && previousScope.current !== workspace) blockedRequest.current = requestedQuestion?.requestKey;
  if (workspace != null) previousScope.current = workspace;
  const content = scope != null
    ? <WorkConnectorAsk key={JSON.stringify([workspace, sessionId])} accountScope={scope} accountLabel={view?.signed_in_as} onScopeMismatch={settings.reload} profile={profile} sessionId={sessionId} standaloneId={standaloneId} candidates={candidates}
        onApprovalPending={onApprovalPending} requestedQuestion={requestedQuestion?.requestKey === blockedRequest.current ? null : requestedQuestion} />
    : <div className="project-chat-account" role="status">
        {failed ? "Couldn’t load your account." : view ? "Sign in to use Project AI." : "Loading account…"}
        {failed && <button type="button" onClick={settings.reload}>Retry</button>}
      </div>;

  return <aside ref={panel} tabIndex={-1} className={"project-chat-panel" + (overlay ? " is-overlay" : "")}
    aria-label="Project AI" hidden={!open} onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.stopPropagation();
        onClose();
      }
    }}>
    <header className="project-chat-panel-header">
      <span className="project-chat-panel-mark"><Icon name="layers" size={17} /></span>
      <h2>Project AI</h2>
      <IconButton label="Close Project AI" size="sm" onClick={onClose} icon={<Icon name="close" size={16} />} />
    </header>
    {mounted && content}
  </aside>;
}
