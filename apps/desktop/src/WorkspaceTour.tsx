import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { Tab } from "./Shell";
import { getTourSteps, type TourStep } from "./tourSteps";
import { GuidedTour } from "./ui/GuidedTour";

export type WorkspaceTourHandle = { replay: () => void };
type Run = { id: number; stepId: string; origin: Tab; opener: HTMLElement | null; replay: boolean };
type Target = { step: TourStep; element: HTMLElement };

function visible(element: HTMLElement) {
  const bounds = element.getBoundingClientRect();
  return element.isConnected && !element.closest("[hidden], [inert], [aria-hidden=true]") && bounds.width > 0 && bounds.height > 0;
}

function firstVisible(root: ParentNode, selector: string) {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).find(visible) ?? null;
}

function workspacePopupOpen() {
  const selector = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .workspace-menu[open]';
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).some(el => !el.closest(".guided-tour") && visible(el));
}

function watchWorkspace(sync: () => void) {
  const observer = new MutationObserver(changes => {
    if (changes.some(change => !(change.target instanceof Element && change.target.closest(".guided-tour")))) sync();
  });
  observer.observe(document.body, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ["data-tour", "data-mini", "data-page", "hidden", "open", "data-state", "aria-expanded", "aria-hidden", "inert"],
  });
  window.addEventListener("resize", sync);
  return () => { observer.disconnect(); window.removeEventListener("resize", sync); };
}

export function WorkspaceTour({ scope, tab, navigate, enabled, paused = false, hasUsage, showDebug, ref }: {
  scope: string; tab: Tab; navigate: (tab: Tab) => void; enabled: boolean; paused?: boolean;
  hasUsage: boolean; showDebug: boolean; ref: Ref<WorkspaceTourHandle>;
}) {
  const storageKey = `coruby.sessionTutorial.v1.${scope}`;
  const steps = useMemo(() => getTourSteps({ hasUsage, showDebug }), [hasUsage, showDebug]);
  const offered = useRef(false);
  const nextRunId = useRef(0);
  const [run, setRun] = useState<Run | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [popup, setPopup] = useState(false);
  const recordedStep = steps.find(step => step.id === run?.stepId);
  // External navigation selects that page's introduction. Returning to Session skips the global welcome.
  const step = recordedStep?.tab === tab ? recordedStep : steps.find(item => item.tab === tab && item.id !== "welcome");
  const index = step ? steps.indexOf(step) : -1;

  const begin = useCallback((replay: boolean) => {
    if (!enabled || paused || workspacePopupOpen()) return;
    offered.current = true;
    setTarget(null);
    setPopup(false);
    setRun({ id: ++nextRunId.current, stepId: steps[0].id, origin: tab, opener: document.activeElement instanceof HTMLElement ? document.activeElement : null, replay });
    navigate(steps[0].tab);
  }, [enabled, paused, navigate, steps, tab]);
  useImperativeHandle(ref, () => ({ replay: () => begin(true) }), [begin]);

  useLayoutEffect(() => {
    if (offered.current || !enabled || paused || tab !== "start") return;
    try {
      if (localStorage.getItem(storageKey)) { offered.current = true; return; }
    } catch { /* Remember the offer for this window. */ }
    const offer = () => {
      if (!offered.current && firstVisible(document, '.session-window[data-mini="full"] .ss-launcher .ss-essentials')) begin(false);
    };
    offer();
    if (!offered.current) return watchWorkspace(offer);
  }, [enabled, paused, tab, begin, storageKey]);

  useLayoutEffect(() => {
    if (!run) return;
    if (!enabled || !step) { setRun(null); setTarget(null); return; }
    if (step !== recordedStep) {
      setRun({ ...run, stepId: step.id, origin: tab, opener: document.activeElement instanceof HTMLElement ? document.activeElement : null });
      return;
    }
    if (paused) return;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackReady = false;
    let last: HTMLElement | null = null;
    const sync = () => {
      const workspace = document.querySelector<HTMLElement>(`.desktop-workspace[data-page="${tab}"]`);
      const blocked = workspacePopupOpen() || !!(workspace && firstVisible(workspace, '.session-window:not([data-mini="full"])'));
      setPopup(blocked);
      if (!workspace || blocked) return;
      const primary = firstVisible(workspace, step.target);
      const select = (element: HTMLElement | null) => {
        if (!element || element === last) return;
        last = element;
        if (primary === element && !element.contains(document.activeElement)) element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        setTarget({ step, element });
      };
      const fallback = () => firstVisible(workspace, `[data-tour="nav-${step.tab}"]`)
        ?? firstVisible(workspace, '[data-tour="workspace-navigation"]') ?? firstVisible(workspace, `[data-tour="page-${step.tab}"]`);
      if (primary) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
        fallbackReady = false;
        select(primary);
      } else if (fallbackReady) {
        select(fallback());
      } else if (fallbackTimer === undefined) {
        // Keep the old pose while a lazy page mounts. Secondary views can use their visible navigation.
        fallbackTimer = setTimeout(() => {
          fallbackTimer = undefined;
          fallbackReady = true;
          sync();
        }, 180);
      }
    };
    sync();
    const stop = watchWorkspace(sync);
    const followControl = (event: Event) => {
      if (!(event.target instanceof Element) || workspacePopupOpen()) return;
      const control = event.target.closest<HTMLElement>("[data-tour]");
      if (!control?.closest(`.desktop-workspace[data-page="${tab}"]`) || !visible(control)) return;
      const selected = steps.find(item => item.tab === tab && control.matches(item.target));
      if (!selected || selected.id === step.id) return;
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setRun(previous => previous && { ...previous, stepId: selected.id, origin: tab, opener });
    };
    document.addEventListener("focusin", followControl);
    document.addEventListener("click", followControl);
    return () => {
      stop();
      clearTimeout(fallbackTimer);
      document.removeEventListener("focusin", followControl);
      document.removeEventListener("click", followControl);
    };
  }, [enabled, paused, run, step, steps, recordedStep, tab]);

  function end(outcome: "completed" | "skipped") {
    if (!run) return;
    try { localStorage.setItem(storageKey, outcome); } catch { /* This window remembers the outcome. */ }
    setRun(null); setTarget(null);
    navigate(run.origin);
    requestAnimationFrame(() => {
      const workspace = document.querySelector<HTMLElement>(`.desktop-workspace[data-page="${run.origin}"]`);
      if (!workspace) return;
      const focus = run.opener && workspace.contains(run.opener) && visible(run.opener) ? run.opener
        : firstVisible(workspace, run.origin === "settings" ? "[data-tour-replay]" : `[data-tour="nav-${run.origin}"]`)
          ?? firstVisible(workspace, '[data-tour="workspace-navigation"]');
      focus?.focus({ preventScroll: true });
    });
  }

  function move(offset: number) {
    if (!run) return;
    const next = steps[index + offset];
    if (!next) { if (offset > 0) end("completed"); return; }
    setRun({ ...run, stepId: next.id });
    navigate(next.tab);
  }

  if (!run || !enabled || !step) return null;
  const shown = target?.step ?? step;
  return <GuidedTour key={run.id} anchor={target?.step === step ? target.element : null} paused={paused || popup} focusOnStart={run.replay}
    section={shown.section} title={shown.title} body={shown.body} hint={shown.hint} placement={shown.placement}
    current={steps.indexOf(shown) + 1} total={steps.length} onBack={() => move(-1)} onNext={() => move(1)} onSkip={() => end("skipped")} />;
}
