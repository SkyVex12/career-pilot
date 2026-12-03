import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockInterviewOverlay } from "../src/MockInterviewOverlay";
import type { MockInterviewSnapshot } from "../src/mockInterview";

const snapshot: MockInterviewSnapshot = {
  sessionId: "p1",
  topic: "Full Stack Developer",
  questionId: "q2",
  questions: [
    { id: "q1", text: "Which project did you lead?", answers: ["Our search migration."] },
    { id: "q2", text: "How did you choose a design?", answers: [] },
  ],
  language: "en",
  status: "answering",
  phase: "speaking",
  busy: false,
  canSpeak: true,
  canRecord: true,
};

it("shows spoken turns in order and exposes controls for the active speaker", () => {
  const send = vi.fn();
  const view = render(<MockInterviewOverlay snapshot={snapshot} onCommand={send} />);
  const transcript = screen.getByRole("region", { name: "Transcript" });
  expect(within(transcript).getAllByRole("listitem").map(item => item.textContent)).toEqual([
    "InterviewerWhich project did you lead?", "YouOur search migration.", "InterviewerHow did you choose a design?",
  ]);
  expect(screen.getByRole("status")).toHaveTextContent("Interviewer speaking");
  fireEvent.click(screen.getByRole("button", { name: "Stop interviewer" }));
  expect(send).toHaveBeenLastCalledWith({ type: "stop_audio" });
  view.rerender(<MockInterviewOverlay snapshot={{ ...snapshot, phase: "listening" }} onCommand={send} />);
  expect(screen.getByRole("status")).toHaveTextContent("Listening to you");
  fireEvent.click(screen.getByRole("button", { name: "Finish answer" }));
  expect(send).toHaveBeenLastCalledWith({ type: "done" });
  fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
  expect(send).toHaveBeenLastCalledWith({ type: "stop_audio" });
});

it("preserves an edited answer after a failed send and clears it for a different turn", () => {
  const send = vi.fn();
  const noMic = { ...snapshot, phase: "idle" as const, canRecord: false };
  const view = render(<MockInterviewOverlay snapshot={noMic} onCommand={send} />);
  const editor = screen.getByRole("textbox", { name: "Your answer" });
  expect(editor).toHaveAttribute("dir", "auto");
  expect(editor).toHaveAttribute("lang", "en");
  fireEvent.change(editor, { target: { value: "I tested both designs." } });
  fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
  expect(send).toHaveBeenLastCalledWith({ type: "answer", text: "I tested both designs." });
  view.rerender(<MockInterviewOverlay snapshot={{ ...noMic, error: "Connection lost." }} onCommand={send} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Connection lost.");
  expect(editor).toHaveValue("I tested both designs.");
  view.rerender(<MockInterviewOverlay snapshot={{ ...noMic, questionId: "q1" }} onCommand={send} />);
  expect(screen.getByRole("textbox", { name: "Your answer" })).toHaveValue("");
});

it("recovers recognized speech into an editable answer and preserves edits on snapshot updates", () => {
  const send = vi.fn();
  const view = render(<MockInterviewOverlay snapshot={snapshot} onCommand={send} />);
  const failed = { ...snapshot, phase: "idle" as const, unsentAnswer: "I chose latency.", error: "Answer could not be sent." };
  view.rerender(<MockInterviewOverlay snapshot={failed} onCommand={send} />);
  const editor = screen.getByRole("textbox", { name: "Your answer" });
  expect(editor).toHaveValue("I chose latency.");
  fireEvent.change(editor, { target: { value: "I measured latency." } });
  view.rerender(<MockInterviewOverlay snapshot={{...failed, canRetryTranscription: true}} onCommand={send} />);
  fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
  expect(send).toHaveBeenLastCalledWith({ type: "answer", text: "I measured latency." });
});

it("can cancel, type, pause or leave while the browser is opening the microphone", () => {
  const send = vi.fn();
  render(<MockInterviewOverlay snapshot={{ ...snapshot, phase: "opening_mic", canSpeak: false }} onCommand={send} />);
  expect(screen.getByRole("status")).toHaveTextContent("Opening microphone");
  expect(screen.getByText("Interviewer audio unavailable")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel microphone" }));
  expect(send).toHaveBeenLastCalledWith({ type: "stop_audio" });
  fireEvent.click(screen.getByRole("button", { name: "Type an answer" }));
  expect(send).toHaveBeenLastCalledWith({ type: "stop_audio" });
  expect(screen.getByRole("textbox", { name: "Your answer" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "End interview" })).toBeEnabled();
});

it("offers a retry for an unavailable first question and keeps a completed interview read only", () => {
  const send = vi.fn();
  const failed = { ...snapshot, status: "failed", questionId: null, questions: [] };
  const view = render(<MockInterviewOverlay snapshot={failed} onCommand={send} compact />);
  expect(screen.queryByRole("region", { name: "Transcript" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry generation" }));
  expect(send).toHaveBeenLastCalledWith({ type: "retry_generation" });
  view.rerender(<MockInterviewOverlay snapshot={{ ...snapshot, status: "finished" }} onCommand={send} />);
  expect(screen.getByRole("status")).toHaveTextContent("Interview complete");
  expect(screen.queryByRole("button", { name: "End interview" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Answer with microphone" })).toBeNull();
});
