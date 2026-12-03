export interface PracticeFeedbackData {
  rubric_version: string;
  dimensions: Record<string, number | { score: number; reason?: string }>;
  strengths: string[];
  improvements: string[];
  excerpts: string[];
  uncertainty: string[];
  suggested_wording?: string;
}

export interface PracticeComparison {
  comparable: boolean;
  note: string;
  summary?: string;
  improvements?: string[];
  remaining_gaps?: string[];
  recurring_gaps?: string[];
  evidence?: { previous: string[]; current: string[] };
  dimensions: Record<string, { previous: number; current: number }>;
}

export interface PracticeQuestion {
  id: string;
  text: string;
  kind: string;
  source?: { id: string; kind: string; label?: string; start_ms?: number } | null;
  saved_for_later: boolean;
  skipped?: boolean;
  assistance: string[];
  attempts: {
    id: string;
    answer: string;
    assistance: string[];
    feedback: PracticeFeedbackData | null;
    comparison?: PracticeComparison | null;
  }[];
  comparison?: unknown;
}

export interface PracticeSession {
  id: string;
  created_at?: string;
  status: string;
  setup: { topic: string; application_id?: string | null; interview_type?: string };
  current_question_id: string | null;
  questions: PracticeQuestion[];
  elapsed_seconds: number;
  sources: { id: string; label: string }[];
  spoken_language: string;
  voice_available?: boolean;
  speech_available?: boolean;
  error?: string;
  retention_notice?: string;
  rubric?: Record<string, string>;
  score_scale?: Record<string, string>;
}
