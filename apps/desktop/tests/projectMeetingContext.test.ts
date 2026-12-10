import { expect, it } from "vitest";
import { MEETING_CONTEXT_LIMIT, meetingDiscussion, type ProjectMeeting } from "../src/projectMeetingContext";
import type { QuestionView, TranscriptLine } from "../src/session";

function question(id: string, text: string, changes: Partial<QuestionView> = {}): QuestionView {
  const pass = { text: "", done: false, error: null, source: null, refs: [] };
  return { id, text, type: "technical", confidence: 1, speculative: false, cancelled: false,
    fast: pass, deep: pass, deepRequested: false, ...changes };
}

const line = (key: string, channel: string, text: string, final = true): TranscriptLine => ({ key, channel, text, final });

it("takes the discussion in meeting order with participant, diarized and in-progress speech", () => {
  const first = line("mine", "me", "We are reviewing the staging rollout.");
  const partial = { ...line("mixed", "them", "When is it due? Next Friday.", false),
    speakerRuns: [{ speaker_id: 3, text: "When is it due?" }, { speaker_id: 1, text: "Next Friday." }] };
  const last = line("latest", "them", "I can take the rerun.");
  const meeting: ProjectMeeting = {
    sessionId: "rollout", transcript: [last, partial, first], questions: [
      question("latest", "Who can rerun it?"), question("earlier", "What failed in staging?"),
    ],
    timeline: [
      { kind: "line", key: first.key }, { kind: "question", id: "earlier" }, { kind: "line", key: partial.key },
      { kind: "question", id: "latest" }, { kind: "line", key: last.key },
    ],
  };
  expect(meetingDiscussion(meeting, "latest")).toBe([
    "Participant: We are reviewing the staging rollout.", "Earlier question: What failed in staging?",
    "Speaker 3 (in progress): When is it due?", "Speaker 1 (in progress): Next Friday.",
    "[Selected meeting question]", "Them: I can take the rerun.",
  ].join("\n"));
});

it("distinguishes identical question cards across a topic change without losing subsequent discussion", () => {
  const words = ["Reviewing Billing Finch.", "Did it ship?", "Moving to Reporting Marmot.", "Did it ship?"];
  const transcript = words.map((text, i) => line(String(i), "them", text));
  const questions = [question("billing", words[1]), question("reporting", words[3])];
  const meeting: ProjectMeeting = { sessionId: "release", transcript, questions, timeline: [
    { kind: "line", key: "0" }, { kind: "line", key: "1" }, { kind: "question", id: "billing" },
    { kind: "line", key: "2" }, { kind: "line", key: "3" }, { kind: "question", id: "reporting" },
  ] };
  const spoken = words.map(word => "Them: " + word);
  expect(meetingDiscussion(meeting, "billing")).toBe([
    ...spoken.slice(0, 2), "[Selected meeting question]", ...spoken.slice(2),
  ].join("\n"));
  expect(meetingDiscussion(meeting, "reporting")).toBe(spoken.join("\n"));
});

it("includes accepted questions and excludes duplicate speech detections, tentative and cancelled questions, and screen content", () => {
  const speech = line("spoken", "them", "Where are the logs?");
  const questions = [
    question("duplicate", speech.text), question("first", "Which region is affected?"),
    question("tentative", "Is this DNS?", { speculative: true }), question("cancelled", "Do we page someone?", { cancelled: true }),
    question("screen", "Screen: 2 tasks"), question("last", "Which deployment was it?"),
  ];
  const meeting: ProjectMeeting = { sessionId: "incident", transcript: [speech], questions: [...questions].reverse(),
    timeline: [{ kind: "line", key: speech.key }, ...questions.map(q => ({ kind: "question" as const, id: q.id }))] };
  expect(meetingDiscussion(meeting)).toBe("Them: Where are the logs?\nEarlier question: Which region is affected?\nEarlier question: Which deployment was it?");
  expect(meetingDiscussion({ ...meeting, transcript: [], questions: [] })).toBeUndefined();
});

it("accepts exactly the Unicode scalar limit, including speaker labels, and rejects one more scalar", () => {
  const prefix = "Participant: ";
  const text = "🌲".repeat(MEETING_CONTEXT_LIMIT - prefix.length);
  const makeMeeting = (speech: string): ProjectMeeting => ({ sessionId: "long", questions: [],
    transcript: [line("me", "me", speech)], timeline: [{ kind: "line", key: "me" }] });
  expect(meetingDiscussion(makeMeeting(text))).toBe(prefix + text);
  expect(() => meetingDiscussion(makeMeeting(text + "🌲"))).toThrow(/512,000-character Project AI limit/);
});
