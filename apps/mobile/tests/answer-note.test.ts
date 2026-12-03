import assert from "node:assert/strict";
import test from "node:test";
import { answerNote } from "../shared/answerNote.ts";
import { emptyLive, event } from "../src/liveState.ts";

test("a split label on both phone passes preserves the answer and confirmation text", () => {
  for (const pass of ["fast", "deep"] as const) {
    const delta = (seq: number, text: string) => ({ type: "answer.delta", question_id: "q", seq, pass, text });
    const partial = event(emptyLive(), delta(1, "The shop moved.\r\n\r\nNote to "));
    assert.equal(answerNote(partial.items[0][pass]), null);
    const finished = event(partial, delta(2, "you: Did the commute affect your decision?"));
    const text = finished.items[0][pass];
    const note = answerNote(text);
    assert.deepEqual(note, { before: "The shop moved.\r\n\r\n", label: "Note to you:", body: " Did the commute affect your decision?" });
    assert.equal(note.before + note.label + note.body, text);
  }
});

test("recognizes a standalone formatted label and preserves continuation lines", () => {
  for (const label of ["Note to you:", "**Note to you:**", "**Note to you**:"]) {
    assert.deepEqual(answerNote(label + "\nWhich role ended?\nWas it the client assignment?"), {
      before: "", label: "Note to you:", body: "\nWhich role ended?\nWas it the client assignment?",
    });
  }
});

test("keeps quoted, fenced, indented and inline examples as ordinary text", () => {
  const fence = "\x60\x60\x60";
  for (const text of [
    "Use \x60Note to you:\x60 as an example.", "> Note to you: Example.", "    Note to you: Example.",
    "> Quoted instructions\nNote to you: Example.", "They wrote, “\nNote to you: Example.”",
    fence + "text\nNote to you: Example.\n" + fence, "~~~text\nNote to you: Example.",
    "An example is \x60open\nNote to you: Example.\x60",
    "Note to you: Example.\n\nA separate spoken paragraph follows.",
  ]) assert.equal(answerNote(text), null, text);
});
