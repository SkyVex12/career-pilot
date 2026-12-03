export type MockInterviewQuestion = {
  id: string;
  text: string;
  answers: string[];
};

export type MockInterviewSnapshot = {
  sessionId: string;
  topic: string;
  language: string;
  status: string;
  phase: "idle" | "speaking" | "opening_mic" | "listening" | "transcribing";
  busy: boolean;
  canSpeak: boolean;
  canRecord: boolean;
  questions: MockInterviewQuestion[];
  questionId: string | null;
  error?: string | null;
  canRetryTranscription?: boolean;
  unsentAnswer?: string;
};

export type MockInterviewCommand =
  | { type: "record" | "done" | "repeat" | "skip" | "pause" | "resume" | "finish" | "retry_generation" | "retry_transcription" | "stop_audio" }
  | { type: "answer"; text: string };
