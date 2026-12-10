import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode, type RefObject,
} from "react";
import { AnswerAction } from "./AnswerReading";
import { AnswerText } from "./AnswerText";
import { CodeAnswer } from "./CodeAnswer";
import { shotTitle } from "./CodingBar";
import { api } from "./api";
import { Follower } from "./follow";
import { Icon } from "./ui/Icon";
import { canAskProject } from "./useProjectSidebar";
import { PaneDivider } from "./PaneDivider";
import { useAnswerAppearance } from "./viewPreferences";
import { useSentShots } from "./sentShots";
import { conversation, isScreenQuestion, type ConversationItem, type PassView, type QuestionView, type SessionView } from "./session";
import { blockText, remoteSpeakerLabel, transcriptBlocks, type OverlayLayout, type TranscriptBlock } from "./transcript";
import { IconButton, cx } from "./ui";
import type { ViewPrefs } from "./viewPreferences";

/** The header's view buttons: text size, split or one column, and compact. */
export function ViewControls({ view, compact, onCompact }: { view: ViewPrefs; compact: boolean; onCompact: () => void }) {
  const split = view.layout === "split";
  return (
    <span className="ov-view">
      <IconButton label="Smaller text (Ctrl+minus)" icon="A−" size="sm" className="ov-text-size" onClick={() => view.stepText(-1)} />
      <IconButton label={`Larger text (Ctrl+plus), now ${Math.round(view.textScale * 100)}%`} icon="A+" size="sm" className="ov-text-size" onClick={() => view.stepText(1)} />
      {!compact && (
        <IconButton
          label={split ? "One column: transcript and answers together" : "Split: transcript left, answers right"}
          icon={split ? "▤" : "◫"}
          size="sm"
          onClick={() => view.setLayout(split ? "stacked" : "split")}
        />
      )}
      <IconButton label={compact ? "Leave compact view" : "Compact: answers only"} icon={compact ? "☰" : "▭"} size="sm" pressed={compact} onClick={onCompact} />
    </span>
  );
}

/** The conversation in the chosen layout. Live (the overlay), the newest question comes first;
 * a replay (History) reads top to bottom, in the order the call went, and passes `ratings`. */
