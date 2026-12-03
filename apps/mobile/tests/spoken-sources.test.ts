import assert from "node:assert/strict";
import test from "node:test";
import { spokenSources } from "../shared/spokenSources.ts";
import { displayedGuidance, emptyLive, event, type Event } from "../src/liveState.ts";

test("moves sentence-end locators to the source line without merging adjacent sentences", () => {
  assert.deepEqual(spokenSources("- I counted at the gate. [n:41ba] [n:w13b] We opened at noon. [n:41ba]\r\n- The clerk agreed! [n:cc34]"), {
    text: "- I counted at the gate. We opened at noon.\r\n- The clerk agreed!", ids: ["[n:41ba]", "[n:w13b]", "[n:cc34]"],
  });
});

test("leave code, indexing, links, quoted illustrations and tag-only text intact", () => {
  const tick = String.fromCharCode(96);
  for (const text of [
    tick.repeat(3) + "text\nExample. [n:ab]\n" + tick.repeat(3), "~~~\nExample. [n:ab]", "    Example. [n:ab]",
    tick + "Example. [n:ab]" + tick, tick + "\nExample. [n:ab]\n" + tick,
    "1. " + tick.repeat(3) + "\nExample. [n:ab]\n" + tick.repeat(3),
    "> They wrote. [n:ab]", 'They wrote "Open. [n:ab] Then close."', 'She read “\nExample. [n:ab]\n”',
    "They wrote ‘Open. [n:ab] Then close.’", "Example. \\[n:ab]", "[doc](https://site.invalid). [n:ab]",
    "Use values[n:10].", "Write [n:w13b] exactly.", "[n:w13b] [n:21de]", "… [n:ab]", "Finish. [n:ab",
  ]) assert.deepEqual(spokenSources(text), { text, ids: [] }, text);
});

test("retains only labels supplied for the selected pass, independently of the other pass", () => {
  const base = event(emptyLive(), { type: "question.detected", question_id: "q", text: "Why?" });
  const m = (type: string, pass: string, fields: Partial<Event> = {}): Event => ({ type, pass, question_id: "q", ...fields });
  const quick = [
    m("answer.delta", "fast", {text: "The contract ended. [n:dd42]"}),
    m("answer.done", "fast", {memory_refs:[{label:"Contract term"}, {label:"Contract term"}, {label:null}]}),
  ];
  const expert = m("answer.delta", "deep", {text:"The term expired. [n:ee32]"});
  const read = (...events: Event[]) => displayedGuidance(events.reduce(event, base).items[0]);
  assert.deepEqual(read(...quick, expert, m("answer.error", "deep")).sourceLabels, ["Contract term"]);
  assert.deepEqual(read(...quick, expert, m("answer.done", "deep", {memory_refs:[{label:"End date"}]})).sourceLabels, ["End date"]);
  assert.equal(read(...quick, expert, m("answer.done", "deep", {memory_refs:[]})).sourceLabels, undefined);
  assert.equal(read(m("answer.delta", "fast", {text: "Still here. [n:ab]"}), m("answer.done", "fast")).sourceLabels, undefined);
});

test("raw answer markers stay distinct from independently supplied source labels", () => {
  const base = event(emptyLive(), { type: "question.detected", question_id: "q", text: "Why?" });
  const delta = event(base, { type: "answer.delta", question_id: "q", pass: "fast", text: "The contract ended. [n:abcd] [n:nope]" });
  const selected = (memory_refs: unknown[]) => displayedGuidance(event(delta, {type: "answer.done", question_id: "q", pass: "fast", memory_refs}).items[0]);
  const withSource = selected([{label: "Contract term"}]);
  assert.deepEqual(withSource.sourceLabels, ["Contract term"]);
  assert.deepEqual(spokenSources(withSource.text), {text: "The contract ended.", ids: ["[n:abcd]", "[n:nope]"]});
  const noSource = selected([]);
  assert.equal(noSource.sourceLabels, undefined);
  assert.deepEqual(spokenSources(noSource.text), spokenSources(withSource.text));
});

test("moves private-brief citations after sentences and preserves mixed-marker order", () => {
  const brief = "[private_brief:00000000-0000-0000-0000-000000000196]";
  const other = "[private_brief:d6605c3d-1fa3-4e09-a459-cb76750ac237]";
  const text = `- My contract ended. ${brief} During the trial, I counted trips. [n:abcd] ${brief}\r\n- I reported the change! ${other}\t[n:abcd]`;
  assert.deepEqual(spokenSources(text), {
    text: "- My contract ended. During the trial, I counted trips.\r\n- I reported the change!",
    ids: [brief, "[n:abcd]", other],
  });
});

test("keeps private-brief literals, malformed UUIDs and unfinished streams intact", () => {
  const brief = "[private_brief:d6605c3d-1fa3-4e09-a459-cb76750ac237]";
  for (const text of [
    `Display ${brief} exactly.`, `See. ${brief}(https://example.test)`, `See. ${brief}[ref]`,
    `She wrote “Done. ${brief}”`, `    Done. ${brief}`, `> Done. ${brief}`, `Done. \\${brief}`,
    "`Done. " + brief + "`", "~~~markdown\nDone. " + brief + "\n~~~", `${brief}\n${brief}`,
    `Done. ${brief.slice(0, -1)}`, "Done. [private_brief:00000000]", `Done. ${brief.replace("a459", "q459")}`,
  ]) assert.deepEqual(spokenSources(text), { text, ids: [] }, text);
});
