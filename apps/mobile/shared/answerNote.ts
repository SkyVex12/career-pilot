// Both clients render this convention. Keep this pure module inside the standalone phone bundle.
const LABEL = /^(?:\*\*(Note to you:)\*\*|\*\*(Note to you)\*\*:|(Note to you:))(?=[\s]|$)/im;

/** A final, unquoted confirmation paragraph. Its label and body stay in reading order. */
export function answerNote(text: string): { before: string; label: string; body: string } | null {
  const marker = LABEL.exec(text);
  if (!marker) return null;
  const before = text.slice(0, marker.index);
  const body = text.slice(marker.index + marker[0].length);
  // Leave code examples and ambiguous continuation lines to their normal renderer.
  const precedingParagraph = before.split(/\r?\n[ \t]*\r?\n/).pop() ?? "";
  if (/\x60{3}|~{3}/.test(text) || /(?:^|\n)[ \t]*>|[\x60]|["“‘]\s*$/.test(precedingParagraph)) return null;
  if (/\r?\n[ \t]*\r?\n[\s\S]*\S/.test(body.trimStart())) return null;
  return { before, label: marker[1] ?? (marker[2] ? marker[2] + ":" : marker[3]), body };
}
