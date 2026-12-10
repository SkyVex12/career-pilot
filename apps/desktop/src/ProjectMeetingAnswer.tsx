import { CodeAnswer, splitBlocks } from "./CodeAnswer";

interface MeetingAnswer {
  reply: string;
  evidence?: string;
}

// Older agents may wrap an otherwise useful reply. Match only an opening label or
// an introduction to quoted speech. A sentence such as "You should say goodbye"
// or a label in the middle of the answer remains literal.
const introductions = [
  "short answer", "suggested answer", "suggested response", "say this", "say something like", "here's what i'd say",
  ...["can", "could", "should"].flatMap(modal => [
    "here's what you " + modal + " say",
    ...["", " like", " like this", " something like", " something like this"].map(suffix => "you " + modal + " say" + suffix),
  ]),
];
// Reuse each supported heading for complete lines and split stream frames.
const evidenceHeadings = ["evidence", "sources", "supporting details"].flatMap(label => [
  label + ":", "**" + label + "**", "**" + label + "**:", "**" + label + ":**",
  ...["# ", "## ", "### ", "#### "].flatMap(mark => [mark + label, mark + label + ":"]),
]);
const headingForm = (line: string) => line.trimEnd().toLowerCase().replace(/^(#{1,4})[ \t]+/, "$1 ");

function withoutIntro(text: string, streaming: boolean): string {
  if (streaming && /^(?:\*{1,2}|#{1,4}[ \t]*)$/.test(text)) return "";
  const body = text.replace(/^(?:[ \t]*\r?\n)*(?:#{1,4}[ \t]+)?(?:\*\*)?/, "");
  const folded = body.toLowerCase().replace(/’/g, "'");
  for (const intro of introductions) {
    // Buffer only a still-ambiguous opening. As soon as a different word arrives,
    // the entire original sentence is displayed. Completed literal text always wins.
    if (streaming && intro.startsWith(folded)) return "";
    if (!folded.startsWith(intro)) continue;
    const rest = body.slice(intro.length);
    if (streaming && /^[*:\s.…]*$/.test(rest)) return "";
    const delimiter = /^(?:(?:\*\*)?:(?:\*\*)?|(?:\*\*)?[ \t]*\r?\n|,?[ \t]+(?=["“])|[ \t]*(?:\.{2,3}|…)(?=\s))\s*/.exec(rest);
    if (delimiter) return rest.slice(delimiter[0].length);
  }
  return text;
}

function insideCode(before: string) {
  const blocks = splitBlocks(before);
  const last = blocks[blocks.length - 1];
  return last?.kind === "code" && last.open;
}

export function meetingAnswerParts(text: string, streaming = false): MeetingAnswer {
  let reply = text;
  let evidence: string | undefined;
  for (const marker of text.matchAll(/^[^\r\n]+/gm)) {
    if (!evidenceHeadings.includes(headingForm(marker[0]))) continue;
    const before = text.slice(0, marker.index);
    if (before.trim() && !insideCode(before)) {
      reply = before.trimEnd();
      evidence = text.slice(marker.index + marker[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
      break;
    }
  }
  if (streaming && evidence === undefined) {
    // A split stream frame can end midway through the designated heading.
    const tail = /\r?\n([^\r\n]+)$/.exec(reply);
    const partial = tail && headingForm(tail[1]);
    if (tail && partial && evidenceHeadings.some(label => label.startsWith(partial))
        && !insideCode(reply.slice(0, tail.index))) {
      reply = reply.slice(0, tail.index).trimEnd();
    }
  }
  const first = withoutIntro(reply, streaming);
  if (first !== reply && (first.trim() || streaming)) {
    // Remove Markdown quote markers from an explicitly introduced draft. An
    // ordinary answer can quote another speaker or contain literal code.
    const unwrapped = withoutIntro(first, streaming).replace(/^(?:>(?:[ \t][^\r\n]*)?(?:\r?\n(?:[ \t]*\r?\n)*|$))+/, block =>
      block.replace(/^>[ \t]?/gm, ""));
    const pair = /^(?:"([^"]*)"|“([^“”]*)”)$/.exec(unwrapped.trimEnd());
    reply = pair ? pair[1] ?? pair[2] : unwrapped;
  }
  return { reply, evidence };
}

export function ProjectMeetingAnswer({ parts, streaming = false, showEvidence = false }: {
  parts: MeetingAnswer; streaming?: boolean; showEvidence?: boolean;
}) {
  return <div className="project-meeting-answer" dir="auto">
    {parts.reply && <div className="project-meeting-reply" role="group" aria-label="Meeting reply">
      <CodeAnswer text={parts.reply} streaming={streaming && parts.evidence === undefined} />
    </div>}
    {parts.evidence?.trim() && <details className="project-meeting-evidence" open={showEvidence}>
      <summary>Supporting evidence</summary>
      <CodeAnswer text={parts.evidence} streaming={streaming} />
    </details>}
  </div>;
}
