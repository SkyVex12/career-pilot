import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri, rest, type SupportChatMessage, type WorkspaceRequestScope } from "./api";
import brandMark from "./assets/xruby-family-mark.svg";
import { Icon } from "./ui/Icon";

export function XRubyMark({ size = 18 }: { size?: number }) {
  return <img className="xruby-mark" src={brandMark} width={size} height={size} alt="" />;
}

function StaffAvatar({ name, photo }: { name: string; photo?: string | null }) {
  const [failed, setFailed] = useState("");
  if (photo && photo !== failed && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(photo))
    return <img src={photo} alt="" onError={() => setFailed(photo)} />;
  return <>{name.trim().split(/\s+/u).slice(0, 2).map(part => Array.from(part)[0]).join("").toLocaleUpperCase()}</>;
}

function Attachment({ image, scope }: { image: NonNullable<SupportChatMessage["image"]>; scope: WorkspaceRequestScope }) {
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const holder = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        const file = await rest.supportImage(scope, image.id);
        if (!file?.dataUrl.startsWith("data:" + image.mimeType + ";base64,")) throw new Error("Invalid image");
        if (active) setSrc(file.dataUrl);
      } catch { if (active) setFailed(true); }
    };
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "undefined" || !holder.current) void read();
    else {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void read(); }
      }, { rootMargin: "200px" });
      observer.observe(holder.current);
    }
    return () => { active = false; observer?.disconnect(); };
  }, [image.id, image.mimeType, scope, retry]);
  return <div ref={holder} className="xruby-attachment">
    {failed ? <button type="button" onClick={() => { setFailed(false); setRetry(r => r + 1); }}>Retry image</button> :
      <button type="button" disabled={!src} aria-label="Expand attached image" onClick={() => dialog.current?.showModal()}>
        {src ? <img src={src} alt="Attached image" /> : "Loading image…"}
      </button>}
    {src && <dialog ref={dialog} className="xruby-image-dialog" aria-label="Attached image"
      onKeyDown={e => { if (e.key === "Escape") e.stopPropagation(); }}>
      <button type="button" aria-label="Close image" onClick={() => dialog.current?.close()}><Icon name="close" size={17} /></button>
      <img src={src} alt="Full-size attachment" />
    </dialog>}
  </div>;
}

function sourceUrl(input?: string) {
  // The desktop opener accepts https destinations on the product's own domains.
  if (!input || /[\\\s]/.test(input) || input.startsWith("//") || !/^(?:https:\/\/|\/)/.test(input)) return;
  try {
    const url = new URL(input, "https://xruby.tech");
    if (url.origin === "https://xruby.tech" && !url.username && !url.password) return url.href;
    if (url.href === "https://career-os-delta.vercel.app/login") return url.href;
  } catch { /* A plain title still identifies the source. */ }
}

export function ChatMessage({ message, scope, continuation = false, children }: {
  message: Pick<SupportChatMessage, "role" | "text" | "authorName" | "authorAvatarUrl" | "sources" | "image">;
  scope: WorkspaceRequestScope; continuation?: boolean; children?: ReactNode;
}) {
  const [linkError, setLinkError] = useState("");
  const { role, text, image, sources } = message;
  if (role === "system") return <p className="xruby-system"><span>{text}</span></p>;
  const name = role === "user" ? "You" : role === "staff" ? message.authorName?.trim() || "XRuby support" : "XRuby";
  return <div className="xruby-message" data-sender={role} data-continuation={continuation}>
    {!continuation && <span className="xruby-avatar" aria-hidden="true">
      {role === "user" ? <Icon name="user" size={14} /> : role === "assistant" ? <XRubyMark size={18} /> :
        <StaffAvatar name={name} photo={message.authorAvatarUrl} />}
    </span>}
    <div className="xruby-message-main">
      <span className={continuation ? "xruby-sr" : "xruby-sender-name"}>{name}</span>
      <div className="xruby-message-text">
        {image && <Attachment scope={scope} image={image} />}
        {text && <p>{text}</p>}
        {children}
      </div>
      {!!sources?.length && <div className="xruby-sources" aria-label="Related links">{sources.map((source, i) => {
        const href = sourceUrl(source.url);
        return href ? <a key={i} href={href} target="_blank" rel="noopener noreferrer" onClick={e => {
          if (inTauri) { e.preventDefault(); void invoke("plugin:opener|open_url", { url: href })
            .catch(() => setLinkError("Couldn’t open this link in your browser.")); }
        }}><Icon name={source.kind === "action" ? "externalLink" : "document"} size={12} />{source.title}</a>
          : <span key={i}>{source.title}</span>;
      })}</div>}
      {linkError && <small role="alert">{linkError}</small>}
    </div>
  </div>;
}
