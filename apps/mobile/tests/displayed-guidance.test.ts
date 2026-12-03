import assert from "node:assert/strict";
import test from "node:test";
import { displayedGuidance, emptyLive, event, unavailableGuidance, type Event } from "../src/liveState.ts";

function reduceEvents(...messages: Event[]) {
  return messages.reduce(event, event(emptyLive(), { type: "question.detected", question_id: "q", text: "Why?" })).items[0];
}
const message = (type: string, pass: string, text?: string): Event => ({ type, pass, text, question_id: "q" });
const quick = [message("answer.delta", "fast", "We reconciled the counts before opening."), message("answer.done", "fast")];
const part = message("answer.delta", "deep", "We first checked ");

test("the initial answer remains until the expert completes", () => {
  assert.deepEqual(displayedGuidance(reduceEvents(...quick, part)), { text: quick[0].text });
  assert.deepEqual(displayedGuidance(reduceEvents(...quick, part, message("answer.error", "deep"))),
    { text: quick[0].text, notice: "Expert response unavailable." });
  assert.deepEqual(displayedGuidance(reduceEvents(...quick, part, message("answer.delta", "deep", "the count."), message("answer.done", "deep"))),
    { text: "We first checked the count." });
  assert.deepEqual(displayedGuidance(reduceEvents(part, message("answer.done", "deep"), ...quick)), { text: part.text });
  assert.deepEqual(displayedGuidance(reduceEvents(part, message("answer.done", "deep"), message("answer.error", "fast"))), { text: part.text });
});

test("preserve a lone partial and distinguish it from a complete answer", () => {
  assert.deepEqual(displayedGuidance(reduceEvents(part)), { text: part.text });
  assert.deepEqual(displayedGuidance(reduceEvents(part, message("answer.error", "deep"))),
    { text: part.text, notice: "Answer interrupted." });
  assert.deepEqual(displayedGuidance(reduceEvents(...quick, message("answer.delta", "deep", "  "), message("answer.done", "deep"))), { text: quick[0].text });
});

test("a service status cannot enter the other pass's later text", () => {
  const error = message("answer.error", "deep");
  assert.deepEqual(displayedGuidance(reduceEvents(error)), { text: unavailableGuidance });
  assert.deepEqual(displayedGuidance(reduceEvents(error, quick[0])), { text: quick[0].text });
  assert.equal(reduceEvents(error, ...quick).fast, quick[0].text);
  assert.deepEqual(displayedGuidance(reduceEvents()), { text: "Preparing guidance…" });
});
