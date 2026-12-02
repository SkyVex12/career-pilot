# Google Calendar and Outlook: deployment and verification

The calendar backend uses real provider authorization-code and read-only calendar APIs. No sample calendar data is installed. A provider is unavailable until its server configuration is complete and valid. Background call suggestions remain independent of calendar access.

## Server configuration

Apply the database migrations in order through `0044_calendar_provider_accounts.sql` before deploying the multi-account API. The migration preserves existing connections and their encrypted tokens, calendar selections, meetings and saved context. The API router is mounted at `/v1`. Calendar access requires the signed-in account and active profile. The public OAuth callback checks the stored account and profile authorization before exchanging the code.

For Google, configure a **Web application** OAuth client, enable the Google Calendar API, and register the exact backend callback URL:

- `COPILOT_CALENDAR_GOOGLE_CLIENT_ID`
- `COPILOT_CALENDAR_GOOGLE_CLIENT_SECRET`
- `COPILOT_CALENDAR_GOOGLE_REDIRECT_URI=https://API-HOST/v1/calendars/google/callback`

For Outlook, configure a Microsoft Entra **Web** application with delegated permissions and the exact callback URL:

- `COPILOT_CALENDAR_OUTLOOK_CLIENT_ID`
- `COPILOT_CALENDAR_OUTLOOK_CLIENT_SECRET`
- `COPILOT_CALENDAR_OUTLOOK_REDIRECT_URI=https://API-HOST/v1/calendars/outlook/callback`
- `COPILOT_CALENDAR_OUTLOOK_TENANT=common` (or the intended tenant ID/domain; account audience must match the app registration)

Use the deployment's secret-storage injection for client secrets. They belong only on the API server, never in desktop/frontend configuration or browser storage. HTTPS is required except localhost/127.0.0.1 development callbacks. Configure ingress/access logs to redact callback query strings; the application request logger records paths without queries. No separate callback CORS permission is needed for the provider's top-level redirect.

Google requests `calendar.calendarlist.readonly` and `calendar.events.readonly`, with offline access. Google may require verification for production distribution.

In the Microsoft Entra app registration, open **API permissions** > **Add a permission** > **Microsoft Graph** > **Delegated permissions**. Register `Calendars.ReadBasic` for the default connection and `Calendars.Read` for accounts that need the read-only retry. Leave shared-calendar, write and application permissions unchecked. An organization can require its administrator to approve delegated consent.

CoRuby first requests `Calendars.ReadBasic` and `offline_access`. If Microsoft Graph rejects that calendar access, the user can choose to reconnect the affected account and consent to `Calendars.Read`. Accounts working with basic access keep their existing grant. With either permission, CoRuby lists calendar metadata and reads only selected event fields, including titles, times, response status and recurrence identifiers, from the calendars the user selects. It does not retrieve meeting bodies or attachments.

