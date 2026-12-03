import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCalls,
  historyDetailPath,
  historyLabels,
  canEditInterviewIdentity,
  interviewIdentityPatch,
  parseInterviewIdentity,
  historyMetadata,
  parseHistoryDetail,
  sessionModeLabel,
  sessionStatusLabel,
  parseTranscript,
  parsePreparation,
  parseSources,
  meetingContext,
  meetingKey,
} from "../src/historyData.ts";

test("ordinary sessions and mock interviews share history rows and open their own records", () => {
  const common = {
    id: "same-id",
    title: "Teamwork",
    started_at: "2026-12-03T02:00:00Z",
    status: "ready",
  };
  const {
    sessions: [work, mock],
  } = parseCalls({
    sessions: [
      {
        ...common,
        mode: "meeting",
        billed_seconds: 300,
        ended_at: "2026-12-03T02:05:00Z",
      },
      {
        ...common,
        mode: "mock_interview",
        job_title: "Engineer",
        company: "Acme",
        billed_seconds: 0,
        elapsed_seconds: 94,
        practice_status: "finished",
      },
    ],
  });
  assert.equal(sessionModeLabel(work.mode), "Work");
  assert.equal(sessionModeLabel(mock.mode), "Mock interview");
  assert.match(historyMetadata(work), / · 5 min$/);
  assert.match(historyMetadata(mock), / · 2 min$/);
  assert.equal(sessionStatusLabel(mock), "Completed");
  assert.equal(historyDetailPath(work), "/sessions/same-id");
  assert.equal(historyDetailPath(mock), "/practice/sessions/same-id");
  const detail = {
    id: mock.id,
    status: "finished",
    created_at: common.started_at,
    setup: { topic: common.title },
    questions: [
      {
        id: "q",
        text: "What did you learn?",
        attempts: [
          {
            id: "a",
            answer: "I asked for feedback.",
            feedback: { strengths: ["Clear example."] },
          },
        ],
      },
    ],
  };
  const saved = parseHistoryDetail(mock, detail);
  assert.equal(historyLabels(saved).context, "Acme · Engineer");
  assert.equal(historyLabels(saved).type.badge, "Mock");
  assert.equal(saved.started_at, common.started_at);
  assert.equal(
    saved.interview?.questions[0].attempts[0].answer,
    "I asked for feedback.",
  );
  assert.deepEqual(
    saved.interview?.questions[0].attempts[0].feedback?.strengths,
    ["Clear example."],
  );
  assert.throws(
    () => parseHistoryDetail(mock, { ...detail, id: "another" }),
    /different saved interview/,
  );
  assert.throws(
    () => parseHistoryDetail(work, { ...work, mode: "interview" }),
    /different saved session/,
  );
});

test("history shows local month, day, and time with a duration or unfinished status", () => {
  const started_at = new Date(2026, 11, 3, 8, 8).toISOString();
  const ended_at = new Date(2026, 11, 3, 8, 13).toISOString();
  const row = {
    id: "s",
    title: "",
    mode: "interview",
    status: "ready",
    started_at,
    ended_at,
    billed_seconds: 300,
  };
  const timestamp = "Dec 3, 8:08 AM";
  assert.equal(historyMetadata(row, "en-US"), timestamp + " · 5 min");
  const mock = {
    ...row,
    mode: "mock_interview",
    elapsed_seconds: 80,
    practice_status: "finished",
  };
  assert.equal(historyMetadata(mock, "en-US"), timestamp + " · 1 min");
  assert.equal(
    historyMetadata({ ...row, status: "live", ended_at: null }, "en-US"),
    timestamp + " · In progress",
  );
  assert.equal(
    historyMetadata({ ...row, status: "processing" }, "en-US"),
    timestamp + " · 5 min · Processing",
  );
  assert.equal(
    historyMetadata({ ...mock, practice_status: "failed" }, "en-US"),
    timestamp + " · 1 min · Needs attention",
  );
  assert.equal(
    historyMetadata({ ...mock, practice_status: "paused" }, "en-US"),
    timestamp + " · 1 min · Paused",
  );
});

test("History titles distinguish live job interviews from mocks and honor role and session context", () => {
  const interview = {
    id: "i",
    mode: "interview",
    status: "live",
    started_at: "2026-12-03T02:00:00Z",
  };
  const labels = (
    title: string | null,
    job_title?: string,
    company?: string,
    mode = "interview",
  ) =>
    historyLabels(
      parseCalls({
        sessions: [{ ...interview, mode, title, job_title, company }],
      }).sessions[0],
    );
  const untitled = labels(null);
  assert.equal(untitled.title, "Job interview");
  assert.equal(untitled.companyLine, "Company not recorded");
  assert.equal(untitled.type.badge, "Live");
  assert.equal(untitled.type.label, "Live job interview");
  assert.equal(untitled.type.tone, "success");
  assert.equal(sessionStatusLabel({ ...interview, title: "" }), "In progress");
  assert.deepEqual(labels(" INTERVIEW ", "Interview"), untitled);
  assert.equal(labels(" Design round ", "Interview").title, "Design round");
  const role = labels("Design round", " Product engineer ", " Acme ");
  assert.equal(role.title, "Product engineer");
  assert.equal(role.companyLine, "Acme");
  assert.equal(role.context, "Design round");
  assert.equal(labels("Interview", "Engineer", "Acme").context, "");
  const mock = labels("Design round", "Engineer", "Acme", "mock_interview");
  assert.equal(mock.title, "Design round");
  assert.equal(mock.context, "Acme · Engineer");
  assert.equal(mock.companyLine, "");
  assert.equal(mock.type.tone, "info");
  assert.equal(
    labels(null, undefined, undefined, "meeting").title,
    "Work session",
  );
  assert.equal(
    labels("Standup", undefined, undefined, "standup").title,
    "Standup session",
  );
});

