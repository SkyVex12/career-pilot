import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { PageHeadingActive } from "./ui/Layout";
import { request, POLL_READ } from "./api";
import { usePolling } from "./usePolling";
import { Banner, Button, Card, ConfirmDialog, Dialog, Field, Input, Select, SkeletonList, Spinner, Textarea } from "./ui";
import { Icon } from "./ui/Icon";
import "./feature-pages.css";
export type AskScope = { kind: "auto" | "all" | "general" | "company" | "application" | "document" | "call"; id?: string; from_date?: string; to_date?: string };
export type AskEntry = { scope: AskScope; n: number };
export function openAsk(scope: AskScope) { window.dispatchEvent(new CustomEvent("copilot:open-ask", { detail: scope })); }
type Source = { id: string; kind: string; label: string; date?: string; start_ms?: number; target_id?: string };
type Message = { id: string; request_id: string; question: string; answer: string; status: "pending" | "done" | "failed" | "cancelled"; sources: Source[]; error?: string };
type Conversation = { id: string; title: string; scope: AskScope; messages?: Message[]; retrieval_notice?: string; retention_notice?: string };
const base = "/ask/conversations";
const SavedCall = lazy(() => import("./SessionDetail").then(m => ({ default: m.SessionDetail })));
const scopeLabels: Record<AskScope["kind"], string> = { auto: "This profile", all: "All available context", general: "General knowledge", company: "Company", application: "Application", document: "Document", call: "Saved session" };
export function Ask({ active = true, entry, onBack }: { active?: boolean; entry?: AskEntry | null; onBack?: () => void }) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [current, setCurrent] = useState<Conversation | null>(null);
  const [scope, setScope] = useState<AskScope>({ kind: "auto" });
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [loadingSource, setLoadingSource] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [source, setSource] = useState<(Source & { content: string }) | null>(null);
  const [showCall, setShowCall] = useState(false);
  const [options, setOptions] = useState<{ id: string; label: string }[]>([]);
  const conversationElement = useRef<HTMLDivElement>(null);
  const draftElement = useRef<HTMLTextAreaElement>(null);
  const scrollPosition = useRef<{ element: Element; top: number } | null>(null);
  const alive = useRef(true);
  const generation = useRef(0), sourceGeneration = useRef(0), sending = useRef(false);
  const valid = (ticket: number) => alive.current && generation.current === ticket;
  const invalidate = () => { generation.current++; sourceGeneration.current++; sending.current = false; setBusy(false); setUpdateError(null); setDeleting(false); setLoadingConversation(false); setLoadingSource(false); };
  const currentRef = useRef(current); currentRef.current = current;
  const drafts = useRef(new Map<string, string>());
  const newDraftKey = useRef("new");
  const [pendingRequest, setPendingRequest] = useState<{ id: string; question: string; scope: AskScope } | null>(null);
  const reload = () => { const ticket = generation.current; return request<{ conversations: Conversation[] }>("GET", base).then(data => { if (valid(ticket)) setConversations(data.conversations); }); };
  useEffect(() => { alive.current = true; void reload().catch(e => setError(String(e))); return () => { alive.current = false; generation.current++; sourceGeneration.current++; for (const m of currentRef.current?.messages ?? []) if (m.status === "pending") void request("POST", `${base}/${currentRef.current!.id}/messages/${m.id}/cancel`).catch(() => {}); }; }, []);
  useEffect(() => {
    if (!entry) return;
    invalidate();
    drafts.current.set(current?.id ?? newDraftKey.current, draft);
    newDraftKey.current = "new/" + JSON.stringify(entry.scope);
    setCurrent(null); setScope(entry.scope); setDraft(drafts.current.get(newDraftKey.current) ?? "");
    setSource(null); setPendingRequest(null);
  }, [entry?.n]);
  const pending = current?.messages?.some(m => m.status === "pending");
  usePolling(async () => {
    const conversation = currentRef.current;
    if (!conversation) return;
    const ticket = generation.current;
    try {
      const messages = await Promise.all((conversation.messages ?? []).filter(m => m.status === "pending").map(m =>
        request<Message>("GET", `${base}/${conversation.id}/messages/${m.id}`, undefined, POLL_READ)));
      if (!valid(ticket)) return;
      setCurrent(previous => previous?.id === conversation.id ? { ...previous, messages: previous.messages?.map(m => messages.find(next => next.id === m.id) ?? m) } : previous);
      setUpdateError(null);
    } catch (e) {
      if (valid(ticket)) setUpdateError(`Your question is saved. Reconnecting to the answer… ${String(e)}`);
      return false;
    }
  }, 1000, active && !!pending, { immediate: true, key: `${current?.id}/${current?.messages?.filter(m => m.status === "pending").map(m => m.id).join(",")}`, onTimeout: () => setUpdateError("Your question is saved. Automatic checks paused; reopen the conversation to check the answer.") });
  useEffect(() => {
    let stopped = false; setOptions([]);
    if (!["auto", "all", "general"].includes(scope.kind)) request<{ options: { id: string; label: string }[] }>("GET", `/ask/context-options?kind=${scope.kind}`).then(data => {
      if (!stopped) setOptions(data.options);
    }).catch(e => { if (!stopped) setError(String(e)); });
    return () => { stopped = true; };
  }, [scope.kind]);
  const choose = async (id: string) => {
    invalidate(); const ticket = generation.current;
    drafts.current.set(current?.id ?? newDraftKey.current, draft); setSource(null); setError(null); setPendingRequest(null);
    setCurrent(null); setDraft("");
    if (!id) { setScope(entry?.scope.kind === "company" ? entry.scope : { kind: "auto" }); setDraft(drafts.current.get(newDraftKey.current) ?? ""); return; }
    setLoadingConversation(true);
    try { const value = await request<Conversation>("GET", `${base}/${id}`); if (!valid(ticket)) return; setCurrent(value); setScope(value.scope); setDraft(value => value || drafts.current.get(id) || ""); } catch (e) { if (valid(ticket)) setError(String(e)); } finally { if (valid(ticket)) setLoadingConversation(false); }
  };
  const needsContext = !["auto", "all", "general"].includes(scope.kind) && !scope.id;
  const invalidDates = !!(scope.from_date && scope.to_date && scope.from_date > scope.to_date);
  const send = async () => {
    if (sending.current || busy || pending || loadingConversation || needsContext || invalidDates || !draft.trim()) return;
    const ticket = generation.current;
    sending.current = true;
    setBusy(true); setError(null);
    const sameScope = pendingRequest && ["kind", "id", "from_date", "to_date"].every(key => pendingRequest.scope[key as keyof AskScope] === scope[key as keyof AskScope]);
    const attempt = pendingRequest?.question === draft && sameScope ? pendingRequest : { id: crypto.randomUUID(), question: draft, scope: { ...scope } };
    setPendingRequest(attempt);
    try {
      let conversation = current;
      if (!conversation) { conversation = await request<Conversation>("POST", base, { title: draft.slice(0, 80), scope }); if (!valid(ticket)) return; setCurrent(conversation); }
      const message = await request<Message>("POST", `${base}/${conversation.id}/messages`, { request_id: attempt.id, question: attempt.question, scope: attempt.scope });
      if (!valid(ticket)) return;
      // The POST receipt is already persisted. Publish it before another network read so
      // a brief outage cannot hide an accepted question or stop answer polling.
      setCurrent({ ...conversation, scope: attempt.scope, messages: [...(conversation.messages ?? []).filter(m => m.id !== message.id), message] });
      setDraft(value => value === attempt.question ? "" : value); drafts.current.delete(conversation.id); setPendingRequest(null);
      if (!current) drafts.current.delete(newDraftKey.current);
      void reload().catch(() => {});
    } catch (e) { if (valid(ticket)) setError(String(e)); } finally { if (valid(ticket)) { sending.current = false; setBusy(false); } }
  };
  const action = async (message: Message, command: "cancel" | "retry") => {
    if (!current) return;
    const ticket = generation.current, id = current.id;
    try { const value = await request<Message>("POST", `${base}/${id}/messages/${message.id}/${command}`); if (!valid(ticket)) return; setCurrent(previous => previous?.id === id ? { ...previous, messages: previous.messages?.map(m => m.id === value.id ? value : m) } : previous); setError(null); if (command === "cancel") setDraft(value => value || message.question); } catch (e) { if (valid(ticket)) setError(String(e)); }
  };
  const inspect = async (item: Source) => {
    setShowCall(false);
    setLoadingSource(true);
    const ticket = generation.current, sourceTicket = ++sourceGeneration.current;
    let element: Element | null = messagesElement.current ?? conversationElement.current;
    while (element && element.scrollHeight <= element.clientHeight) element = element.parentElement;
    if (element) scrollPosition.current = { element, top: element.scrollTop };
    try { const value = await request<{ content: string; start_ms?: number }>("GET", `/ask/sources/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.id)}`); if (valid(ticket) && sourceTicket === sourceGeneration.current) setSource({ ...item, ...value, label: item.label }); } catch (e) { if (valid(ticket) && sourceTicket === sourceGeneration.current) setError(`Source unavailable: ${String(e)}`); } finally { if (valid(ticket) && sourceTicket === sourceGeneration.current) setLoadingSource(false); }
  };
  const remove = async () => {
    const ticket = generation.current, id = current?.id;
    try { if (id) await request("DELETE", `${base}/${id}`); if (!valid(ticket)) return; invalidate(); setCurrent(null); setDraft(""); await reload(); } catch (e) { if (valid(ticket)) setError(String(e)); }
  };
  const callId = source?.kind === "transcript" ? source.target_id ?? source.id.split(":")[0] : null;
  const sourceParts = source?.id.split(":") ?? [];
  const hasMessages = !!current?.messages?.length;
  const [panel, setPanel] = useState<"context" | "prompts" | null>(null);
  useEffect(() => { if (!active) setPanel(null); }, [active]);
  const messagesElement = useRef<HTMLDivElement>(null);
  const followMessages = useRef(true);
  const messages = current?.messages;
  const lastMessage = messages?.[messages.length - 1];
  useEffect(() => { followMessages.current = true; }, [current?.id]);
  useEffect(() => {
    const stream = messagesElement.current;
    if (active && stream && !source && followMessages.current) stream.scrollTop = stream.scrollHeight;
  }, [active, current?.id, lastMessage?.id, lastMessage?.answer, lastMessage?.status, source]);
  const selectedScope = options.find(o => o.id === scope.id)?.label ?? scopeLabels[scope.kind];
  const contextHint = needsContext ? "Choose a source to send your message." : invalidDates ? "Check the date range before sending." : null;
  const sendMessage = () => { followMessages.current = true; void send(); };
  const closePanel = () => setPanel(null);
  return <section className="wc-chat" aria-label="Work chat">
    <header className="wc-chat-head">
      <div className="wc-chat-location">
        {onBack && <button type="button" className="wc-chat-control wc-chat-back" aria-label="Back to work context" title="Back to work context" onClick={onBack}>
          <Icon name="chevronRight" size={16}/>{!current && <span>Work context</span>}
        </button>}
        {(current || !onBack) && <h2 title={current?.title}>{current?.title || "Work chat"}</h2>}
      </div>
      <div className="wc-chat-actions">
        <label className="wc-chat-control wc-chat-history" title="Saved conversations"><Icon name="history" size={17}/><span>History</span>
          <select aria-label="Saved conversations" value={current?.id ?? ""} onChange={e => void choose(e.target.value)}>
            <option value="">New conversation</option>{conversations.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
        </label>
        <button type="button" className="wc-chat-control" title="New conversation" aria-label="New conversation" onClick={() => { void choose(""); draftElement.current?.focus(); }}><Icon name="plus" size={18}/></button>
        {current && <button type="button" className="wc-chat-control" title="Delete conversation" aria-label="Delete conversation" onClick={() => setDeleting(true)}><Icon name="trash" size={16}/></button>}
      </div>
    </header>
    {error && <Banner tone="danger" title="Could not complete your request" action={scope.id ? <Button size="sm" onClick={() => { setScope({ kind: "auto" }); setPendingRequest(null); setError(null); }}>Use profile context</Button> : undefined}>{error}</Banner>}
    {updateError && <Banner tone="warning" title="Answer connection interrupted">{updateError}</Banner>}
    {loadingSource && <p className="feature-loading" role="status"><Spinner size="sm" label={null} /> Opening source…</p>}
    {source && <Card className="ask-source" title={source.label} actions={<Button size="sm" onClick={() => { sourceGeneration.current++; setSource(null); requestAnimationFrame(() => { const saved = scrollPosition.current; if (saved) saved.element.scrollTop = saved.top; }); }}>Back to conversation</Button>}>
      {source.start_ms !== undefined && <p className="ui-field-hint">Transcript at {Math.floor(source.start_ms / 1000)} seconds</p>}
      <div className="feature-prose" dir="auto">{source.content}</div>
      {callId && !showCall && <Button onClick={() => setShowCall(true)}>Open saved session at this passage</Button>}
      {callId && showCall && <PageHeadingActive.Provider value={false}><Suspense fallback={<SkeletonList rows={2} label="Loading saved session" />}><SavedCall sessionId={callId} transcriptFocus={{sessionId:callId,startMs:source.start_ms,channel:sourceParts[1] === "them" || sourceParts[1] === "me" ? sourceParts[1] : undefined,segId:Number(sourceParts[2])}} onClose={() => setShowCall(false)} onDeleted={() => { setShowCall(false); setSource(null); setError("The saved session was deleted. This citation is no longer available."); }} /></Suspense></PageHeadingActive.Provider>}
    </Card>}
    <div ref={conversationElement} hidden={source !== null} className="wc-chat-body">
      <div ref={messagesElement} className="wc-chat-stream" onScroll={e => {
        const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
        followMessages.current = scrollHeight - scrollTop - clientHeight < 48;
      }}>
        {loadingConversation ? <SkeletonList rows={3} label="Loading conversation"/> : !hasMessages
          ? <div className="wc-chat-empty"><span className="wc-chat-mark"><ChatMark size={31}/></span><h3>Ask about your work</h3></div>
          : <div className="wc-chat-messages" role="log" aria-label="Messages" aria-live="polite" aria-relevant="additions text">
              {current?.messages?.map(m => <article key={m.id} className="wc-chat-turn">
                <h3 className="wc-chat-question" dir="auto"><span className="ui-visually-hidden">You. </span>{m.question}</h3>
                <div className="wc-chat-answer"><ChatMark size={18}/><div>
                  <span className="ui-visually-hidden">CoRuby. </span>
                  {m.answer ? <p className="wc-chat-text" dir="auto">{m.answer}</p>
                    : m.status === "pending" ? <p className="feature-loading"><Spinner size="sm" label={null}/> Preparing an answer…</p>
                    : <p>{m.error || (m.status === "cancelled" ? "Answer cancelled. Your question is saved." : "An answer could not be prepared. Try again.")}</p>}
                  {!!m.sources.length && <div className="wc-chat-citations" aria-label="Sources">{m.sources.map(s =>
                    <button type="button" key={s.kind + "/" + s.id} onClick={() => void inspect(s)}><Icon name="document" size={13}/>{s.label}{s.date ? " · " + s.date.slice(0, 10) : ""}</button>)}</div>}
                  {m.status === "pending" && <Button size="sm" variant="ghost" onClick={() => void action(m, "cancel")}>Cancel answer</Button>}
                  {["failed", "cancelled"].includes(m.status) && <Button size="sm" onClick={() => void action(m, "retry")}>Retry answer</Button>}
                </div></div>
              </article>)}
            </div>}
      </div>
      <form className="wc-chat-composer" onSubmit={e => { e.preventDefault(); sendMessage(); }}>
        <Textarea ref={draftElement} aria-label="Ask a question" placeholder="Message CoRuby…" dir="auto" value={draft} maxLength={8000} rows={2}
          onChange={e => setDraft(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); sendMessage(); }
          }}/>
        {contextHint && <p className="wc-chat-hint" role="status">{contextHint}</p>}
        <div className="wc-chat-composer-tools">
          <button type="button" className="wc-chat-context-btn" title="Choose context" aria-haspopup="dialog" aria-label={"Choose context: " + selectedScope} onClick={() => setPanel("context")}>
            <Icon name="layers" size={15}/><span>{selectedScope}</span><Icon name="chevronDown" size={12}/>
          </button>
          <button type="button" className="wc-chat-control" title="Suggested questions" aria-haspopup="dialog" aria-label="Suggested questions" onClick={() => setPanel("prompts")}><Icon name="compass" size={16}/></button>
          <button type="submit" className="wc-chat-send" aria-label="Ask" title="Send message" disabled={busy || pending || loadingConversation || !draft.trim() || needsContext || invalidDates}>
            {busy ? <Spinner size="sm" label="Sending"/> : <Icon name="arrow" size={18}/>}
          </button>
        </div>
      </form>
    </div>
    <Dialog open={panel === "prompts"} onOpenChange={v => { if (!v) closePanel(); }} title="Suggested questions" size="sm">
      <div className="wc-chat-prompts">{([
        ["history", "What did I decide in my last meeting?"],
        ["briefcase", "Help me prepare for my next interview"],
        ["notebook", "Summarize my recent work"],
      ] as const).map(([icon, prompt]) =>
        <button type="button" key={prompt} onClick={() => { setDraft(prompt); closePanel(); requestAnimationFrame(() => draftElement.current?.focus()); }}>
          <Icon name={icon} size={16}/><span>{prompt}</span><Icon name="arrow" size={15}/>
        </button>)}</div>
    </Dialog>
    <Dialog open={panel === "context"} onOpenChange={v => { if (!v) closePanel(); }} title="Conversation context" size="sm" footer={<Button variant="primary" onClick={closePanel}>Done</Button>}>
      <div className="wc-chat-context">
          <Field label="Context"><Select value={scope.kind} onChange={e => setScope({ ...scope, kind: e.target.value as AskScope["kind"], id: undefined })}>{Object.entries(scopeLabels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</Select></Field>
          {!["auto", "all", "general"].includes(scope.kind) && <Field label="Selected source" hint={options.length ? undefined : "No available sources in this category."}><Select value={scope.id ?? ""} onChange={e => setScope({ ...scope, id: e.target.value })}><option value="">Choose context</option>{scope.id && !options.some(o => o.id === scope.id) && <option value={scope.id}>Selected source</option>}{options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}</Select></Field>}
          <Field label="From date" optional><Input type="date" value={scope.from_date ?? ""} onChange={e => setScope({ ...scope, from_date: e.target.value || undefined })} /></Field>
          <Field label="To date" optional error={invalidDates ? "Choose a date on or after the start date." : null}><Input type="date" min={scope.from_date} value={scope.to_date ?? ""} onChange={e => setScope({ ...scope, to_date: e.target.value || undefined })} /></Field>
        <p className="ui-field-hint">{current?.retrieval_notice ?? "Answers use available information in this profile. Public web search is not connected."}</p>
        {current?.retention_notice && <p className="ui-field-hint">{current.retention_notice}</p>}
      </div>
    </Dialog>
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} title="Delete conversation?" confirmLabel="Delete" onConfirm={remove}>This removes the saved questions, answers, and citations in this conversation.</ConfirmDialog>
  </section>;
}

export function ChatMark({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 4.5h14a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-6.5L7 21v-3.5H5A2.5 2.5 0 0 1 2.5 15V7A2.5 2.5 0 0 1 5 4.5Z"/><path d="M7 10.8h1.8l1.6-2.5 2.5 5 1.5-2.5H17"/>
  </svg>;
}