Official references: [Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server), [Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth), [Google CalendarList](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList/list), [Google recurring-instance listing](https://developers.google.com/workspace/calendar/api/v3/reference/events/list), [Microsoft authorization code and PKCE](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), [Microsoft calendarView](https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview?view=graph-rest-1.0).

## Enabling calendars on the hosted CoRuby API

Each provider can be enabled independently. The desktop app reads availability from the API when you select **Calendar → Refresh connection status**.

| Provider | Register in the provider console | Authorized Web redirect URI |
| --- | --- | --- |
| Google Calendar | In the OAuth client's project, enable the Google Calendar API. In Google Auth Platform → Clients, create a **Web application** named **CoRuby Calendar**. Leave JavaScript origins empty. In Data Access, add the two read-only Google scopes above. If the audience is External and in Testing, add the Google accounts that will try the integration under Audience → Test users. | `https://coruby.xruby.tech/v1/calendars/google/callback` |
| Outlook Calendar | In Microsoft Entra → App registrations, create a **Web** registration. For the default `common` tenant, choose accounts in any organizational directory and personal Microsoft accounts. Add the Microsoft Graph delegated permissions above and create a client secret. Use its **Value**. | `https://coruby.xruby.tech/v1/calendars/outlook/callback` |

Create the registrations in [CoRuby's Google Auth Platform](https://console.cloud.google.com/auth/clients?project=career-pilot-512115) or the [Microsoft Entra admin center](https://entra.microsoft.com/). Google sign-in for the desktop app uses its own Desktop client.

1. Apply the Stage 0 Terraform configuration with the calendar client IDs empty on first setup. This creates the empty Secret Manager containers. Review the plan before applying it.
2. Store the client secret for each provider you registered using the hidden prompt. Run the corresponding command from the repository root.

   ```sh
   uv run infra/gcp/scripts/stage.py secrets set calendar-google-client-secret
   uv run infra/gcp/scripts/stage.py secrets set calendar-outlook-client-secret
   ```

3. Add only the public client IDs you registered to the Stage 0 variable file, using `google_calendar_client_id` or `outlook_calendar_client_id`. For a single-tenant Microsoft registration, also set `outlook_calendar_tenant` to its directory ID. Set `calendar_callback_origin` to the public HTTPS origin that serves the callback routes. Stage 0 uses `https://coruby.xruby.tech`. Keep the provider's secret in Secret Manager.
4. Run `terraform -chdir=infra/gcp/envs/stage0 plan` and check the changes inside the VM’s `copilot-env` metadata. Reconcile any unrelated live settings before applying the plan. Run `uv run infra/gcp/scripts/stage.py restart api` on a running stage to load the new settings.
5. In CoRuby, open **Calendar → Calendar connections → Connect read-only calendar**. Complete consent in the browser and return to the desktop app. Select your calendars, then click **Sync calendar**. The month view shows the selected calendars’ synced events. For another account, choose **Add another Google account** or **Add another Outlook account**. Meeting preparation uses timed meetings starting within the next 30 minutes or already in progress.

For a local API, set the provider variables in the root `.env` using the examples in `.env.example`. Register the matching localhost callback and restart `uv run copilot-api` from the repository root to load the new settings.

## Flow and API contract

All paths below use `/v1`. Authenticated calls use the existing authorization and profile headers. Account-aware clients pass `?connection_id=<uuid>` to selection, sync, context and disconnect actions. A connection belongs to the signed-in account and active profile. Omitting the ID selects the lowest-numbered account for that provider, preserving existing clients’ behavior.

1. `GET /calendars?all_accounts=true` returns every configured connection with its `connection_id`, `account_label`, provider, availability, status, calendars, selected IDs, `last_sync_at`, `next_sync_at` and sanitized error. The default response exposes one entry per provider.
2. `POST /calendars/{google|outlook}/connect` returns `authorization_url` and `connection_id`. Open the URL in the user's browser. Pass `?add_account=true` to connect another account, or `?connection_id=<uuid>` to reauthorize that specific connection. The API stores a ten-minute, one-use state bound to the account, profile, connection and PKCE verifier. A newer attempt for the same connection invalidates the older attempt. The cache key contains only the state hash.
3. The provider redirects to `/calendars/{provider}/callback`. The callback consumes the state atomically, checks current profile access, exchanges the code with PKCE, lists calendars and encrypts the credentials and cache using the account's data key. The browser confirmation directs the user back to CoRuby, where they choose calendars and sync. Provider credentials stay on the server. The desktop refreshes connection status when it regains focus and also offers **Refresh connection status**.
4. `PATCH /calendars/{provider}/selection` accepts `{ "calendar_ids": ["provider-calendar-id"] }`, with at most ten IDs drawn from that connection's returned calendars. Selection changes clear cached events.
5. `POST /calendars/{provider}/sync` fetches the selected calendars for that connection and returns its next eligible time in `next_sync_at`. Each connection can sync once per five minutes. A cooldown response uses HTTP 429 with `Retry-After` in seconds. The desktop displays the eligible local time. Synchronization reads yesterday through fourteen days ahead, up to five pages per collection and 2,000 events per connection. A successful snapshot replaces cached instances, including removals. Sync is explicit and read-only. An exceeded provider limit returns an error and preserves the previous successful snapshot.
6. `GET /meeting-preparation?all_accounts=true` returns the participating connections’ upcoming/ongoing meetings in the next thirty minutes with title, aware UTC times, overlap indicators, profile-scoped application/resume/JD candidates, confirmed selection, previous recurring notes/actions, and connection freshness/error states. It also returns up to 500 current-profile application choices and 200 recent authorized saved calls (plus older calls already linked to a displayed meeting). Users can correct title matches to another application and explicitly link a saved call. Title matches always require user confirmation. No profile switch, session creation, recording, or auto-join occurs. The default query uses one connection per provider.
7. `PUT /calendars/{provider}/context` saves explicit context for a cached selected meeting: `{ "calendar_id": "...", "instance_id": "...", "application_id": "UUID or null", "session_id": "UUID or null", "unfinished_actions": ["..."] }`. Application/session IDs must belong to the current profile. Private session notes additionally require the current account. Saved context/actions are encrypted; recurring history is scoped to connection, calendar, series and profile. Only ended, accessible calls can be linked. Unfinished actions are explicit user input; no action extraction or model request is made. For recurring meetings, the most recently saved action list replaces the series's open-action state, including an empty list; completing an action therefore does not resurrect it from older occurrences. Historical linked notes remain available while their source call is authorized and retained. The UI labels the action list as a replacement and lets users remove a call link.
8. `DELETE /calendars/{provider}` deletes local credentials, cached calendar metadata/events, and saved context immediately, then attempts provider revocation. The response reports `provider_revoked` and `provider_consent_removal_required`. Local deletion succeeds even when credential decryption or the provider is unavailable. Pending callbacks cannot recreate a disconnected connection.

9. `GET /calendars/events` returns every event in the selected, synced calendar snapshots across the user's connections. Each item includes `provider`, `connection_id`, `account_label`, `calendar_id`, `calendar_name`, `instance_id`, `title`, `start`, `end` and `all_day`. Timed events use UTC instants. All-day events use an inclusive start date and an exclusive end date, so their display follows calendar dates across time zones.

Reauthorizing a connection clears its selections, cached meetings and confirmed associations because the user may choose a different external account. Adding another account creates a separate connection with its own selections, cache and sync cooldown.

## Failure and security behavior

Expired access tokens refresh under a row lock; rotated credentials commit before event fetching so a later provider failure cannot roll them back. Revocation/expired permission marks the connection `reauth_required`; transient/offline/rate-limit failures retain the last encrypted successful cache with an explicit error state. Sync and disconnect/reconnect races cannot overwrite a changed connection. Profile authorization is checked at consent and on every authenticated operation.

Google revocation uses its token-revocation endpoint. Microsoft does not expose an equivalent per-refresh-token revocation endpoint under these minimal calendar scopes. Disconnect deletes the local tokens and cache, and reports that the user may remove the application's consent in Microsoft My Apps/account permissions. The app does not request broad directory permissions or revoke all of a user's Microsoft sessions.

Graph pagination URLs are restricted to the HTTPS Microsoft Graph origin and `/v1.0/me/` path; bearer tokens cannot follow a provider-supplied external next link. HTTP redirects are disabled. Upstream error bodies, authorization codes, tokens, and client secrets are never included in user-facing errors. Calendar token/cache columns and saved associations use separate authenticated-encryption namespaces and row IDs; account RLS plus an explicit profile filter bounds access.

Google recurring events are expanded with `singleEvents=true`; Outlook uses `calendarView`. Cancelled/deleted and declined instances are excluded; all-day entries are retained in the cache but do not become call reminders. Timezone offsets are normalized to UTC, with explicit Graph UTC responses; invalid or missing timestamps/timezones fail synchronization rather than silently attaching the wrong meeting context. Meeting links are not required.

## Validation evidence and remaining setup

Executable on this host: 23 calendar adapter/policy tests, plus the earlier 25 call-policy/meeting-preparation tests, all passing. Ruff and Pyright pass for the new calendar core/routes/tests.

The real database/RLS/encryption lifecycle test is `apps/api/tests/test_calendar_stack.py`. It passed against the restored local PostgreSQL/Valkey stack on 2026-11-19, covering migrations, encrypted tokens/cache, one-use consent state, account isolation, sync, preparation, and disconnect despite provider revoke failure. Real Google/Microsoft credentials and external consent were not available. Re-run against the repository local stack before release:

`python -m pytest apps/api/tests/test_calendar_stack.py -q`

Real Google and Microsoft consent, tenant policies, token refresh/revocation, and provider data require configured production/test OAuth applications and user accounts. No real external calendar consent or real meeting test was performed by this implementation task.


Post-merge completion checks (2026-11-19): full application correction, saved ended-call association and latest recurring action-state replacement are covered by three desktop tests and the new migrated-stack lifecycle test. The stack test proves unmatched selection, encrypted linked notes, empty action completion, separate-series isolation, foreign/private/live call rejection and source deletion. Scoped backend Ruff/Pyright, desktop TypeScript and 35 deterministic calendar/policy checks pass. The existing calendar-to-Ask regression is included in the final combined retrieval run; it is not replaced by mocks of the calendar lifecycle.