test("interview corrections update only changed fields and use the confirmed server response", () => {
  const original = { role: "Engineer", company: "Acme" };
  assert.deepEqual(
    interviewIdentityPatch(original, { role: " Engineer ", company: " Acme " }),
    {},
  );
  assert.deepEqual(
    interviewIdentityPatch(original, { role: "Architect", company: "Acme" }),
    { role: "Architect" },
  );
  assert.deepEqual(
    interviewIdentityPatch(original, { role: "Engineer", company: " " }),
    { company: null },
  );
  assert.throws(
    () =>
      interviewIdentityPatch(original, {
        role: "x".repeat(201),
        company: "Acme",
      }),
    /200 characters/,
  );
  assert.deepEqual(
    parseInterviewIdentity({ job_title: "Architect", company: null }),
    { job_title: "Architect", company: undefined },
  );
  assert.throws(() => parseInterviewIdentity({}), /did not confirm/);
  assert.throws(() =>
    parseInterviewIdentity({ job_title: 4, company: "Acme" }),
  );
  const raw = {
    id: "i",
    mode: "interview",
    status: "ready",
    started_at: "2026-12-03T02:00:00Z",
    title: "Interview",
  };
  const row = { ...raw, job_title: "Engineer", company: "Acme" };
  assert.equal(canEditInterviewIdentity(row), true);
  assert.equal(
    canEditInterviewIdentity({ ...row, status: "processing" }),
    true,
  );
  assert.equal(canEditInterviewIdentity({ ...row, status: "live" }), false);
  assert.equal(
    canEditInterviewIdentity({ ...row, mode: "mock_interview" }),
    false,
  );
  assert.equal(
    canEditInterviewIdentity(
      parseCalls({ sessions: [{ ...row, can_edit_interview_identity: false }] })
        .sessions[0],
    ),
    false,
  );
  assert.equal(historyLabels(parseHistoryDetail(row, raw)).title, "Engineer");
  assert.equal(
    historyLabels(parseHistoryDetail(row, { ...raw, company: null }))
      .companyLine,
    "Company not recorded",
  );
});
const item = {
  meeting: {
    account_id: "account",
    calendar_id: "calendar",
    instance_id: "event",
    title: "Interview",
    start: "2026-11-20T10:00:00Z",
    end: "2026-11-20T11:00:00Z",
  },
  candidates: [],
  selected_application_id: "app",
  linked_session_id: "call",
  requires_confirmation: false,
  overlaps: false,
  unfinished_actions: ["Send notes"],
  previous: [{ notes: "Prior call", unfinished_actions: [] }],
};
const response = {
  items: [item],
  connections: [
    { connection_id: "account", provider: "google", status: "active" },
  ],
  applications: [
    { application_id: "app", company: "Fictional", job_title: "Engineer" },
  ],
  saved_sessions: [
    { id: "call", title: "Prior call", started_at: "2026-11-19T10:00:00Z" },
  ],
};
test("preparation parses the authorized correction lists and retains explicit cleared actions", () => {
  const data = parsePreparation(response);
  assert.equal(data.applications[0].application_id, "app");
  assert.equal(data.saved_sessions[0].id, "call");
  assert.deepEqual(meetingContext(data.items[0], "app", "call", ""), {
    calendar_id: "calendar",
    instance_id: "event",
    application_id: "app",
    session_id: "call",
    unfinished_actions: [],
  });
  assert.deepEqual(
    meetingContext(data.items[0], "", "", " one \none\n two ")
      .unfinished_actions,
    ["one", "two"],
  );
});
test("malformed lists, source text, and dates fail instead of appearing empty or crashing rendering", () => {
  assert.throws(() => parseCalls({ sessions: null }));
  assert.throws(() =>
    parseCalls({
      sessions: [
        {
          id: "a",
          title: "a",
          mode: "interview",
          status: "ready",
          started_at: "invalid",
        },
      ],
    }),
  );
  assert.throws(() =>
    parsePreparation({ ...response, applications: undefined }),
  );
  assert.throws(() =>
    parsePreparation({
      ...response,
      items: [{ ...item, unfinished_actions: {} }],
    }),
  );
  assert.throws(() =>
    parseSources({ sources: [{ label: "source", excerpt: { nested: true } }] }),
  );
  assert.throws(() =>
    parseTranscript({
      stored: true,
      segments: [{ seg_id: 1, channel: "them", start_ms: -1, text: "test" }],
    }),
  );
});
test("meeting identity includes account and calendar to prevent cross-calendar selection collisions", () => {
  const original = parsePreparation(response).items[0];
  assert.notEqual(
    meetingKey(original),
    meetingKey({
      ...original,
      meeting: { ...original.meeting, calendar_id: "another" },
    }),
  );
  assert.throws(() => meetingContext(original, "", "", "x".repeat(2001)));
});
test("saved transcript retains exact segment identity used by practice imports", () => {
  const segment = {
    seg_id: 12,
    channel: "them",
    start_ms: 12345,
    text: "Tell me about a launch",
  };
  assert.deepEqual(
    parseTranscript({ stored: true, segments: [segment] }).segments[0],
    segment,
  );
  const numbered = { ...segment, speaker_id: 3 };
  assert.deepEqual(
    parseTranscript({ stored: true, segments: [numbered] }).segments[0],
    numbered,
  );
  assert.deepEqual(
    parseTranscript({
      stored: true,
      segments: [{ ...segment, speaker_id: null }],
    }).segments[0],
    segment,
  );
  assert.deepEqual(parseTranscript({ stored: false, segments: [] }), {
    stored: false,
    segments: [],
  });
});
