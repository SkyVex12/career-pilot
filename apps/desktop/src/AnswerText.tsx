// Streamed answer text: bullet lines as a list, citation ids and legacy suggestion
// notation omitted. While a pass is still writing, a caret follows the last word;
// a bullet appears only with its first word.
import { answerNote } from "../../mobile/shared/answerNote";
import { describeAnswerMarker, spokenSources } from "../../mobile/shared/spokenSources";

const CITE = /[ \t]*\[n:[0-9a-z]+\]/gi;
/** The end of a streaming line that may be a citation still being written: "[", "[n", "[n:3f". */
const CITE_PARTIAL = /[ \t]*\[(n(:[0-9a-z]*)?)?$/i;
const SUGGESTED = /[ \t]*\[~\]/g;
const SUGGESTED_PARTIAL = /[ \t]*\[~$/;
const BULLET = /^\s*[-*•]\s+/;
/** A line that is only a bullet's marker so far ("-" or "- "), still waiting for its words. */
const MARKER_ONLY = /^\s*[-*•]\s*$/;

/** Omit legacy suggestion notation from a prose token, without adding styling. */
export function withoutSuggestionMarkers(text: string, streaming = false): string {
  const out = text.replace(SUGGESTED, "");
  return streaming ? out.replace(SUGGESTED_PARTIAL, "") : out;
}

/** A readable line, without citations or legacy suggestion notation. */
export function readableLine(text: string, streaming = false): string {
  const out = text.replace(CITE, "");
  return withoutSuggestionMarkers(streaming ? out.replace(CITE_PARTIAL, "") : out, streaming);
}

/** The lines worth drawing: no empty notation-only row or bullet without words. */
export function answerLines(text: string, streaming = false): string[] {
  const lines = text.split("\n").filter((line) => line.trim() && !MARKER_ONLY.test(line));
  return lines
    .map((line, i) => readableLine(line, streaming && i === lines.length - 1))
    .filter((line) => line.trim() && !MARKER_ONLY.test(line));
}

const Caret = () => <span className="ov-caret" aria-hidden="true" />;

export function AnswerText({ text, streaming = false, showConfirmation = false }: { text: string; streaming?: boolean; showConfirmation?: boolean }) {
  const hasProviderMarker = text.includes("\uE200");
  const note = showConfirmation || hasProviderMarker ? answerNote(text) : null;
  const publicText = note?.before ?? text;
  const spoken = hasProviderMarker ? spokenSources(publicText) : null;
  const moved = spoken?.ids.some(id => id.startsWith("\uE200")) ? spoken : null;
  const before = moved?.text ?? publicText;
  const separateNote = showConfirmation && note;
  const body = separateNote ? before : before + text.slice(publicText.length);
  return <>
    {(!separateNote || before.trim()) && <AnswerBody text={body} streaming={streaming && !separateNote} />}
    {separateNote && <div role="note" className="ov-answer-confirmation"><AnswerBody text={separateNote.label + separateNote.body} streaming={streaming} /></div>}
    {moved && <details className="ov-answer-markers">
      <summary>Unverified answer markers</summary>
      {moved.ids.map(id => <div key={id}>{describeAnswerMarker(id).text}</div>)}
    </details>}
  </>;
}

function AnswerBody({ text, streaming }: { text: string; streaming: boolean }) {
  const lines = answerLines(text, streaming);
  const last = lines.length - 1;
  if (lines.length > 0 && lines.every((l) => BULLET.test(l))) {
    return (
      <ul className="bullets">
        {lines.map((l, i) => (
          <li key={i}>
            <span>{l.replace(BULLET, "")}</span>
            {streaming && i === last && <Caret />}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="prose">
      {lines.map((l, i) => (
        <p key={i}>
          <span>{l.replace(BULLET, "• ")}</span>
          {streaming && i === last && <Caret />}
        </p>
      ))}
    </div>
  );
}