export function ConversationView({
  s,
  compact,
  layout,
  textScale,
  live,
  onExpand,
  onAskProject,
  ratings,
  emptyAnswers,
  emptyTranscript,
  showMe,
  readOnly = false,
  meLabel,
}: {
  /** Watching someone else's call (a guest seat): nothing on a card acts on the call. */
  readOnly?: boolean;
  /** Whose the "me" lines are when they are not the reader's (a guest sees the host's). */
  meLabel?: string;
  /** The user's own words: shown in History, left out live (the user knows what they said). */
  showMe: boolean;
  s: SessionView;
  compact: boolean;
  layout: OverlayLayout;
  textScale: number;
  live: boolean;
  onExpand?: (id: string) => void;
  onAskProject?: (q: QuestionView, trigger: HTMLButtonElement) => void;
  ratings?: Record<string, "up" | "down" | null>;
  emptyAnswers: string;
  emptyTranscript: string;
}) {
  const { attributes } = useAnswerAppearance();
  const questions = useMemo(() => s.questions.filter(q => !q.cancelled), [s.questions]);
  const items = useMemo(
    () => !compact && layout === "stacked" ? conversation(s).filter(i => showMe || i.kind !== "me") : [],
    [compact, layout, s, showMe],
  );
  const answersPane = useRef<HTMLDivElement>(null);
  const scale = { "--ov-scale": textScale } as CSSProperties;
  const nowId = live ? (questions[questions.length - 1]?.id ?? null) : null;
  const card = (q: QuestionView) => (
    <QuestionCard key={q.id} q={q} now={q.id === nowId} compact={compact} onExpand={onExpand} onAskProject={onAskProject} past={ratings !== undefined} readOnly={readOnly} />
  );
  const answersList = (list: QuestionView[]) =>
    list.length === 0 ? (
      <p className="ov-empty">{emptyAnswers}</p>
    ) : (
      <ol className="ov-cards" aria-label="Suggestions">
        {list.map((q) => (
          <li key={q.id}>{card(q)}</li>
        ))}
      </ol>
    );
  // Live: newest first. A replay: in the order they came.
  const ordered = live ? [...questions].reverse() : questions;

  if (compact) {
    return (
      <div className="ov-body ov-single" {...attributes} style={scale}>
        <AnswersPane paneRef={answersPane} newestId={nowId}>
          {answersList(ordered)}
        </AnswersPane>
      </div>
    );
  }

  if (layout === "stacked") {
    // The conversation in order; live, the current question is pinned under it.
    const shown = live ? items.filter((i) => !(i.kind === "question" && i.question.id === nowId)) : items;
    const now = live ? questions[questions.length - 1] : undefined;
    return (
      <div className="ov-body ov-stacked" {...attributes} style={scale}>
        <ScrollPane className="ov-pane-flow" size={contentSize(shown)} live={live} label="Conversation">
          {shown.length === 0 && !now ? <p className="ov-empty">{emptyAnswers}</p> : <Flow items={shown} card={card} meLabel={meLabel} />}
        </ScrollPane>
        {now && (<>
          <PaneDivider pane="pinned" label="Resize current suggestion" />
          <section className={cx("ov-now-pinned", isAdaptiveQuestion(now) && "is-adaptive")} aria-label="Current suggestion">
            {card(now)}
          </section>
        </>)}
      </div>
    );
  }

  return (
    <div className="ov-body ov-split" {...attributes} style={scale}>
      <TranscriptPane transcript={s.transcript} timeline={s.timeline} cancelledIds={s.cancelledIds}
        showMe={showMe} live={live} meLabel={meLabel} empty={emptyTranscript} answersPane={answersPane} />
      <PaneDivider pane="transcript" label="Resize transcript and suggestions" />
      <AnswersPane title="Suggestions" paneRef={answersPane} newestId={nowId}>
        {answersList(ordered)}
      </AnswersPane>
    </div>
  );
}

