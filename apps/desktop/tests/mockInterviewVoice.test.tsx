import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PracticeAudio } from "../src/practiceAudio";
import { useMockInterviewAudio } from "../src/useMockInterviewAudio";
import { ipc } from "./ipc";

const turn = { sessionId: "session", questionId: "first", text: "What did you build?", language: "en", microphone: true, speech: true };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function mockMicrophone() {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  vi.stubGlobal("MediaRecorder", class {});
}

it("waits for interviewer playback, then submits the candidate transcript once when speech ends", async () => {
  mockMicrophone();
  let player!: PracticeAudio;
  const playback = vi.spyOn(PracticeAudio.prototype, "speak").mockImplementation(async function (this: PracticeAudio) { player = this; });
  const record = vi.spyOn(PracticeAudio.prototype, "start").mockResolvedValue(true);
  vi.spyOn(PracticeAudio.prototype, "finish").mockResolvedValue(new Blob(["candidate recording"], { type: "audio/webm" }));
  ipc.api("GET", /\/speech-json$/, () => ({ audio_base64: "YQ==", content_type: "audio/mpeg" }));
  const recordingIds: string[] = [];
  ipc.api("POST", /\/transcribe-json$/, (_path, body) => {
    recordingIds.push((body as { request_id: string }).request_id);
    if (recordingIds.length === 1) throw new Error("Connection lost");
    return { text: "I built the reporting service.", silence: false };
  });
  const answer = vi.fn(), error = vi.fn();
  const hook = renderHook(({ ready }) => useMockInterviewAudio(ready ? turn : null, true, answer, error), { initialProps: { ready: false } });
  act(() => hook.result.current.enter(true));
  hook.rerender({ ready: true });
  await waitFor(() => expect(playback).toHaveBeenCalledOnce());
  expect(record).not.toHaveBeenCalled();
  await act(async () => player.onPlaybackEnd());
  expect(hook.result.current.phase).toBe("listening");
  act(() => { player.onAnswerEnd(); player.onAnswerEnd(); });
  await waitFor(() => {
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Transcription failed"));
    expect(hook.result.current).toMatchObject({ phase: "idle", canRetry: true });
  });
  expect(answer).not.toHaveBeenCalled();
  act(() => hook.result.current.retry());
  await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith(turn.questionId, "I built the reporting service."));
  expect(recordingIds).toHaveLength(2);
  expect(recordingIds[0]).toBe(recordingIds[1]);
  expect(record).toHaveBeenCalledOnce();
});

it("uses a matching installed voice on provider failure and ignores a late end event after leaving", async () => {
  mockMicrophone();
  const local = { lang: "en-US", localService: true };
  vi.stubGlobal("SpeechSynthesisUtterance", class {});
  vi.stubGlobal("speechSynthesis", { getVoices: () => [{ lang: "de", localService: true }, local], addEventListener: vi.fn(), removeEventListener: vi.fn() });
  let ended!: () => void;
  const speak = vi.spyOn(PracticeAudio.prototype, "speakOnDevice").mockImplementation(async function (this: PracticeAudio) { ended = this.onPlaybackEnd; });
  const record = vi.spyOn(PracticeAudio.prototype, "start").mockResolvedValue(true);
  ipc.api("GET", /\/speech-json$/, () => { throw new Error("Unavailable"); });
  const hook = renderHook(({ ready }) => useMockInterviewAudio(ready ? turn : null, true, vi.fn(), vi.fn()), { initialProps: { ready: false } });
  act(() => hook.result.current.enter(true));
  hook.rerender({ ready: true });
  await waitFor(() => expect(speak).toHaveBeenCalledExactlyOnceWith(turn.text, local));
  hook.rerender({ ready: false });
  await act(async () => ended());
  expect(record).not.toHaveBeenCalled();
});

it("discards a recognition result received after switching turns", async () => {
  mockMicrophone();
  vi.spyOn(PracticeAudio.prototype, "start").mockResolvedValue(true);
  vi.spyOn(PracticeAudio.prototype, "finish").mockResolvedValue(new Blob(["old recording"], { type: "audio/webm" }));
  let resolve!: (result: unknown) => void;
  ipc.api("POST", /\/transcribe-json$/, () => new Promise(done => { resolve = done; }));
  const answer = vi.fn();
  const hook = renderHook(({ questionId }) => useMockInterviewAudio({ ...turn, questionId }, false, answer, vi.fn()), { initialProps: { questionId: "first" } });
  await act(async () => hook.result.current.record());
  act(() => { void hook.result.current.finish(); });
  await waitFor(() => expect(resolve).toBeDefined());
  hook.rerender({ questionId: "second" });
  await act(async () => resolve({ text: "An answer for the first question", silence: false }));
  expect(answer).not.toHaveBeenCalled();
});
