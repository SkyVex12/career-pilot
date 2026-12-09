import { useLayoutEffect, useRef, type KeyboardEventHandler, type RefObject } from "react";
import { Icon } from "./ui/Icon";
import "./supportDraftField.css";

type SupportDraftProps = {
  draft: string;
  onChange: (value: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onKeyDown: KeyboardEventHandler<HTMLTextAreaElement>;
  pending: boolean;
  maxLength: number;
  hasImage: boolean;
  readOnly: boolean;
  onPickImage: () => void;
  onPasteImages: (files: File[]) => void;
  onBlur: () => void;
  placeholder: string;
};

const maxFieldHeight = 64;

function setFieldHeight(field: HTMLTextAreaElement | null, measuredHeight: number) {
  if (!field || !measuredHeight) return;
  field.style.height = Math.min(measuredHeight, maxFieldHeight) + "px";
  field.style.overflowY = measuredHeight > maxFieldHeight ? "auto" : "hidden";
}

export function SupportDraftField({ draft, onChange, inputRef, onKeyDown, pending, maxLength,
  hasImage, readOnly, onPickImage, onPasteImages, onBlur, placeholder }: SupportDraftProps) {
  const mirror = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    setFieldHeight(inputRef.current, mirror.current?.offsetHeight ?? 0);
  }, [draft, inputRef]);
  useLayoutEffect(() => {
    const measure = mirror.current;
    if (!measure) return;
    const fit = () => setFieldHeight(inputRef.current, measure.offsetHeight);
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", fit);
      return () => window.removeEventListener("resize", fit);
    }
    // The mirror wraps at the editor's width independently of the animated height.
    const observer = new ResizeObserver(fit);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [inputRef]);

  const showCount = draft.length >= maxLength - 50;
  return <>
    <div className="xruby-compose-field">
      <button type="button" className="xruby-attach" aria-label="Attach image" title="Attach an image" disabled={pending} onClick={onPickImage}>
        <Icon name="paperclip" size={16} />
      </button>
      <div className="xruby-draft-input">
        <div className="xruby-draft-mirror" ref={mirror} aria-hidden="true">{draft}{"\u200b"}</div>
        <textarea ref={inputRef} rows={1} readOnly={readOnly} maxLength={maxLength} value={draft} onChange={event => onChange(event.target.value)}
          onKeyDown={onKeyDown} onBlur={onBlur} onPaste={event => {
            const files = Array.from(event.clipboardData.files);
            if (files.length) { event.preventDefault(); if (!pending) onPasteImages(files); }
          }} aria-label="Your question" placeholder={placeholder} />
      </div>
      <button className="xruby-send" type="submit" disabled={pending || (!draft.trim() && !hasImage)} aria-label="Send message">
        <Icon name="arrow" size={17} />
      </button>
    </div>
    <div className="xruby-counter" data-visible={showCount} aria-hidden={!showCount}>
      <small>{draft.length} / {maxLength}</small>
    </div>
  </>;
}