// Answer chunks change neither the transcript nor its question links.
const TranscriptPane = memo(function TranscriptPane({
  transcript, timeline, cancelledIds, showMe, live, meLabel, empty, answersPane,
}: Pick<SessionView, "transcript" | "timeline" | "cancelledIds"> & {
  showMe: boolean; live: boolean; meLabel?: string; empty: string;
  answersPane: RefObject<HTMLDivElement | null>;
}) {
  const blocks = transcriptBlocks({ transcript, timeline, cancelledIds }, { showMe });
  const size = `${blocks.length}:${blocks.reduce((n, b) => n + blockText(b).length, 0)}`;
  const toCard = (id: string) => {
    const el = Array.from(answersPane.current?.querySelectorAll<HTMLElement>("[data-q]") ?? []).find(card => card.dataset.q === id);
    el?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  return (
    <ScrollPane className="ov-pane-transcript" title="Transcript" size={size} live={live} label="Transcript">
      {blocks.length === 0 ? <p className="ov-empty">{empty}</p> : <Transcript blocks={blocks} onAsked={toCard} meLabel={meLabel} />}
    </ScrollPane>
  );
});

/// Changes whenever anything shown grows, so a following pane can follow it.
function contentSize(items: ConversationItem[]): string {
  let chars = 0;
  for (const it of items) {
    if (it.kind === "question") chars += it.question.fast.text.length + it.question.deep.text.length + (it.question.deep.done ? 1 : 0);
    else chars += it.text.length;
  }
  return `${items.length}:${chars}`;
}

/** The suggestions: anchored to the top, never scrolled by itself. Scrolled down when a newer
 * question arrives, the browser keeps what is being read in place and "New answer ↑" goes up. */
function AnswersPane({ title, paneRef, newestId, children }: { title?: string; paneRef: RefObject<HTMLDivElement | null>; newestId: string | null; children: ReactNode }) {
  const [unseen, setUnseen] = useState(false);
  const last = useRef(newestId);
  useEffect(() => {
    if (newestId === last.current) return;
    last.current = newestId;
    const el = paneRef.current;
    if (el && el.scrollTop > 24) setUnseen(true);
  }, [newestId, paneRef]);
  const toTop = () => {
    paneRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    setUnseen(false);
  };
  return (
    <section className="ov-pane ov-pane-answers" aria-label={title ?? "Suggestions"}>
      <div className="ov-answer-head">
        {title && <h2 className="ov-pane-head">{title}</h2>}
        {unseen && (
          <button type="button" className="ov-jump ov-jump-top" onClick={toTop}>
            New answer ↑
          </button>
        )}
      </div>
      <div
        className="ov-pane-body"
        ref={paneRef}
        onScroll={(e) => {
          if (e.currentTarget.scrollTop <= 24) setUnseen(false);
        }}
      >
        {children}
      </div>
    </section>
  );
}

/** A pane that follows its newest content while the reader is at the bottom (the transcript). */
function ScrollPane({ className, title, size, live, label, children }: { className: string; title?: string; size: string; live: boolean; label: string; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const follower = useRef(new Follower());
  const [jump, setJump] = useState(false);

  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !live) return;
    follower.current.onContent(el);
    setJump(follower.current.showJump);
  }, [size, live]);

  const onScroll = () => {
    const el = body.current;
    if (!el || !live) return;
    follower.current.onScroll(el);
    setJump(follower.current.showJump);
  };
  const toLatest = () => {
    const el = body.current;
    if (!el) return;
    follower.current.jump(el);
    setJump(false);
  };
  return (
    <section className={`ov-pane ${className}`} aria-label={label}>
      {title && <h2 className="ov-pane-head">{title}</h2>}
      <div className="ov-pane-body ov-follow" ref={body} onScroll={onScroll}>
        {children}
      </div>
      {jump && (
        <button type="button" className="ov-jump" onClick={toLatest}>
          Jump to latest ↓
        </button>
      )}
    </section>
  );
}

