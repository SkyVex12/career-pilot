import type { SessionView } from "./session";
import { isScreenQuestion } from "./session";
import { remoteSpeakerLabel, transcriptTurns } from "./transcript";

export type ProjectMeeting = Pick<SessionView, "sessionId" | "meetingWorkspace" | "questions" | "transcript" | "timeline">;
export const MEETING_CONTEXT_LIMIT = 512_000;

/** Freeze the discussion at dispatch, independently of which speakers the overlay displays. */
export function meetingDiscussion(meeting: ProjectMeeting, currentQuestionId?: string): string | undefined {
  const lines = new Map(meeting.transcript.map(line => [line.key, line]));
  const questions = new Map(meeting.questions.map(question => [question.id, question]));
  const discussion: string[] = [];
  let lastSpeech = "";
  let selectedAt: number | undefined;
  for (const entry of meeting.timeline) {
    if (entry.kind === "question") {
      const question = questions.get(entry.id);
      if (!question || question.cancelled || question.speculative || isScreenQuestion(question)) continue;
      if (question.id === currentQuestionId) {
        selectedAt = discussion.length;
        continue;
      }
      const text = question.text.trim();
      // Spoken detections usually repeat what the transcript already says.
      if (text && text !== lastSpeech) discussion.push((selectedAt === undefined ? "Earlier question: " : "Later question: ") + text);
      continue;
    }
    const line = lines.get(entry.key);
    if (!line || (line.channel !== "me" && line.channel !== "them")) continue;
    for (const turn of transcriptTurns(line)) {
      const text = turn.text.trim();
      if (!text) continue;
      const who = line.channel === "me" ? "Participant" : remoteSpeakerLabel(turn.speakerId);
      discussion.push(who + (line.final ? ": " : " (in progress): ") + text);
      lastSpeech = text;
    }
  }
  // A card may be opened after the subject changes. Preserve its position while retaining later speech.
  if (selectedAt !== undefined && selectedAt < discussion.length) {
    discussion.splice(selectedAt, 0, "[Selected meeting question]");
  }
  const text = discussion.join("\n");
  // Count Unicode scalars when UTF-16 length alone can't establish that the snapshot fits.
  if (text.length > MEETING_CONTEXT_LIMIT) {
    let characters = 0;
    for (const _ of text) {
      if (++characters > MEETING_CONTEXT_LIMIT) {
        throw new Error("This meeting exceeds the 512,000-character Project AI limit. The question and discussion have not been sent.");
      }
    }
  }
  return text || undefined;
}
