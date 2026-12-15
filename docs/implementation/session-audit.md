# Session quality review

CoRuby serves retained call history to the staff admin through two read-only endpoints under `/v1/admin/session-audit`. Apply migrations through `0075_session_review_outputs.sql` and configure `COPILOT_SESSION_AUDIT_TOKEN` in the product API with a dedicated random token of at least 32 characters. The product API retains its existing encryption keys.

Search targets session IDs and recorded creator IDs, names and emails. Older sessions without a recorded creator appear with an unknown account. The error filter uses failed admissions and recorded session log, finalization and post-call job failures. The timeline includes persisted speech, kept questions, quick and detailed suggestions, recorded feedback, and retained post-call summaries, coaching feedback and standup reports. The product does not retain every transient gateway error. Storage-disabled sessions contain timing and event metadata. Private-context calls, expired history and deleted sessions are excluded.

## Desktop support reports

Apply `0081_staff_support_reports.sql` after the interview admission migration. The read-only staff route `GET /v1/admin/session-audit/support-reports` lists up to 40 submitted reports per page, newest first. It accepts `q` (report ID, account ID, version, component or event code), `accountId`, `platform`, `component` and a filter-bound `cursor`. A row contains the report and account IDs, receipt time, platform, version, event count and one representative component and code. Reports with no events remain visible. The existing audit-only database policy and 30-day retention window apply. XRuby Admin rechecks the HubRuby super admin session for every page and detail request.

When a user sends diagnostics from CoRuby, the app returns a report ID. An authenticated staff service can retrieve that report with `GET /v1/admin/session-audit/support-reports/{report_id}` using the audit credentials below. The response includes the originating account ID, app and platform metadata, and the submitted event codes. An unknown or expired ID returns 404. Reports expire after 30 days and the retention worker deletes expired rows. Account deletion also removes that account's reports.

The desktop submits to `POST /v1/support/reports` with its signed-in account token. The API accepts up to 32 structured events in 12 KiB and five new reports per account per rolling hour. Retrying the same submission returns the same receipt. A 429 response includes a Retry-After value in seconds.

## Staff service authentication

The production XRuby Admin Vercel function requests a signed token with audience `https://coruby.xruby.tech/v1/admin/session-audit`. CoRuby accepts this token only when the audit feature is configured and `COPILOT_SESSION_AUDIT_VERCEL_OIDC_ENABLED=true`. It verifies the team-scoped issuer, RS256 signature, exact production subject, team ID, project ID, environment and validity window. The verifier gets signing keys from the fixed team JWKS URL and caches them. This identity is accepted only on the read-only audit router. [Vercel custom audiences](https://vercel.com/changelog/custom-oidc-token-audiences)

An installation using the dedicated bearer token may configure the XRuby Admin server with `XRUBY_CORUBY_AUDIT_READ_TOKEN` and `XRUBY_CORUBY_AUDIT_API_ORIGIN`. The production Vercel workload can authenticate without receiving the shared secret.

## Stage 0 rollout

1. Use the existing Stage 0 Terraform operator inputs and backend. On first activation, target only `google_secret_manager_secret.app["session-audit-token"]` and `google_secret_manager_secret_iam_member.vm["session-audit-token"]` in the plan. Review that the plan creates the empty secret and VM read grant, then apply the saved plan. Existing containers continue to use their current environment while the secret is empty.
2. Generate a dedicated random token of at least 32 characters without whitespace. From the repository root run `uv run infra/gcp/scripts/stage.py secrets set session-audit-token` and enter it at the hidden prompt.
3. The checked-in production Stage 0 configuration enables both `enable_session_audit` and `enable_session_audit_vercel_oidc`. Review the full plan and apply the change that adds the secret reference and the workload identity flag to the API environment. The normal main-branch deployment applies migration `0062` before starting the new API. If the new release is already running, refresh its API environment with `uv run infra/gcp/scripts/stage.py restart api`.
4. Check `GET /v1/admin/session-audit` without credentials for a 401. From the authenticated admin server, request `GET /v1/admin/session-audit?accountId=<fresh-random-UUID>` and verify a 200 response with an empty `sessions` array. This checks authentication and database access without reading customer history.

To pause review, set `enable_session_audit = false`, apply the reviewed plan, and restart the API. The secret and its versions remain available for reactivation.
