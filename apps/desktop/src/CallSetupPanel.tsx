import { useEffect, useState, type ReactNode } from "react";
import { Button, Dialog } from "./ui";
import { Icon } from "./ui/Icon";

const compactViewport = "(max-width: 680px), (max-height: 635px), (pointer: coarse) and (max-height: 800px)";

export function useCompactCallSetup() {
  const [compact, setCompact] = useState(() => window.matchMedia(compactViewport).matches);
  useEffect(() => {
    const query = window.matchMedia(compactViewport);
    const resize = () => setCompact(query.matches);
    resize();
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);
  return compact;
}

export function CallSetupPanel({ compact, title, summary, onOpen, children }: { compact: boolean; title: string; summary?: string; onOpen?: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!compact) setOpen(false); }, [compact]);
  if (!compact) return <>{children}</>;
  return <>
    <Button className="call-panel-trigger" size="sm" aria-label={title} aria-description={summary} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { setOpen(true); onOpen?.(); }}>
      <span>{title}</span>{summary && <span className="call-panel-summary">{summary}</span>}<Icon name="chevronDown" size={14} />
    </Button>
    <Dialog open={open} onOpenChange={setOpen} title={title}>
      <div className="call-panel-content">{children}</div>
    </Dialog>
  </>;
}
