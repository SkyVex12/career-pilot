# Ask and interview practice

Updated 2026-12-02. Ask and mock interviews use the signed-in account, selected profile and API. Desktop practice uses the floating interview overlay with its own practice session and microphone controls.

## Desktop entry points

- **Work context → Ask a question** opens the saved conversation workspace. Company, application and saved-call actions can preselect context. Main navigation stays Call, Interview prep, Work context and Past calls.
- **Interview prep → Mock interview** starts a 15-minute behavioral interview directly in the floating overlay. Choosing **Mock interview** on an application uses that role and its saved context. The notice beside the button explains microphone use and how long transcripts and feedback are saved.
- **Interview history** opens saved interviews and custom setup. Candidates can choose a different topic, interview type, duration or voice setting there.
- Returning to the parent page retains the conversation draft or practice session. Leaving practice stops local audio and pauses its session; starting a real call waits for practice audio release and a successful pause. Account/profile changes remount private workspaces and discard their entry context.

## Configuration

Apply migrations through 0026 using the existing migration runner. The API needs its usual configured model provider, account encryption and PostgreSQL permissions. Ask and practice use the existing model routing; no model keys are shipped to desktop or mobile.

The API runs practice generation, speech and transcription. Its deployment needs the configured interview model and provider credentials, including `DEEPGRAM_API_KEY` for voice. Both Stage 0 workload definitions reference the existing provider secrets. `COPILOT_PRACTICE_TTS_MODELS` maps language IDs to voice models and includes English, Spanish, French, German, Italian and Japanese Aura voices by default. Desktop can use a matching local device voice when provider speech is unavailable. Practice offers transcription when the configured Deepgram model supports the selected language and the API enables it. See [call-languages.md](call-languages.md).

The gateway's private-brief reuse additionally requires `COPILOT_PERSONAL_AI_API_URL`, as described in [personal-ai-context.md](personal-ai-context.md). Optional calendar preparation setup is in [calendar-provider-setup.md](calendar-provider-setup.md).

## Behavior and data lifecycle

Ask stores encrypted account-owned conversations, questions, answers and bounded source references. Scope can be automatic, general, all authorized records, a company, an application, a document or a saved call, with optional dates. Retrieval includes authorized facts, documents, work logs, saved consenting transcripts, summaries, current private briefs, completed practice and selected cached calendar events. Calendar entries are planned events, not proof of a completed meeting. Public web search is not connected. Each citation is reauthorized when opened; removed, superseded or inaccessible sources fail closed. Transcript sources open the saved call at the supporting segment while keeping the conversation and draft mounted.

Generation streams through the configured model and persists encrypted partial text at most twice per second. Pending previews omit provisional citations; source buttons appear only with the validated final answer. Cancellation, failed/refused generation and retry clear obsolete previews. Requests use stable IDs. The UI polls only while a pending conversation is visible. Results arriving after a different selection cannot replace that conversation or clear its draft. A pending answer is not presented as a completed answer. Deletion removes the encrypted conversation and its messages.

The mock interviewer asks one question at a time and uses the candidate's answer to choose the follow-up. The candidate supplies every answer. After the interview, the candidate can review their own words and rubric-based feedback on each attempt. Retries preserve earlier attempts and their coaching history. Comparisons show observed improvements, remaining and recurring gaps, and verified excerpts from both answers. Original saved questions retain their source. Setup previews the available profile and application records.

The direct launch uses hands-free mode. After the interviewer finishes speaking, the microphone opens and a pause at the end of the candidate's answer triggers transcription and submission. Candidates can mute the microphone, finish their turn explicitly, repeat a question, or type their own answer. Playback and microphone capture take turns. Practice captures only the microphone and requests echo cancellation. Raw microphone recordings are transient and used only for transcription. The transcript and feedback stay in interview history until the candidate deletes the interview, which also removes its cached generated speech.

## Validation and remaining external checks

Backend real local-stack tests exercise encrypted lifecycle, ownership, idempotency, cancellation and source deletion. Provider responses are deterministic fixtures. Desktop tests cover draft/source preservation, stale-response rejection, unavailable voice, network retries, consent, preemption and audio cleanup. Rendered pages are checked with axe and narrow viewport overflow checks; artifacts and the reproducible runner are in `docs/design/screens/features` and `docs/design/harness/features-shoot.mjs`.

Physical microphone/headphone/loudspeaker/device switching and Mac audio behavior still require real device trials; the bounded provider compatibility checks below passed with existing credentials. Do not interpret a passing DOM test or native compilation as those trials. Scores describe evidence in a practice answer, not hiring likelihood. No guaranteed cost or latency savings are asserted.

### Deliberate real provider checks (2026-11-19)

Existing configured credentials were available. Two bounded synthetic checks used fictional data, without user recordings or private records:

- Actual practice `voice_request`: Deepgram aura-2-thalia-en generated one English question; nova-3 transcribed the generated MP3 exactly. 32,256 audio bytes held in memory only. Observed single-run TTS 3,909 ms and transcription 2,329 ms; these are measurements, not service guarantees. This validates provider auth/model/media compatibility, not physical microphone, echo, speaker or device behavior.
- Actual core Ask `answer`/ModelRouter streaming: OpenAI gpt-6.1-sol returned a cited fictional Cedar/PostgreSQL answer and nonempty partial text. 243 input/21 output tokens, end_turn, one request without retries. No private source data. Final progressive API persistence/cancellation is separately covered by real local-stack tests.

Practice retry comparisons now add bounded observed improvements, current/recurring gaps and verified answer excerpts, retaining rubric/coaching qualifiers without another model call. The model cannot claim a gap was resolved solely because a later feedback response omitted it.

A bounded real practice model check also passed: two requests generated an interview plan and then validated rubric feedback plus a distinct follow-up from a fictional technical answer. Combined observed duration 13,188 ms. This checks actual adapter/schema compatibility, not interview quality across candidates.
