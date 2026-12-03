import assert from "node:assert/strict";
import test from "node:test";
import { answerNote } from "../shared/answerNote.ts";
import { describeAnswerMarker, spokenSources } from "../shared/spokenSources.ts";

const marker = (...ids: string[]) => "\uE200cite\uE202" + ids.join("\uE202") + "\uE201";
const first = marker("n:ab12");
const pair = marker("n:ab12", "n:ab13");
const brief = marker("private_brief:00000000-0000-0000-0000-000000000196");
const sentence = "The studio opens tomorrow.";
const tick = String.fromCharCode(96);

test("moves complete provider envelopes, retaining each raw token and the surrounding prose", () => {
  for (const [raw, expected, ids] of [
    [sentence + first + " We can wait.", sentence + " We can wait.", [first]],
    [sentence + " " + first + pair, sentence, [first, pair]],
    [sentence + " " + first + " " + first, sentence, [first]],
    ["The studio opens tomorrow " + pair + ".", sentence, [pair]],
    [sentence + " [n:aa] " + first, sentence, ["[n:aa]", first]],
    [sentence + " " + first + "\r\nWe can wait. " + brief, sentence + "\r\nWe can wait.", [first, brief]],
    ["We chose " + tick + "blue" + tick + " yesterday. " + first, "We chose " + tick + "blue" + tick + " yesterday.", [first]],
  ] as const) assert.deepEqual(spokenSources(raw), { text: expected, ids });
});

test("retains ambiguous adjacency, literal markers, unknown wrappers and private notes", () => {
  for (const text of [
    sentence + " " + first + "Word", "left" + first + "right", sentence + " " + first.slice(0, -1),
    sentence + " " + first.slice(0, -1) + " " + pair, sentence + " " + marker("ab12"), sentence + " [ab12]",
    sentence + " [s1]", "The studio opens tomorrow [n:ab12].", sentence + " " + marker("n:bad/id"),
    sentence + " " + first.replace("cite", "unknown"), sentence + " " + first.replace("cite", "CITE"),
    "One " + first, "Copy this exact phrase. " + first, "Return this literal " + first + ".",
    tick + sentence + " " + first + tick, "~~~txt\n" + sentence + " " + first,
    tick.repeat(3) + "txt\n" + sentence + " " + first + "\n" + tick.repeat(3),
    "She read “\n" + sentence + " " + first + "\n”", "They said '" + sentence + " " + first + "'",
    "> " + sentence + " " + first, "    " + sentence + " " + first,
    "[A link](https://example.test) " + sentence + " " + first, sentence + " \\" + first,
    "No change needed.\n\nNote to you: " + sentence + " " + first,
  ]) assert.deepEqual(spokenSources(text), { text, ids: [] }, text);
  const privateLine = "\n\nNote to you: Keep the exact receipt. " + pair;
  const raw = sentence + " " + first + privateLine;
  const result = spokenSources(raw);
  assert.deepEqual(result, { text: sentence + privateLine, ids: [first] });
  assert.equal(answerNote(result.text)?.body, answerNote(raw)?.body);
});

test("presents generated references readably and never upgrades an answer marker to a supplied source", () => {
  const unverified = marker("n:ab12", "n:nope");
  assert.deepEqual(spokenSources(sentence + " " + unverified), { text: sentence, ids: [unverified] });
  assert.deepEqual(describeAnswerMarker(unverified), {
    text: "Citation · n:ab12, n:nope",
    accessibilityLabel: "Answer marker from the generated text, citation, n:ab12, n:nope. Source unverified.",
  });
  assert.equal(describeAnswerMarker(marker("s1").replace("cite", "filecite")).text, "File citation · s1");
  for (const token of ["[n:ab12]", "[ab12]", "plain text", marker("ab12"), marker("s1").slice(0, -1)]) {
    assert.deepEqual(describeAnswerMarker(token), { text: token, accessibilityLabel: token });
  }
});
