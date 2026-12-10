import { Fragment, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Icon, type IconName } from "./ui/Icon";
import { ChatMessage } from "./SupportChatMessage";
import { SupportDraftField } from "./SupportDraftField";
import { acceptedSupportImages } from "./supportImages";
import { displaySupportText, type SupportThread } from "./supportThread";
import { useVisitorTyping } from "./useVisitorTyping";

const starters: { question: string; icon: IconName }[] = [
  { question: "How do I start a session?", icon: "call" },
  { question: "Which session mode should I use?", icon: "layers" },
  { question: "How do credits work?", icon: "clock" },
];

function measureChatContent(content: HTMLDivElement | null) {
  const container = content?.parentElement;
  if (!content || !container || typeof ResizeObserver === "undefined") return;
  const sync = () => { if (content.offsetWidth) container.style.setProperty("--xruby-content-height", content.offsetHeight + "px"); };
  sync();
  const observer = new ResizeObserver(sync);
  observer.observe(content);
  return () => observer.disconnect();
}

export function SupportThreadView({ thread, switching, showLoadError }: { thread: SupportThread; switching: boolean; showLoadError: boolean }) {
  const state = useSyncExternalStore(thread.subscribe, thread.getSnapshot);
  const { history, ready, queue, partial, activity, problem, draft, older, preparing, image, composingError } = state;
  const handoff = history.handoff ?? "bot";
  const file = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previousScroll = useRef<{ distance: number; first?: string } | null>(null);
  const publisher = useVisitorTyping(thread, handoff !== "bot" ? history.conversationId ?? undefined : undefined);
  const lastAssistant = [...history.messages].reverse().find(m => m.role === "assistant");
  const tickets = history.tickets.filter(t => !history.messages.some(m => m.role === "assistant" && m.text.includes(t.id)));

  useLayoutEffect(() => {
    const el = log.current;
    if (!el) return;
    if (previousScroll.current && !older) {
      if (previousScroll.current.first !== history.messages[0]?.id) el.scrollTop = el.scrollHeight - previousScroll.current.distance;
      previousScroll.current = null;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [history, queue, partial, older, activity]);
  useLayoutEffect(() => {
    const el = log.current;
    const content = el?.querySelector(".xruby-log");
    if (!el || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (follow.current && !previousScroll.current) el.scrollTop = el.scrollHeight; });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  function send(text: string, attachDraftImage = true) {
    if (switching) return;
    publisher.current?.stop();
    follow.current = true;
    thread.send(text, attachDraftImage);
    input.current?.focus({ preventScroll: true });
  }
  return <>
    <div className="xruby-body" ref={log} onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32;
    }}>
      {!ready && !problem && showLoadError && <p className="xruby-loading" role="status">Opening your chat…</p>}
      {ready && !history.messages.length && !queue.length && !image && !preparing && <div className="xruby-welcome">
        <h3>How can I help?</h3>
        <p>Ask about session setup, recordings, or credits.</p>
        <ul className="xruby-starters" aria-label="Suggested questions">{starters.map(s => <li key={s.question}>
          <button type="button" disabled={switching} onClick={() => send(s.question)}><Icon name={s.icon} size={16} /><span>{s.question}</span><Icon name="chevronRight" size={13} /></button>
        </li>)}</ul>
      </div>}
      {history.nextCursor && <button type="button" className="xruby-older" disabled={older} onClick={() => {
        const el = log.current;
        if (el) previousScroll.current = { distance: el.scrollHeight - el.scrollTop, first: history.messages[0]?.id };
        follow.current = false;
        void thread.loadOlder();
      }}>{older ? "Loading…" : "Load earlier messages"}</button>}
      {!!tickets.length && <details className="xruby-tickets"><summary>Support tickets ({tickets.length})</summary>
        <ul>{tickets.map(t => <li key={t.id}>{t.id} · {t.subject}</li>)}</ul></details>}
      <div role="log" aria-label="Support conversation" aria-live="polite" aria-relevant="additions" className="xruby-log">
        {history.messages.map((message, i) => {
          const previous = history.messages[i - 1];
          const continuation = !!previous && previous.role === message.role && previous.authorName === message.authorName && previous.authorAvatarUrl === message.authorAvatarUrl;
          return <div key={message.id} className="xruby-exchange"><div ref={measureChatContent}>
            <ChatMessage message={message} continuation={continuation} scope={thread.scope} />
          </div></div>;
        })}
        {queue.map((item, idx) => {
          const saved = history.messages.some(m => m.id === item.id + "-user");
          return <Fragment key={item.id}>
            {!saved && <ChatMessage scope={thread.scope} message={{ role: "user", text: displaySupportText(item.text, lastAssistant) }}>
              {item.image && <img className="xruby-draft-preview" alt="Attached image" src={item.image.src} />}
              {idx > 0 && <small>Queued</small>}
            </ChatMessage>}
            {item.error ? <div className="xruby-error" role="alert"><p>{item.error}</p>
              <button type="button" onClick={() => thread.retry()}>Retry message</button>
              <button type="button" onClick={() => thread.dismissFailed()}>Dismiss</button></div> :
              idx === 0 && !saved && (partial ? <ChatMessage scope={thread.scope} message={{ role: "assistant", text: partial }} /> :
                <p className="xruby-pending" role="status"><span aria-hidden="true" />{handoff === "bot" ? activity || "Finding an answer…" : "Sending…"}</p>)}
          </Fragment>;
        })}
      </div>
      {problem && showLoadError && <div className="xruby-error xruby-load-error" role="alert"><p>{problem}</p>
        <button type="button" onClick={() => void (ready && history.nextCursor ? thread.loadOlder() : thread.refresh())}>Try again</button></div>}
    </div>
    <form className="xruby-composer" onSubmit={event => { event.preventDefault(); send(draft); }}>
      {(handoff !== "bot" || state.reconnecting) && <p className="xruby-handoff" role="status"><Icon name="support" size={14} />
        {state.reconnecting ? "Reconnecting…" : state.staffTyping ? state.staffTyping + " is typing…" :
          handoff === "active" ? "Chatting with XRuby support" : "Waiting for XRuby support"}</p>}
      {composingError && <p role="alert" className="xruby-file-error">{composingError}</p>}
      {preparing && <p role="status">Preparing image…</p>}
      {image && <div className="xruby-staged"><img alt="Image ready to send" src={image.src} /><span>{image.name}</span>
        <button type="button" aria-label="Remove image" onClick={() => thread.removeImage()}><Icon name="close" size={15} /></button></div>}
      <input ref={file} type="file" accept={acceptedSupportImages} hidden onChange={e => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        if (files.length) void thread.stage(files);
      }} />
      <SupportDraftField draft={draft} onChange={value => {
        thread.setDraft(value);
        if (value.trim()) publisher.current?.update(); else publisher.current?.stop();
      }} inputRef={input} onKeyDown={e => {
        if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        e.preventDefault(); send(draft);
      }} pending={!ready || preparing || switching} readOnly={switching} maxLength={2000} hasImage={!!image}
        onPickImage={() => file.current?.click()} onPasteImages={files => void thread.stage(files)}
        onBlur={() => publisher.current?.stop()} placeholder={handoff === "bot" ? "Ask about CoRuby…" : "Message support…"} />
      <div className="xruby-chat-footer">
        <small className="xruby-disclosure">{switching ? "Opening your new chat…" : "XRuby support can read this chat."}</small>
        {ready && handoff === "bot" && <button type="button" disabled={switching || preparing || !!queue.length}
          onClick={() => send("I'd like to speak to a person.", false)}>Talk to support</button>}
      </div>
    </form>
  </>;
}
