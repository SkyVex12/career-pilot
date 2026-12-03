import { answerNote } from "./answerNote.ts";

const sourceTag = String.raw`\[(?:n:[a-z0-9]{2,8}|private_brief:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\]`;
const sentenceSources = new RegExp(String.raw`([.!?])[ \t]+(${sourceTag}(?:[ \t]+${sourceTag})*)(?=[ \t]|$)`, "gi");

/** Move sentence-end source tags to the source line without rewriting technical examples. */
function bracketSources(text: string): { text: string; ids: string[] } {
  const ids = new Set<string>();
  // Leave code, including unfinished fences, on its original reading surface.
  if (/`{3,}|~{3,}/.test(text)) return { text, ids: [] };
  const lines = text.split(/(\r?\n)/);
  // A quoted example or code span may continue on a line with no delimiters.
  if (lines.length > 1 && lines.some(line =>
    (line.match(/["“”]/g)?.length ?? 0) % 2 ||
    (line.match(/`+/g)?.length ?? 0) % 2 || /(?:^|\s)['‘]/.test(line)
  )) return { text, ids: [] };
  const sentences = lines.map((line) => {
    // Quoted examples, code spans, escapes, indented code and link destinations are literal.
    if (/^(?: {4}|\t|[ \t]*>)|[`“”"\\]|(?:^|\s)['‘]|\]\(/.test(line)) return line;
    const firstWord = line.search(/[\p{L}\p{N}]/u);
    return line.replace(
      sentenceSources,
      (full, punctuation: string, tags: string, offset: number) => {
        if (firstWord < 0 || offset <= firstWord) return full;
        for (const tag of tags.split(/[ \t]+/)) ids.add(tag);
        return punctuation;
      },
    );
  });
  return { text: sentences.join(""), ids: [...ids] };
}

const providerId = String.raw`(?:n:[a-z0-9]{2,8}|private_brief:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|s[1-9][0-9]{0,2})`;
const providerToken = String.raw`\uE200(?:cite|filecite)(?:\uE202` + providerId + String.raw`){1,8}\uE201`;
const providerTokens = new RegExp(providerToken, "g");
const providerGroup = new RegExp(
  "([ \\t]*)(" + providerToken + "(?:(?:[ \\t]+|(?=\\uE200))" + providerToken + ")*)",
  "g",
);
const privateUse = /[\uE200\uE201\uE202]/;
const literalLine = /^(?: {4}|\t|[ \t]*>)|https?:\/\/|\]\(|\]\[|[*_]{2}|\$\$|<[^>\n]+>|\\|["“”]|(?:^|\s)['‘]/;
const literalWords = /\b(?:literal|literally|codepoint|unicode|syntax|marker|token|placeholder|identifier|locator|print|paste|copy|type|write|spell|emit|display|render|output|key|label|example|symbol|tag|string|quote|notation|verbatim)\b/i;
const noteHeading = /(?:^|\n)\s*(?:\*\*)?Note to you\b/i;

function moveProviderLine(line: string, ids: Set<string>): string {
  if (!line.includes("\uE200") || literalLine.test(line) || privateUse.test(line.replace(providerTokens, ""))) return line;
  // Inline code may be surrounded by ordinary prose. Unbalanced or compound
  // delimiters are ambiguous while streaming, so leave the complete line alone.
  if (line.includes("``")) return line;
  const spans = [...line.matchAll(/`[^`\n]+`/g)];
  if (spans.length * 2 !== (line.match(/`/g)?.length ?? 0)) return line;
  return line.replace(providerGroup, (found: string, gap: string, tokens: string, start: number) => {
    const end = start + found.length;
    if (spans.some(span => start < span.index + span[0].length && end > span.index)) return found;
    const before = line.slice(0, start);
    const after = line.slice(end);
    const followsSentence = /[.!?]$/.test(before);
    const precedesPunctuation = /^[.!?](?:[ \t]|$)/.test(after);
    if (followsSentence === precedesPunctuation || (followsSentence && !/^(?:[ \t]|$)/.test(after))) return found;
    if (!followsSentence && (!gap || !/[\p{L}\p{N})]$/u.test(before))) return found;
    if (literalWords.test(before) || (before.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 3) return found;
    for (const token of tokens.matchAll(providerTokens)) ids.add(token[0]);
    return "";
  });
}

export function spokenSources(text: string): { text: string; ids: string[] } {
  const base = bracketSources(text);
  if (!base.text.includes("\uE200") || /`{3,}|~{3,}/.test(base.text)) return base;
  const note = answerNote(base.text);
  if (!note && noteHeading.test(base.text)) return base;
  const publicPart = note?.before ?? base.text;
  const lines = publicPart.split(/(\r?\n)/);
  if (lines.length > 1 && lines.some(line =>
    (line.match(/["“”]/g)?.length ?? 0) % 2 ||
    (line.match(/`+/g)?.length ?? 0) % 2 || /(?:^|\s)['‘]/.test(line)
  )) return base;
  const ids = new Set(base.ids);
  const revised = lines.map(line => moveProviderLine(line, ids)).join("") + base.text.slice(publicPart.length);
  if (revised === base.text) return base;
  const revisedNote = answerNote(revised);
  if (revisedNote?.label !== note?.label || revisedNote?.body !== note?.body) return base;
  return { text: revised, ids: [...ids] };
}

const providerLabel = new RegExp("^" + providerToken + "$");

/** Identifiers in the answer remain separate from source labels supplied by the gateway. */
export function describeAnswerMarker(raw: string): { text: string; accessibilityLabel: string } {
  if (!providerLabel.test(raw)) return { text: raw, accessibilityLabel: raw };
  const [name, ...identifiers] = raw.slice(1, -1).split("\uE202");
  const kind = name === "filecite" ? "File citation" : "Citation";
  return {
    text: kind + " · " + identifiers.join(", "),
    accessibilityLabel: "Answer marker from the generated text, " + kind.toLowerCase() + ", " +
      identifiers.join(", ") + ". Source unverified.",
  };
}
