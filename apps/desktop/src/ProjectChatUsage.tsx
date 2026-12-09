import { useCallback, useEffect, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useOverlayPopover } from "./overlayPopover";
import type { ChatTurn } from "./projectChatSession";
import { Icon } from "./ui/Icon";
import { projectAIAgentLabel, type WorkConnector, type WorkRateLimit } from "./workConnector";

const count = new Intl.NumberFormat();
const percentage = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const time = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const known = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const pct = (n: number) => (n > 0 && n < 0.1 ? "<0.1" : percentage.format(n)) + "%";

export function limitTime(seconds: number) { return time.format(seconds * 1000); }
export function activeReset(limits: readonly WorkRateLimit[], now: number) {
  return Math.max(0, ...limits.filter(window => window.status === "limited" && known(window.resets_at) && window.resets_at * 1000 > now)
    .map(window => window.resets_at as number));
}

function windowName(minutes?: number) {
  if (!minutes) return "Provider window";
  if (minutes % 1440 === 0) return count.format(minutes / 1440) + "-day window";
  if (minutes % 60 === 0) return count.format(minutes / 60) + "-hour window";
  return count.format(minutes) + "-minute window";
}

export function reportedLimits(connector: WorkConnector | undefined, turns: readonly ChatTurn[]) {
  let windows = connector?.rate_limits ?? [];
  let observed = Date.parse(connector?.rate_limits_observed_at ?? "") || 0;
  for (const turn of turns) {
    const next = turn.response?.usage?.rate_limits;
    const at = turn.rateLimitsObservedAt ?? turn.started;
    if (!next?.length || turn.connector.id !== connector?.id || at <= observed) continue;
    windows = next;
    observed = at;
  }
  return { windows, observed };
}

export function ProjectChatUsage({ connector, turn, limits, open, onOpenChange }: {
  connector?: WorkConnector; turn?: ChatTurn; limits: ReturnType<typeof reportedLimits>;
  open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const position = useOverlayPopover(open, dismiss, trigger, panel, "end", false, 320);
  useLayoutEffect(() => {
    if (open && position.visibility === "visible" && !panel.current?.contains(document.activeElement)) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      panel.current?.focus({ preventScroll: true });
    }
  }, [open, position.visibility]);
  useEffect(dismiss, [connector?.id, dismiss]);
  const close = () => { dismiss(); (opener.current?.isConnected && opener.current !== document.body ? opener.current : trigger.current)?.focus({ preventScroll: true }); };
  const provider = connector ? projectAIAgentLabel(connector) : "";
  const usage = turn?.response?.usage;
  const used = usage?.context_tokens, capacity = usage?.context_window;
  const fraction = known(used) && known(capacity) && capacity > 0 ? 100 * used / capacity : null;
  const pending = turn && !turn.error && (!turn.response || turn.response.status === "running" || turn.response.status === "queued");
  const tokens = [
    ["Input tokens", usage?.input_tokens], ["Cached input tokens", usage?.cached_input_tokens],
    ["Output tokens", usage?.output_tokens], ["Reasoning output tokens", usage?.reasoning_output_tokens],
  ] as const;
  const host = trigger.current?.closest(".ui-dialog, .ov") ?? document.body;
  // On an upward opening, leave the draft, reply target and toolbar visible.
  let placement = position;
  const shell = trigger.current?.closest(".project-chat-input");
  if (shell && trigger.current && typeof position.bottom === "number" && typeof position.maxHeight === "number") {
    const offset = Math.min(trigger.current.getBoundingClientRect().top - shell.getBoundingClientRect().top,
      Math.max(0, position.maxHeight - 160));
    placement = { ...position, bottom: position.bottom + offset, maxHeight: position.maxHeight - offset };
  }
  return <>
    <button className="project-chat-usage" ref={trigger} type="button" aria-label="Usage" aria-haspopup="dialog"
      title={fraction === null ? "Usage and limits" : "Usage · " + pct(fraction) + " of context"}
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => onOpenChange(!open)}
      onKeyDown={event => { if (open && event.key === "Escape") { event.stopPropagation(); event.preventDefault(); close(); } }}>
      <svg viewBox="0 0 20 20" width="17" height="17" fill="none" strokeWidth="1.8" aria-hidden="true">
        <circle cx="10" cy="10" r="6.7" stroke="currentColor" strokeDasharray={fraction === null ? "2.6 2" : undefined} opacity={fraction === null ? 0.8 : 0.35} />
        {fraction !== null && fraction > 0 && <circle cx="10" cy="10" r="6.7" pathLength="100" stroke="currentColor"
          strokeDasharray={Math.min(fraction, 100) + " 100"} transform="rotate(-90 10 10)" />}
        <circle cx="10" cy="10" r="1.4" fill="currentColor" />
      </svg><span className="project-chat-usage-label">{fraction === null ? "Usage" : pct(fraction)}</span>
    </button>
    {open && createPortal(<div id={id} className="project-chat-usage-panel" role="dialog" aria-label="Usage and limits" ref={panel}
      tabIndex={-1} style={placement} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
      }} onBlur={event => {
        if (event.relatedTarget && event.relatedTarget !== trigger.current && !panel.current?.contains(event.relatedTarget as Node)) dismiss();
      }}>
      <header><strong>Usage and limits</strong><button type="button" aria-label="Close usage" onClick={close}><Icon name="close" size={14} /></button></header>
      {!connector ? <p>Choose a project to see usage.</p> : <>
        <section aria-label="Request context">
          <h3>Request context</h3>
          {turn && <p className="project-chat-usage-scope">{pending ? "Current request" : "Last request"} · {turn.question}</p>}
          {turn?.options?.context_summary && <p>Older conversation turns were compacted for this request.</p>}
          {fraction !== null ? <>
            <div className="project-chat-usage-stat"><strong>{pct(fraction)}</strong><span>{count.format(used!)} of {count.format(capacity!)} tokens</span></div>
            <progress aria-label="Context window used" max={100} value={Math.min(fraction, 100)} />
          </> : known(used) || known(capacity) ? <dl>
            {known(used) && <div><dt>Context used</dt><dd>{count.format(used)} tokens</dd></div>}
            {known(capacity) && <div><dt>Context window</dt><dd>{count.format(capacity)} tokens</dd></div>}
          </dl> : <p>{!turn ? "Available after the first reply." : pending ? "Waiting for this request." : "Context size not reported by " + provider + "."}</p>}
          {tokens.some(([, value]) => known(value)) && <dl>{tokens.map(([label, value]) => known(value) &&
            <div key={label}><dt>{label}</dt><dd>{count.format(value)}</dd></div>)}</dl>}
        </section>
        <section aria-label="Provider limits">
          <h3>Provider limits <small>{provider}</small></h3>
          {limits.windows.length ? <>{limits.windows.map((limit, index) =>
            <div className="project-chat-usage-window" key={index}>
              <div><strong>{windowName(limit.window_minutes)}</strong><span>{known(limit.used_percent) ? pct(limit.used_percent) + " used" : ""}</span></div>
              {limit.status && <small>{({ allowed: "Allowed", warning: "Approaching limit", limited: "Limited" })[limit.status]}</small>}
              {known(limit.resets_at) && <small>Resets {limitTime(limit.resets_at)}</small>}
            </div>)}
            {limits.observed > 0 && <p className="project-chat-usage-updated">Reported {time.format(limits.observed)}</p>}
          </> : <p>Not reported by {provider}.</p>}
        </section>
      </>}
    </div>, host)}
  </>;
}