/** The other side's words as joined blocks; a block that got a suggestion links to its card. */
function Transcript({ blocks, onAsked, meLabel }: { blocks: TranscriptBlock[]; onAsked: (id: string) => void; meLabel?: string }) {
  return (
    <ol className="tx">
      {blocks.map((b) => (
        <li key={b.key} className={`line ${b.who}`}>
          <span className="who">{b.who === "me" ? (meLabel ?? "You") : remoteSpeakerLabel(b.speakerId)}</span>
          <p>
            {b.parts.map((p, i) => (
              <span key={p.key} className={p.final ? undefined : "partial"}>
                {i > 0 ? " " : ""}
                {p.text}
              </span>
            ))}
          </p>
          {b.asked.length > 0 && (
            <button type="button" className="asked" onClick={() => onAsked(b.asked[b.asked.length - 1])}>
              Suggestion →
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}

/** One column: lines and questions in the order they came. */
function Flow({ items, card, meLabel }: { items: ConversationItem[]; card: (q: QuestionView) => ReactNode; meLabel?: string }) {
  return (
    <ol className="ov-flow">
      {items.map((it) => {
        if (it.kind === "question") return <li key={it.key}>{card(it.question)}</li>;
        return (
          <li key={it.key} className={`msg ${it.kind}`}>
            <span className="who">{it.kind === "me" ? (meLabel ?? "You said") : remoteSpeakerLabel(it.speakerId)}</span>
            <p className={it.final ? "" : "partial"}>{it.kind === "me" ? `“${it.text}”` : it.text}</p>
          </li>
        );
      })}
    </ol>
  );
}

type PassState = { icon: string; text: string; tone: "wait" | "live" | "done" | "warn" };

/** What a pass is doing, in words. */
export function passState(p: PassView, kind: "fast" | "deep"): PassState {
  if (p.error === "cancelled") return { icon: "⏹", text: "Stopped for a newer question", tone: "warn" };
  if (p.error === "incomplete_stream" || p.error === "stream_order") return { icon: "⚠", text: "Answer incomplete · some content did not arrive", tone: "warn" };
  if (p.error) return { icon: "⚠", text: `Failed (${p.error})`, tone: "warn" };
  if (p.done) return { icon: "✓", text: p.source === "prepared" ? "Done · prepared" : "Done", tone: "done" };
  if (p.text) return { icon: "◌", text: "Writing", tone: "live" };
  return { icon: "◌", text: kind === "fast" ? "Thinking" : "Queued", tone: "wait" };
}

function isAdaptiveQuestion(q: QuestionView): boolean {
  return !isScreenQuestion(q) && q.answerStrategy !== undefined && q.answerStrategy !== "legacy_dual";
}

// The reducer preserves unchanged question objects. Streaming a new answer should not
// reparse every completed answer or syntax-highlight historical code on each chunk.
const QuestionCard = memo(function QuestionCard({
  q,
  now,
  compact,
  onExpand,
  onAskProject,
  past,
  readOnly = false,
}: {
  /** A guest's view: no expand; the host's choices show as they come. */
  readOnly?: boolean;
  q: QuestionView;
  /** The newest question: the largest type, in the fixed place. */
  now: boolean;
  compact: boolean;
  onExpand?: (id: string) => void;
  onAskProject?: (q: QuestionView, trigger: HTMLButtonElement) => void;
  /** A past call (History): nothing can be asked any more. */
  past: boolean;
}) {
  const requestExpansion = useCallback(() => onExpand?.(q.id), [onExpand, q.id]);
  // A screenshot's question (coding mode): its answer and its code, as code and Markdown.
  const screen = isScreenQuestion(q);
  const adaptive = isAdaptiveQuestion(q);
  // Code is drawn as code: a screenshot's answers, and a follow-up's new code ("write it in
  // Java") in an otherwise spoken answer.
  const textOf = (text: string) => (screen || text.includes("```") || text.includes("~~~") ? CodeAnswer : AnswerText);
  const FastText = textOf(q.fast.text);
  const DeepText = textOf(q.deep.text);
  // A screen's code pass runs only when a task needs code or an exact output: its section
  // shows while the reading says one is coming, and with whatever it wrote.
  const codeComing = q.screen?.tasks.some((t) => SECOND_PASS_KINDS.has(t.kind)) ?? false;
  const deepStarted = screen
    ? q.deep.text.length > 0 || q.deep.error !== null || (codeComing && !q.deep.done)
    : q.deep.text.length > 0 || q.deep.done || q.deepRequested;
  const fast = passState(q.fast, "fast");
  const deep = passState(q.deep, "deep");
  // Space stays held for the talking points until the detailed answer is done, so nothing
  // under them jumps up while the reader is still on them.
  const holdFast = !q.fast.done || (deepStarted && !q.deep.done);

  const expand = () => {
    requestExpansion();
    api.expandAnswer(q.id).catch(() => undefined);
  };

  return (
    <article className={cx("card", now ? "is-now" : "is-earlier", q.speculative && "is-speculative")} data-q={q.id} aria-label={`${now ? "Now: " : ""}${q.text}`}>
      <div className="ov-question-heading">
        <p className="question">
          {q.text}
          {q.speculative && <span className="ui-visually-hidden"> (still listening)</span>}
        </p>
        {!readOnly && !past && onAskProject && canAskProject(q) && (
          <button type="button" className="project-card-action" onClick={event => onAskProject(q, event.currentTarget)}>
            <Icon name="code" size={14} />Ask Project AI
          </button>
        )}
      </div>
      {(screen || q.type === "coding") && <ShotStrip questionId={q.id} />}
      {q.screen && <ScreenTasks reading={q.screen} />}

      {adaptive ? <AdaptiveAnswer q={q} onExpand={requestExpansion} canExpand={!past && !readOnly} compact={compact} /> : <>
      <div role="group" className={cx("points pass pass-fast", holdFast && "is-held", screen && "is-code")} aria-label={screen ? "Answer" : "Talking points"}>
        <AnswerAction question={q} pass="fast" />
        {q.fast.text && <FastText text={q.fast.text} streaming={!q.fast.done} />}
        <PassStatus state={fast} />
      </div>

      {deepStarted ? (
        <div role="group" className={cx("deep pass pass-deep", screen && "is-code")} aria-label={screen ? "Code" : "Detailed answer"}>
          <span className="pass-title" aria-hidden="true">
            {screen ? "Code" : "Detailed"}
          </span>
          <AnswerAction question={q} pass="deep" />
          {q.deep.text ? (
            <DeepText text={q.deep.text} streaming={!q.deep.done} />
          ) : (
            !q.deep.done && (
              <div className="ov-reserve" aria-hidden="true">
                <span />
                <span />
              </div>
            )
          )}
          <PassStatus state={deep} />
        </div>
      ) : (
        !past &&
        !readOnly &&
        !screen && (
          <button type="button" className="ov-get-deep" onClick={expand}>
            Get the detailed answer ▾
          </button>
        )
      )}

      </>}

      {!adaptive && !compact && q.fast.refs.length > 0 && (
        <footer className="card-tools">
          <span className="refs" title={q.fast.refs.map((r) => r.label).join("\n")}>
            from {q.fast.refs.map((r) => r.label).join(", ")}
          </span>
        </footer>
      )}
    </article>
  );
});

/** One reading surface. An independent expert response is reviewed explicitly; it never
 * silently overwrites or splices potentially conflicting claims into the answer. */
function AdaptiveAnswer({ q, onExpand, canExpand, compact }: { q: QuestionView; onExpand: () => void; canExpand: boolean; compact: boolean }) {
  const [reviewing, setReviewing] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const expertReady = q.deep.done && !q.deep.error && !!q.deep.text.trim();
  // Exact equality is sufficient to hide a literal duplicate; it is not a semantic verdict.
  const sameText = expertReady && q.deep.text === q.fast.text;
  const expert = reviewing && expertReady && !sameText;
  const shown = expert ? q.deep : q.fast;
  const Text = (shown.text.includes("```") || shown.text.includes("~~~")) ? CodeAnswer : AnswerText;
  const expertStarted = q.deepRequested || !!q.deep.text || q.deep.done;
  const permitsExpert = q.answerStrategy === "adaptive_hybrid" || q.answerStrategy === "adaptive_on_demand";
  const requestExpert = async () => {
    if (requesting) return;
    setRequesting(true);
    setRequestError(null);
    onExpand();
    try { await api.expandAnswer(q.id); }
    catch { setRequestError("Could not request an expert response. Try again."); }
    finally { setRequesting(false); }
  };
  return <>
    <div role="group" className="points pass pass-fast pass-adaptive" aria-label={expert ? "Expert response" : "Answer"}>
      {expert && <span className="pass-title">Independent expert response</span>}
      <AnswerAction question={q} pass={expert ? "deep" : "fast"} onlyVisiblePass />
      {shown.text && <Text text={shown.text} streaming={!shown.done} />}
      <PassStatus state={passState(shown, "fast")} />
    </div>
    <div className={permitsExpert ? "ov-expert-controls" : undefined}>
    {expertReady && !sameText && <button type="button" className="ov-get-deep" aria-pressed={expert} onClick={() => setReviewing(!expert)}>
      {expert ? "Return to original answer" : "Review expert response"}
    </button>}
    {permitsExpert && canExpand && q.fast.done && (!expertStarted || requestError) && <button type="button" className="ov-get-deep" disabled={requesting} onClick={() => void requestExpert()}>Get an expert response</button>}
    {expertStarted && !q.deep.done && !requestError && <p className="pass-status" role="status">Preparing expert response…</p>}
    {q.deep.error && <p className="pass-status pass-state-warn">Expert response unavailable. The original answer is preserved.</p>}
    {requestError && <p className="pass-status pass-state-warn" role="alert">{requestError}</p>}
    </div>
    {!compact && shown.refs.length > 0 && <footer className="card-tools"><span className="refs" title={shown.refs.map(r => r.label).join("\n")}>from {shown.refs.map(r => r.label).join(", ")}</span></footer>}
  </>;
}

/** The shots a screenshot question was asked with, small; one opens large on a click. */
function ShotStrip({ questionId }: { questionId: string }) {
  const shots = useSentShots(questionId);
  const [open, setOpen] = useState<number | null>(null);
  if (!shots?.length) return null;
  const big = open !== null ? shots[open] : undefined;
  return (
    <div className="card-shots">
      <ol className="ov-shots" aria-label="Shots sent">
        {shots.map((s, i) => (
          <li key={s.id} className={cx("ov-shot", open === i && "is-open")} title={shotTitle(s)}>
            <button type="button" className="card-shot-btn" aria-expanded={open === i} aria-label={`Shot ${i + 1}: ${s.title ?? "screen"}`} onClick={() => setOpen(open === i ? null : i)}>
              <img src={s.url} alt="" />
            </button>
            {shots.length > 1 && (
              <span className="ov-shot-n" aria-hidden="true">
                {i + 1}
              </span>
            )}
          </li>
        ))}
      </ol>
      {big && (
        <button type="button" className="card-shot-big" aria-label="Close the shot" onClick={() => setOpen(null)}>
          <img src={big.url} alt={`Shot ${(open ?? 0) + 1}: ${big.title ?? "screen"}`} />
        </button>
      )}
    </div>
  );
}

/** The task kinds a screen's second pass answers (copilot_core.screen DEEP_KINDS). */
const SECOND_PASS_KINDS = new Set(["code", "fix", "complete", "output"]);

const KIND_LABELS: Record<string, string> = {
  code: "Code", choice: "Choice", short: "Short answer", output: "Output", fix: "Fix the bug",
  sql: "SQL", complete: "Complete", design: "Design",
};

/** What the screen holds, in screen order, and the language it is in. */
function ScreenTasks({ reading }: { reading: NonNullable<QuestionView["screen"]> }) {
  if (reading.tasks.length === 0) {
    return <p className="screen-tasks is-unreadable">Nothing to answer on this shot{reading.unreadable ? `: ${reading.unreadable}` : ""}. Take another.</p>;
  }
  return (
    <ul className="screen-tasks" aria-label="Tasks on the screen">
      {reading.tasks.map((t) => (
        <li key={t.n} className="screen-task">
          {reading.tasks.length > 1 && <span className="screen-task-n">{t.n}</span>}
          {KIND_LABELS[t.kind] ?? t.kind}
          {t.language && <span className="screen-task-lang"> · {t.language}</span>}
        </li>
      ))}
    </ul>
  );
}

/** A pass's state. Writing shows as the caret and done as nothing, so only waiting, stopped
 * and failed are drawn; a screen reader hears every state. */
function PassStatus({ state }: { state: PassState }) {
  const shown = state.tone === "wait" || state.tone === "warn";
  return (
    <p key={shown ? "visible" : "hidden"} className={cx("pass-status", `pass-state-${state.tone}`, !shown && "ui-visually-hidden")}>
      {shown && <span aria-hidden="true">{state.icon} </span>}
      {state.text}
    </p>
  );
}
