// Dialogs (Radix: focus trap, Esc, focus returned on close) and toasts (a live region).
import * as AlertDialog from "@radix-ui/react-alert-dialog";
import * as RadixDialog from "@radix-ui/react-dialog";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, cx } from "./Button";
import { Input } from "./Field";
import { NotificationScope, SessionNotificationsQuiet } from "./NotificationScope";

/** Remembers what had focus when a dialog opened, and gives it back when it closes (the dialogs
 * open from our own buttons, not from a Radix trigger). */
function useReturnFocus(open: boolean, target?: RefObject<HTMLElement | null>) {
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }, [open]);
  return (e: Event) => {
    const el = target?.current ?? opener.current;
    if (el && el.isConnected) {
      e.preventDefault();
      el.focus();
    }
  };
}

function handleDialogEscape(event: KeyboardEvent) {
  if (!(event.target instanceof Element)) return;
  const dialog = event.target.closest(".ui-dialog");
  if (!dialog) return;
  // Nested selects and menus handle Escape before their containing dialog.
  if (event.target.closest('[role="menu"]') || dialog.querySelector('[role="combobox"][aria-expanded="true"]')) {
    event.preventDefault();
  }
}

export function Dialog({
  open,
  onOpenChange,
  title,
  titleLabel,
  returnFocusRef,
  description,
  children,
  footer,
  size = "md",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /** Accessible heading when the visible title also contains a separate action. */
  titleLabel?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
}) {
  const returnFocus = useReturnFocus(open, returnFocusRef);
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="ui-scrim" />
        <RadixDialog.Content className={cx("ui-dialog", "ui-dialog-window", `ui-dialog-${size}`)} onCloseAutoFocus={returnFocus}
          onEscapeKeyDown={handleDialogEscape}>
          <NotificationScope>
          <div className="ui-dialog-head">
            <RadixDialog.Title className="ui-dialog-title" aria-label={titleLabel}>{title}</RadixDialog.Title>
            <RadixDialog.Close className="ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost" aria-label="Close">
              <span aria-hidden="true">✕</span>
            </RadixDialog.Close>
          </div>
          {description ? (
            <RadixDialog.Description className="ui-dialog-desc">{description}</RadixDialog.Description>
          ) : (
            <RadixDialog.Description className="ui-visually-hidden">{typeof title === "string" ? title : "Dialog"}</RadixDialog.Description>
          )}
          <div className="ui-dialog-body">{children}</div>
          {footer && <div className="ui-dialog-foot">{footer}</div>}
          </NotificationScope>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

/** Asks before something that cannot be undone. With `typed`, the user types that word or name
 * first. The confirm button is not focused first: Enter alone never deletes. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  confirmLabel,
  returnFocusRef,
  cancelLabel = "Cancel",
  danger = true,
  allowWindowDrag = false,
  typed,
  onConfirm,
  extra,
  secondaryAction,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  children?: ReactNode;
  confirmLabel: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  cancelLabel?: string;
  danger?: boolean;
  /** Keep a frameless window movable while the modal covers its usual drag handle. */
  allowWindowDrag?: boolean;
  typed?: string;
  /** May return a promise: the dialog stays open and busy until it settles, and shows its error. */
  onConfirm: () => unknown;
  /** More choices between Cancel and the confirm button. */
  extra?: ReactNode;
  /** A second completion choice with the same pending and error handling as the main action. */
  secondaryAction?: { label: string; onConfirm: () => unknown };
}) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState<"primary" | "secondary" | null>(null);
  const busy = pending !== null;
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const returnFocus = useReturnFocus(open, returnFocusRef);
  const ok = !typed || text.trim().toLowerCase() === typed.trim().toLowerCase();
  const change = (o: boolean) => {
    if (busy) return;
    if (!o) {
      setText("");
      setError(null);
    }
    onOpenChange(o);
  };
  const confirm = async (choice: "primary" | "secondary") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(choice);
    setError(null);
    try {
      await (choice === "secondary" ? secondaryAction?.onConfirm() : onConfirm());
      setText("");
      onOpenChange(false);
    } catch (e) {
      setError(String(e));
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  };
  return (
    <AlertDialog.Root open={open} onOpenChange={change}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="ui-scrim" data-native-drag-region={allowWindowDrag ? "" : undefined} />
        <AlertDialog.Content className={cx("ui-dialog", "ui-confirm", extra || secondaryAction ? "ui-dialog-md" : "ui-dialog-sm")} onCloseAutoFocus={returnFocus} onEscapeKeyDown={handleDialogEscape}>
          <NotificationScope>
          <AlertDialog.Title className="ui-dialog-title" data-native-drag-region={allowWindowDrag ? "header" : undefined}>{title}</AlertDialog.Title>
          <AlertDialog.Description asChild>
            <div className="ui-dialog-desc">{children}</div>
          </AlertDialog.Description>
          {typed && (
            <div className="ui-field">
              <label className="ui-field-label" htmlFor="ui-confirm-typed">
                Type <b>{typed}</b> to confirm
              </label>
              <Input id="ui-confirm-typed" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} />
            </div>
          )}
          {error && <p className="ui-field-error" role="alert">{error}</p>}
          <div className="ui-dialog-foot">
            <AlertDialog.Cancel asChild>
              <Button variant="ghost" disabled={busy}>
                {cancelLabel}
              </Button>
            </AlertDialog.Cancel>
            {extra}
            {secondaryAction && (
              <Button disabled={busy} loading={pending === "secondary"} onClick={() => void confirm("secondary")}>
                {secondaryAction.label}
              </Button>
            )}
            <Button variant={danger ? "danger" : "primary"} disabled={!ok || busy} loading={pending === "primary"} onClick={() => void confirm("primary")}>
              {confirmLabel}
            </Button>
          </div>
          </NotificationScope>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export type ToastTone = "success" | "info" | "error";
