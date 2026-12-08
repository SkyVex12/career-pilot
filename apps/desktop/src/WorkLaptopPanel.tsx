import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isScreenQuestion, type QuestionView } from "./session";
import { createWorkspaceSettings } from "./workspaceSettings";
import { WorkConnectorAsk } from "./WorkConnectorAsk";

/** Keep an enabled connection listening while its meeting panel is collapsed. */
export function WorkLaptopPanel({ questions, overlay = false }: { overlay?: boolean; questions: readonly QuestionView[] }) {
  const [opened, setOpened] = useState(false);
  const [settings] = useState(createWorkspaceSettings);
  const { view, failed } = useSyncExternalStore(settings.subscribe, settings.getReadState);
  useEffect(() => {
    if (!opened) return;
    settings.start();
    return settings.stop;
  }, [opened, settings]);

  const candidates = useMemo(() => opened ? questions
    .filter(q => !q.speculative && !q.cancelled && !isScreenQuestion(q) && q.text.trim())
    .map(q => ({ id: q.id, question: q.text })) : [], [opened, questions]);
  const scope = view?.ready && !failed ? view.account_scope : null;
  return (
    <details className={overlay ? "ov-work-laptop" : "live-work-laptop"} onToggle={event => {
      if (event.currentTarget.open) setOpened(true);
    }}>
      <summary>Project AI</summary>
      {opened && (scope != null
        ? <WorkConnectorAsk key={scope} accountScope={scope} candidates={candidates} />
        : <div role="status">
            {failed ? "Couldn’t load your account." : view ? "Sign in to use Project AI." : "Loading account…"}
            {failed && <button type="button" onClick={settings.reload}>Retry</button>}
          </div>)}
    </details>
  );
}
