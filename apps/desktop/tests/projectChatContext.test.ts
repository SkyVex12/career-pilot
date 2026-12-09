import { describe, expect, it } from "vitest";
import { followupContext } from "../src/projectChatContext";
import type { ChatTurn } from "../src/projectChatSession";
import type { WorkQuestionOptions } from "../src/workConnector";

function turn(jobId: string, question: string, answer: string, options?: WorkQuestionOptions): ChatTurn {
  return {
    key: jobId, jobId, question, options, owner: "window", writer: "window", revision: 1,
    started: 0, attempt: 0, source: "meeting", destination: "local",
    connector: { id: "work", label: "Work", project_label: "App", agent: "claude", online: true },
    response: { id: jobId, status: "completed", answer, error: null },
  };
}

describe("Project AI conversation context", () => {
  it("preserves the opening topic, its qualification and a cited path across a long meeting", () => {
    const firstAnswer = "AWS Marketplace is still limited. " + "More detail about the listing. ".repeat(90) + "See docs/aws/production.md:42.";
    const first = turn("root", "Has the AWS integration shipped?", firstAnswer);
    const project = [first];
    let context = followupContext(first, "local");
    for (let index = 1; index <= 40; index++) {
      const question = "What about connector " + index + "?";
      const answer = "Connector " + index + " uses " + "the shared engine. ".repeat(22);
      const parent = turn(String(index), question, answer, context);
      project.push(parent);
      const next = followupContext(parent, "local", project);
      expect(next).toEqual(followupContext(parent, "local", project));
      expect(Array.from(next.context_summary ?? "").length).toBeLessThanOrEqual(2400);
      if (index < 3) expect(next.context_summary).toBeUndefined();
      context = next;
    }
    expect(context.history?.map(pair => pair.question)).toEqual([38, 39, 40].map(i => "What about connector " + i + "?"));
    expect(context.context_summary).toContain("Has the AWS integration shipped?");
    expect(context.context_summary).toContain("AWS Marketplace is still limited.");
    expect(context.context_summary).toContain("docs/aws/production.md:42");
    expect(context.context_summary).toContain("What about connector 37?");
    expect(context.context_summary).not.toContain("What about connector 1?");
    expect(first.response?.answer).toBe(firstAnswer);
  });

  it("bounds Unicode without splitting characters and leaves short recent turns verbatim", () => {
    const current = turn("two", "界🙂".repeat(300), "🚀".repeat(1501), {
      history: [{ question: "Where?", answer: "In the app.\n\nSee src/main.ts:1." }],
    });
    const context = followupContext(current, "local");
    expect(context.history).toEqual([current.options!.history![0], {
      question: "界🙂".repeat(250), answer: "🚀".repeat(1500),
    }]);
    expect(context.context_summary).toBeUndefined();
  });

  it("omits private and unsuccessful ancestors and keeps explicit branches independent", () => {
    const root = turn("root", "First project decision?", "Still pending.");
    const parent = turn("private", "My private question", "My private answer", {
      ...followupContext(root, "local"), context_summary: "Earlier private notes",
    });
    expect(followupContext(parent, "server")).toEqual({});
    expect(followupContext({ ...parent, destination: undefined }, "server")).toEqual({});
    expect(followupContext({ ...parent, response: { ...parent.response!, status: "failed" } }, "local")).toEqual({});
    expect(followupContext({ ...parent, error: "disconnected" }, "local")).toEqual({});
    const branch = followupContext(root, "local");
    expect(branch.history).toEqual([{ question: root.question, answer: root.response!.answer }]);
    expect(branch.context_summary).toBeUndefined();
  });
});
