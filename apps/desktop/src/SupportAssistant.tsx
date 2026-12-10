import { Icon } from "./ui/Icon";
import { SupportThreadView } from "./SupportThreadView";
import type { useSupportWorkspace } from "./useSupportWorkspace";
import "./supportAssistant.css";
import "./supportConversation.css";

export function SupportAssistant({ workspace }: { workspace: ReturnType<typeof useSupportWorkspace> }) {
  const { thread, list, page, busy, error } = workspace;
  if (!thread) return null;
  return <div className="xruby-support">
    <nav className="xruby-toolbar" aria-label="Chat navigation">
      <button type="button" onClick={() => workspace.setList(!list)} aria-label={list ? "Back to chat" : "Your chats"}>
        <Icon name={list ? "restore" : "history"} size={14} />{list ? "Back to chat" : "Your chats"}
      </button>
      <button type="button" disabled={busy} onClick={() => void workspace.newChat()}><Icon name="plus" size={14} />New chat</button>
    </nav>
    {error && <div className="xruby-error xruby-load-error" role="alert"><p>{error.message}</p>
      <button type="button" onClick={() => void (error.action === "create" ? workspace.newChat() : workspace.loadList(error.cursor))}>Try again</button></div>}
    {list ? <div className="xruby-chat-list"><h3>Your chats</h3>
      {!page.conversations.length && !busy && !error && <p>Your saved conversations will appear here.</p>}
      <ul>{page.conversations.map(c => <li key={c.id}><button type="button" onClick={() => workspace.select(c.id)}>
        <Icon name="supportChat" size={16} /><span><strong>{c.title || "New chat"}</strong>
          {c.preview && c.preview !== c.title && <small>{c.preview}</small>}</span>
        {Number.isFinite(Date.parse(c.updatedAt)) && <time dateTime={c.updatedAt} title={new Date(c.updatedAt).toLocaleString()}>
          {new Date(c.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time>}
      </button></li>)}</ul>
      {busy && <p role="status">Loading chats…</p>}
      {page.nextCursor && <button className="xruby-older" type="button" disabled={busy} onClick={() => {
        if (page.nextCursor) void workspace.loadList(page.nextCursor);
      }}>Load more chats</button>}
    </div> : <SupportThreadView key={workspace.selected} thread={thread} switching={workspace.starting} showLoadError={!error && !workspace.starting} />}
  </div>;
}
