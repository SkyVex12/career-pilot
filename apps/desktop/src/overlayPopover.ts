import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

const OVERLAY_MENU_OPEN = "copilot:overlay-menu-open";

/** Opening a top-level toolbar menu dismisses its sibling. Selects inside a panel stay local. */
export function announceOverlayMenu(trigger: HTMLElement) {
  document.dispatchEvent(new CustomEvent(OVERLAY_MENU_OPEN, { detail: trigger }));
}

export function onOtherOverlayMenu(trigger: HTMLElement, close: () => void) {
  const otherOpened = (event: Event) => {
    if ((event as CustomEvent<HTMLElement>).detail !== trigger) close();
  };
  document.addEventListener(OVERLAY_MENU_OPEN, otherOpened);
  return () => document.removeEventListener(OVERLAY_MENU_OPEN, otherOpened);
}

/** A nonmodal panel anchored to its button. Outside clicks still reach their target;
 * Escape closes a nested select before the panel and returns focus to the opener. */
export function useOverlayPopover(
  open: boolean,
  close: () => void,
  trigger: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  align: "start" | "end" = "end",
  matchButtonWidth = false,
  preferredHeight?: number,
): CSSProperties {
  const fittedAnchor = useRef<DOMRect | null>(null);
  const [position, setPosition] = useState<CSSProperties>({ position: "fixed", visibility: "hidden" });
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      const button = trigger.current, content = panel.current;
      if (!button || !content) return;
      const anchor = button.getBoundingClientRect(), edge = 8, gap = 6;
      fittedAnchor.current = anchor;
      const preferredWidth = matchButtonWidth ? anchor.width : content.getBoundingClientRect().width || 312;
      const width = Math.min(preferredWidth, window.innerWidth - edge * 2);
      const below = window.innerHeight - anchor.bottom - gap - edge;
      const above = anchor.top - gap - edge;
      const up = below < (preferredHeight ?? Math.min(content.scrollHeight, 280)) && above > below;
      const maxHeight = Math.max(preferredHeight === undefined ? 80 : 0, up ? above : below);
      // Portals inside a dialog use its padding box, including when reduced motion removes its transform.
      const dialog = content.parentElement?.matches(".ui-dialog") ? content.parentElement : null;
      const origin = dialog?.getBoundingClientRect();
      const left = Math.max(edge, Math.min(align === "start" ? anchor.left : anchor.right - width, window.innerWidth - width - edge));
      const originTop = (origin?.top ?? 0) + (dialog?.clientTop ?? 0);
      const top = up ? Math.max(edge, anchor.top - gap - Math.min(content.scrollHeight, maxHeight)) : anchor.bottom + gap;
      // Pin an upward-opening picker by its bottom edge, even as its grid or validation message changes height.
      const vertical = up && preferredHeight !== undefined
        ? { bottom: (dialog ? originTop + dialog.clientHeight : window.innerHeight) - anchor.top + gap }
        : { top: top - originTop };
      setPosition({ position: dialog ? "absolute" : "fixed", visibility: "visible", width, maxWidth: "calc(100vw - 16px)", maxHeight,
        left: left - (origin?.left ?? 0) - (dialog?.clientLeft ?? 0),
        ...vertical,
      });
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    if (panel.current) observer?.observe(panel.current);
    if (trigger.current) observer?.observe(trigger.current);
    window.addEventListener("resize", fit);
    return () => { observer?.disconnect(); window.removeEventListener("resize", fit); };
  }, [open, trigger, panel, align, matchButtonWidth, preferredHeight]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (panel.current?.contains(target) || trigger.current?.contains(target) || target.closest?.(".ui-select-menu, .ui-toast-viewport")) return;
      close();
    };
    const escape = (event: KeyboardEvent) => {
      if ((event.target as Element | null)?.closest?.(".ui-dialog")) return;
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[role="combobox"][aria-expanded="true"]')) return;
      event.preventDefault();
      const restoreFocus = document.activeElement === document.body || panel.current?.contains(document.activeElement);
      close();
      if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    };
    const scroll = (event: Event) => {
      const target = event.target;
      // Transcript and answer panes scroll independently of the header button.
      if (!(target instanceof Node) || !target.contains(trigger.current)) return;
      // Scrolling the opener into view can dispatch its scroll event after the panel opens.
      const fitted = fittedAnchor.current, current = trigger.current?.getBoundingClientRect();
      if (fitted && current && fitted.top === current.top && fitted.left === current.left) return;
      close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("blur", close);
    };
  }, [open, close, trigger, panel]);
  return position;
}
