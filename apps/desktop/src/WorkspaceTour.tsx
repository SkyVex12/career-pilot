import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { Tab } from "./Shell";
import { getTourSteps, type TourStep } from "./tourSteps";
import { GuidedTour } from "./ui/GuidedTour";

export type WorkspaceTourHandle = { replay: () => void };
type Run = { stepId: string; origin: Tab; opener: HTMLElement | null };

function visible(element: HTMLElement) {
  const bounds = element.getBoundingClientRect();
  return element.isConnected && !element.closest("[hidden]") && bounds.width > 0 && bounds.height > 0;
}

function firstVisible(root: ParentNode, selector: string) {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).find(visible) ?? null;
}

function hasBlockingDialog() {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"],[role="alertdialog"]'))
    .some(dialog => !dialog.closest(".guided-tour") && visible(dialog));
}

// Lazy screens and responsive navigation can replace the highlighted control after a route change.
function watchWorkspace(sync: () => void) {
  const observer = new MutationObserver(changes => {
    if (changes.some(change => !(change.target instanceof Element && change.target.closest(".guided-tour")))) sync();
  });
  observer.observe(document.body, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ["data-tour", "data-mini", "data-page", "hidden", "open", "data-state"],
  });
  window.addEventListener("resize", sync);
  return () => { observer.disconnect(); window.removeEventListener("resize", sync); };
}

function findAnchor(workspace: HTMLElement, step: TourStep) {
  return firstVisible(workspace, step.target)
    ?? firstVisible(workspace, `[data-tour="nav-${step.tab}"]`)
    ?? firstVisible(workspace, '[data-tour="workspace-navigation"]')
    ?? firstVisible(workspace, `[data-tour="page-${step.tab}"]`);
}

export function WorkspaceTour({ scope, tab, navigate, enabled, hasUsage, showDebug, ref }: {
  scope: string;
  tab: Tab;
  navigate: (tab: Tab) => void;
  enabled: boolean;
  hasUsage: boolean;
  showDebug: boolean;
  ref: Ref<WorkspaceTourHandle>;
}) {
  // Honor completion and dismissal of the earlier session walkthrough.
  const storageKey = `coruby.sessionTutorial.v1.${scope}`;
  const steps = useMemo(() => getTourSteps({ hasUsage, showDebug }), [hasUsage, showDebug]);
  const offered = useRef(false);
  const [run, setRun] = useState<Run | null>(null);
  const [target, setTarget] = useState<{ id: string; element: HTMLElement } | null>(null);
  const index = steps.findIndex(step => step.id === run?.stepId);
  const step = steps[index];

  const begin = useCallback(() => {
    if (!enabled || hasBlockingDialog()) return;
    offered.current = true;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRun({ stepId: steps[0].id, origin: tab, opener });
    navigate(steps[0].tab);
  }, [enabled, navigate, steps, tab]);
  useImperativeHandle(ref, () => ({ replay: begin }), [begin]);

  useLayoutEffect(() => {
    if (offered.current || !enabled || tab !== "start") return;
    try {
      if (localStorage.getItem(storageKey)) { offered.current = true; return; }
    } catch { /* Remember the offer for this window. */ }
    const offerWhenReady = () => {
      if (!offered.current && firstVisible(document, '.session-window[data-mini="full"] .ss-launcher .ss-essentials')) begin();
    };
    offerWhenReady();
    if (!offered.current) return watchWorkspace(offerWhenReady);
  }, [enabled, tab, begin, storageKey]);

  useLayoutEffect(() => {
    if (!run) return;
    if (!enabled || !step || tab !== step.tab) { setRun(null); return; }
    let last: HTMLElement | null = null;
    const sync = () => {
      const workspace = document.querySelector<HTMLElement>(`.desktop-workspace[data-page="${tab}"]`);
      if (hasBlockingDialog() || (workspace && firstVisible(workspace, '.session-window:not([data-mini="full"])'))) {
        setRun(null);
        return;
      }
      const element = workspace && findAnchor(workspace, step);
      if (element === last) return;
      last = element;
      element?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      setTarget(element ? { id: step.id, element } : null);
    };
    sync();
    return watchWorkspace(sync);
  }, [enabled, run, step, tab]);

  function end(outcome: "completed" | "skipped") {
    if (!run) return;
    try { localStorage.setItem(storageKey, outcome); } catch { /* This window remembers the outcome. */ }
    setRun(null);
    setTarget(null);
    navigate(run.origin);
    requestAnimationFrame(() => {
      const workspace = document.querySelector<HTMLElement>(`.desktop-workspace[data-page="${run.origin}"]`);
      if (!workspace) return;
      const opener = run.opener;
      const focus = opener && workspace.contains(opener) && visible(opener) ? opener
        : firstVisible(workspace, run.origin === "settings" ? "[data-tour-replay]" : `[data-tour="nav-${run.origin}"]`)
        ?? firstVisible(workspace, '[data-tour="workspace-navigation"]');
      focus?.focus();
    });
  }

  function move(offset: number) {
    if (!run) return;
    const next = steps[index + offset];
    if (!next) { if (offset > 0) end("completed"); return; }
    setRun({ ...run, stepId: next.id });
    navigate(next.tab);
  }

  if (!run || !enabled || !step || step.tab !== tab) return null;
  return <GuidedTour anchor={target?.id === step.id ? target.element : null}
    section={step.section} title={step.title} body={step.body} hint={step.hint} placement={step.placement}
    current={index + 1} total={steps.length} onBack={() => move(-1)} onNext={() => move(1)}
    onSkip={() => end("skipped")} />;
}
