import { answerLines } from "./AnswerText";

const LABEL = /^(?:\*\*(Note to you:)\*\*|\*\*(Note to you)\*\*:|(Note to you:))(?=[\s]|$)/im;

/** A final, unquoted confirmation paragraph. Its label and body stay in reading order. */
function answerNote(text: string): { before: string; label: string; body: string } | null {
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

const sourceTag = String.raw`\[(?:n:[a-z0-9]{2,8}|private_brief:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\]`;
const sentenceSources = new RegExp(String.raw`([.!?])[ \t]+(?:${sourceTag}(?:[ \t]+${sourceTag})*)(?=[ \t]|$)`, "gi");

/** Remove sentence-end source tags while preserving literal technical examples. */
function withoutBracketSources(text: string): string {
  // Leave code, including unfinished fences, on its original reading surface.
  if (/`{3,}|~{3,}/.test(text)) return text;
  const lines = text.split(/(\r?\n)/);
  // A quoted example or code span may continue on a line with no delimiters.
  if (lines.length > 1 && lines.some(line =>
    (line.match(/["“”]/g)?.length ?? 0) % 2 ||
    (line.match(/`+/g)?.length ?? 0) % 2 || /(?:^|\s)['‘]/.test(line)
  )) return text;
  const sentences = lines.map((line) => {
    // Quoted examples, code spans, escapes, indented code and link destinations are literal.
    if (/^(?: {4}|\t|[ \t]*>)|[`“”"\\]|(?:^|\s)['‘]|\]\(/.test(line)) return line;
    const firstWord = line.search(/[\p{L}\p{N}]/u);
    return line.replace(
      sentenceSources,
      (full, punctuation: string, offset: number) => {
        if (firstWord < 0 || offset <= firstWord) return full;

        return punctuation;
      },
    );
  });
  return sentences.join("");
}

const providerId = String.raw`(?:n:[a-z0-9]{2,8}|private_brief:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|s[1-9][0-9]{0,2})`;
const providerToken = String.raw`\uE200(?:cite|filecite)(?:\uE202` + providerId + String.raw`){1,8}\uE201`;
const providerTokens = new RegExp(providerToken, "g");
const providerGroup = new RegExp(
  "([ \\t]*)(?:" + providerToken + "(?:(?:[ \\t]+|(?=\\uE200))" + providerToken + ")*)",
  "g",
);
const privateUse = /[\uE200\uE201\uE202]/;
const literalLine = /^(?: {4}|\t|[ \t]*>)|https?:\/\/|\]\(|\]\[|[*_]{2}|\$\$|<[^>\n]+>|\\|["“”]|(?:^|\s)['‘]/;
const literalWords = /\b(?:literal|literally|codepoint|unicode|syntax|marker|token|placeholder|identifier|locator|print|paste|copy|type|write|spell|emit|display|render|output|key|label|example|symbol|tag|string|quote|notation|verbatim)\b/i;
const noteHeading = /(?:^|\n)\s*(?:\*\*)?Note to you\b/i;

function withoutProviderMarkers(line: string): string {
  if (!line.includes("\uE200") || literalLine.test(line) || privateUse.test(line.replace(providerTokens, ""))) return line;
  // Inline code may be surrounded by ordinary prose. Unbalanced or compound
  // delimiters are ambiguous while streaming, so leave the complete line alone.
  if (line.includes("``")) return line;
  const spans = [...line.matchAll(/`[^`\n]+`/g)];
  if (spans.length * 2 !== (line.match(/`/g)?.length ?? 0)) return line;
  return line.replace(providerGroup, (found: string, gap: string, start: number) => {
    const end = start + found.length;
    if (spans.some(span => start < span.index + span[0].length && end > span.index)) return found;
    const before = line.slice(0, start);
    const after = line.slice(end);
    const followsSentence = /[.!?]$/.test(before);
    const precedesPunctuation = /^[.!?](?:[ \t]|$)/.test(after);
    if (followsSentence === precedesPunctuation || (followsSentence && !/^(?:[ \t]|$)/.test(after))) return found;
    if (!followsSentence && (!gap || !/[\p{L}\p{N})]$/u.test(before))) return found;
    if (literalWords.test(before) || (before.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 3) return found;

    return "";
  });
}

function withoutSpokenSources(text: string): string {
  const base = withoutBracketSources(text);
  if (!base.includes("\uE200") || /`{3,}|~{3,}/.test(base)) return base;
  const note = answerNote(base);
  if (!note && noteHeading.test(base)) return base;
  const publicPart = note?.before ?? base;
  const lines = publicPart.split(/(\r?\n)/);
  if (lines.length > 1 && lines.some(line =>
    (line.match(/["“”]/g)?.length ?? 0) % 2 ||
    (line.match(/`+/g)?.length ?? 0) % 2 || /(?:^|\s)['‘]/.test(line)
  )) return base;
  const revised = lines.map(withoutProviderMarkers).join("") + base.slice(publicPart.length);
  if (revised === base) return base;
  const revisedNote = answerNote(revised);
  if (revisedNote?.label !== note?.label || revisedNote?.body !== note?.body) return base;
  return revised;
}

/** Use the answer's spoken text in both live narration and History replay. */
export function spokenAnswerText(text: string): string {
  return answerLines(withoutSpokenSources(text)).join("\n");
}
