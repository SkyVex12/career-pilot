import { Component, useEffect, useState, type ReactNode } from "react";
import { api, inTauri } from "./api";
import { recordUiFailure } from "./diagnosticEvents";
import { SupportPanel } from "./SupportPanel";
import { Button } from "./ui/Button";
import "./windowRecovery.css";

export function WindowRecovery({ workspace }: { workspace: boolean }) {
  const [scope, setScope] = useState<string | null>(null);
  useEffect(() => {
    if (!workspace || !inTauri) return;
    let active = true;
    void api.getSettings().then(view => {
      if (active) setScope(view?.ready && !view.account_changing ? view.account_scope ?? null : null);
    }).catch(() => {});
    return () => { active = false; };
  }, [workspace]);

  return <main className="window-recovery">
    <h1>CoRuby couldn’t open this window</h1>
    <Button onClick={() => window.location.reload()}>Reload window</Button>
    {workspace && <SupportPanel accountScope={scope} />}
  </main>;
}

export class WindowErrorBoundary extends Component<{ children: ReactNode; workspace: boolean }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { recordUiFailure("render_error", error); }
  render() {
    return this.state.failed ? <WindowRecovery workspace={this.props.workspace} /> : this.props.children;
  }
}