interface ToastItem {
  id: number;
  tone: ToastTone;
  text: ReactNode;
  action?: { label: string; onClick: () => void };
}

const ToastContext = createContext<(t: Omit<ToastItem, "id">) => void>(() => {});

/** `toast({ tone, text, action })`: success and info leave after 5 s (paused while hovered or
 * focused), errors stay until dismissed. Announced politely; errors assertively. */
export function useToast() {
  return useContext(ToastContext);
}

let nextToast = 1;
const TOAST_MS = 5000;

export function ToastProvider({ children, persistent, quiet = false }: { children: ReactNode; persistent?: ReactNode; quiet?: boolean }) {
  const muted = useRef(quiet);
  muted.current = quiet;
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => { if (quiet) setItems([]); }, [quiet]);
  const push = useCallback((t: Omit<ToastItem, "id">) => {
    if (muted.current) return;
    setItems((cur) => [...cur.slice(-2), { ...t, id: nextToast++ }]);
  }, []);
  const remove = useCallback((id: number) => setItems((cur) => cur.filter((t) => t.id !== id)), []);
  return (
    <SessionNotificationsQuiet.Provider value={quiet}><ToastContext.Provider value={push}>
      <NotificationScope notices={!quiet && <>
        {persistent}
        <div aria-live="polite" className="ui-toast-region">
          {items
            .filter((t) => t.tone !== "error")
            .map((t) => (
              <Toast key={t.id} item={t} onClose={() => remove(t.id)} />
            ))}
        </div>
        <div aria-live="assertive" className="ui-toast-region">
          {items
            .filter((t) => t.tone === "error")
            .map((t) => (
              <Toast key={t.id} item={t} onClose={() => remove(t.id)} />
            ))}
        </div>
      </>}>
        {children}
      </NotificationScope>
    </ToastContext.Provider></SessionNotificationsQuiet.Provider>
  );
}

function Toast({ item, onClose }: { item: ToastItem; onClose: () => void }) {
  const [paused, setPaused] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (item.tone === "error" || paused) return;
    const t = setTimeout(() => closeRef.current(), TOAST_MS);
    return () => clearTimeout(t);
  }, [item.tone, paused]);
  return (
    <div
      className={cx("ui-toast", `ui-toast-${item.tone}`)}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="ui-toast-icon" aria-hidden="true">
        {item.tone === "success" ? "✓" : item.tone === "error" ? "✕" : "ℹ"}
      </span>
      <div className="ui-toast-text">{item.text}</div>
      {item.action && (
        <button
          type="button"
          className="ui-btn ui-btn-link ui-btn-sm"
          onClick={() => {
            item.action?.onClick();
            onClose();
          }}
        >
          <span className="ui-btn-label">{item.action.label}</span>
        </button>
      )}
      <button type="button" className="ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost" aria-label="Dismiss" onClick={onClose}>
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  );
}
