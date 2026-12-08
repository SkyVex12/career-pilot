import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "./ui";
import { Icon } from "./ui/Icon";
import "./sessionTutorial.css";

const steps = ["welcome", "type", "context", "start", "preview"] as const;
type Step = typeof steps[number];
type Outcome = "skipped" | "completed";

export function useSessionTutorial(accountScope?: string | null) {
  const key = accountScope ? `coruby.sessionTutorial.v1.${accountScope}` : null;
  const firstStep = useMemo(() => {
    if (!key) return null;
    try { if (localStorage.getItem(key)) return null; } catch { /* Use session state. */ }
    return "welcome" as const;
  }, [key]);
  const [current, setCurrent] = useState<{ key: string; step: Step | null } | null>(null);
  if (!key) return undefined;
  const step = current?.key === key ? current.step : firstStep;
  return {
    step,
    go(next: Step) { setCurrent({ key, step: next }); },
    close(outcome: Outcome) {
      try { localStorage.setItem(key, outcome); } catch { /* Remember for this session. */ }
      setCurrent({ key, step: null });
    },
  };
}

export type SessionTutorial = NonNullable<ReturnType<typeof useSessionTutorial>>;

const titles: Record<Step, string> = {
  welcome: "Try a session walkthrough",
  type: "Choose the session type",
  context: "Choose what CoRuby can use",
  start: "Review and start",
  preview: "Overlay preview",
};

export function SessionTutorialTip({ tutorial, step, work }: { tutorial: SessionTutorial; step: Step; work: boolean }) {
  const title = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (step !== "welcome") heading.current?.focus(); }, [step]);
  function close(outcome: Outcome) {
    const target = heading.current?.closest(".ss-launcher")?.querySelector<HTMLInputElement>(".call-type-picker input:checked");
    tutorial.close(outcome);
    target?.focus();
  }
  const index = steps.indexOf(step);
  return <section className="session-tutorial" aria-labelledby={title} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close("skipped"); }
  }}>
    <div className="session-tutorial-copy">
      <div className="session-tutorial-title">
        <Icon name={step === "preview" ? "monitor" : "compass"} size={16} />
        <h3 id={title} ref={heading} tabIndex={-1}>{titles[step]}</h3>
        {index > 0 && <small>Step {index} of {steps.length - 1}</small>}
      </div>
      {step === "welcome" && <p>Explore setup and see a sample overlay for free.</p>}
      {step === "type" && <p>Choose Interview for a hiring conversation or Work for a team meeting. You can try switching now.</p>}
      {step === "context" && <p>{work
        ? "Choose the company whose saved documents and work log should inform suggestions. Add an agenda below if you have one."
        : "Choose an application to use its job description and resume, or use your base resume for a general interview."}</p>}
      {step === "start" && <p>Check your audio devices and transcript preference. After the tutorial, Start session begins the real call.</p>}
      {step === "preview" && <div className="session-tutorial-example"><strong>Sample question</strong>
        <p>{work ? "What changed this week?" : "Tell me about a project you improved."}</p><strong>Suggested response</strong>
        <p>{work ? "We shipped the retry fix on Tuesday. I will check the error rate before the next rollout." : "Customers were abandoning setup. I simplified the longest step and compared completion rates before and after release."}</p>
      </div>}
    </div>
    <div className="session-tutorial-actions">
      <Button size="sm" variant="link" onClick={() => close("skipped")}>Skip tutorial</Button>
      {index > 1 && <Button size="sm" onClick={() => tutorial.go(steps[index - 1])}>Back</Button>}
      <Button size="sm" variant="primary" onClick={() => {
        if (step === "preview") close("completed");
        else tutorial.go(steps[index + 1]);
      }}>{step === "welcome" ? "Take tour" : step === "start" ? "Preview overlay" : step === "preview" ? "Finish tutorial" : "Next"}</Button>
    </div>
  </section>;
}
