import * as Dialog from "@radix-ui/react-dialog";
import { invoke } from "@tauri-apps/api/core";
import { useRef, useState, type ReactNode } from "react";
import { inTauri } from "./api";
import { NotificationScope } from "./ui/NotificationScope";
import { Icon } from "./ui/Icon";
import "./application-drawer.css";

export function ApplicationDrawer({ open, preview, onClose, restoreFocus, children }: {
  open: boolean; preview: boolean; onClose: () => void; restoreFocus: () => void; children: ReactNode;
}) {
  const lastControl = useRef<HTMLElement | null>(null);
  return <Dialog.Root open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="application-drawer-scrim" />
      <Dialog.Content className="ui-dialog application-drawer" aria-describedby={undefined}
        onCloseAutoFocus={event => { event.preventDefault(); lastControl.current = null; restoreFocus(); }}
        onFocusCapture={event => {
          const target = event.target, sheet = event.currentTarget;
          if (!(target instanceof HTMLElement) || target.closest(".ui-dialog") !== sheet) return;
          if (target === sheet) {
            // A nested confirmation can return to the sheet after its menu item has been removed.
            const control = lastControl.current;
            if (control?.isConnected && !control.closest("[inert], [hidden]")) control.focus({ preventScroll: true });
          } else {
            lastControl.current = target.closest(".ui-menu-wrap")?.querySelector<HTMLElement>('button[aria-haspopup="menu"]') ?? target;
          }
        }}
        onEscapeKeyDown={event => {
          const target = event.target instanceof Element ? event.target : null;
          const sheet = target?.closest(".application-drawer");
          if (target?.closest('[role="menu"], [role="listbox"]') || sheet?.querySelector('[role="combobox"][aria-expanded="true"]')) event.preventDefault();
        }}>
        <NotificationScope>
          <section className="application-drawer-content" aria-label={preview ? "Application preview" : "Application"}>
            <header className="application-drawer-toolbar">
              <span className="application-drawer-title"><Icon name="briefcase" size={17} /><Dialog.Title>Application details</Dialog.Title></span>
              <Dialog.Close className="ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost" aria-label="Close application details">
                <Icon name="close" size={17}/>
              </Dialog.Close>
            </header>
            <div className="application-drawer-scroll prep-record">{children}</div>
          </section>
        </NotificationScope>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function PostingLink({ url }: { url?: string | null }) {
  const [error, setError] = useState<string | null>(null);
  let posting: URL;
  try { posting = new URL(url ?? ""); } catch { return null; }
  if (!["http:", "https:"].includes(posting.protocol) || !posting.hostname || posting.username || posting.password) return null;
  return <><a className="application-posting-link" href={posting.href} target="_blank" rel="noopener noreferrer"
    onClick={event => {
      if (!inTauri) return;
      event.preventDefault();
      setError(null);
      void invoke("open_application_posting", { url: posting.href }).catch(reason => setError(String(reason)));
    }}>Job posting <Icon name="externalLink" size={13} /></a>
    {error && <span role="alert">Could not open the job posting. {error}</span>}</>;
}
