# Google Calendar and Outlook: deployment and verification

The calendar backend uses real provider authorization-code and read-only calendar APIs. No sample calendar data is installed. A provider is unavailable until its server configuration is complete and valid. Background call suggestions remain independent of calendar access.

## Calendar invitations and attachments

In **Settings → Calendar → Session materials**, **Automatically sync invitations and attachments** is on by default. It applies to every calendar and profile for the signed-in account. Calendar sync, opening an event and starting its session can refresh the materials. The event’s **Attachments** section lists its files and their import status. CoRuby reads up to four files per invitation, including HTML documents, text-based PDFs and Excel workbooks. Password-protected files and image-only PDFs show an unavailable status. Outlook cloud links in the invitation can be opened in the original provider. Google Docs and Sheets attached as Drive files are exported for reading.

CoRuby uses the meeting title, time, organizer, attendees, location and invitation description supplied by the calendar. Each import belongs to the signed-in account, profile and meeting occurrence. Sessions using these materials are private to the account. When a session has planned guests, you can start privately with the materials or start with your guests.

Turning the setting off pauses imports and prevents sessions from loading previously imported material. Calendar events and their original invitation details remain available. Turning it back on resumes sync. If you excluded individual events using an earlier desktop version, **Restore excluded events** in the same settings section lets you include them again.

Enable the **Google Drive API** in the calendar OAuth project to import files attached to Google Calendar events. When the user chooses **Allow Drive files**, CoRuby requests `https://www.googleapis.com/auth/drive.readonly` and downloads eligible files listed on that event. Public use of this restricted scope may require Google verification. For Outlook, the existing Microsoft Graph delegated `Calendars.Read` permission covers event file attachments. [Google Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Microsoft Graph event attachments](https://learn.microsoft.com/en-us/graph/api/event-list-attachments)

The gateway retrieves the imported text from the authenticated CoRuby API when a private calendar call starts or reconnects. Deployments where the gateway and API run on different hosts should set `COPILOT_CALENDAR_API_URL` to the trusted API origin. The standard host deployment uses `http://127.0.0.1:8080`.

## Server configuration

Apply the database migrations in order through `0055_calendar_appointments.sql` before deploying this API. Existing connections keep their tokens, calendar selections, events and IDs. Existing call setups stay in the profile where they were saved. The API router is mounted at `/v1`.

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

In the Microsoft Entra app registration, open **API permissions** > **Add a permission** > **Microsoft Graph** > **Delegated permissions**. Register `Calendars.ReadBasic` for basic calendar access, `Calendars.Read` for invitation details and `Calendars.Read.Shared` for shared calendars. An organization can require its administrator to approve delegated consent.

The current desktop requests `Calendars.Read` and `offline_access` when connecting a new Outlook account with invitation details. Older clients request `Calendars.ReadBasic` and `offline_access`. An existing basic connection can request `Calendars.Read` from an event's detail view. When Microsoft asks for additional access to a selected shared calendar, CoRuby offers sign-in for that selection and retries it after approval. Users can cancel a pending sign-in. Each attempt expires ten minutes after it starts. Existing calendar access and selections stay available when the user cancels or lets an attempt expire. CoRuby checks the default calendar ID before changing credentials on an existing account.

Background sync reads selected calendars’ event titles, times, response status and recurrence identifiers. Opening an event retrieves the available description, location, organizer, attendees and meeting links for that occurrence. CoRuby fetches files attached to the event when importing call materials.

Official references: [Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server), [Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth), [Google CalendarList](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList/list), [Google recurring-instance listing](https://developers.google.com/workspace/calendar/api/v3/reference/events/list), [Microsoft authorization code and PKCE](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), [Microsoft calendarView](https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview?view=graph-rest-1.0), [shared Outlook calendars](https://learn.microsoft.com/en-us/graph/outlook-get-shared-events-calendars).

## Enabling calendars on the hosted CoRuby API

Each provider can be enabled independently. Open **Calendar** or use the refresh icon beside **Today** to read the current connection status.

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
5. Open **Calendar** in CoRuby and click **Add calendar** under **Calendar connections**. Choose Google or Outlook, finish consent in the browser, then click the account card to choose which calendars to display. Open **Month** or **Week** and click an event to see its original invitation. A repeat icon marks events that belong to a Google or Outlook series. Click **Set up call**, or **Edit setup** for a saved setup. For a recurring meeting, choose **This event** or **Entire series** from the dropdown. The editor shows which meetings you’re editing. Saving or removing the setup applies to that choice, including matching events synced later. A configured work meeting shows its company and a **Start call** button. The **Details** section preserves invitation paragraphs and line breaks. Web addresses stay visible and clickable. Long addresses show an ellipsis to fit, and Location stays on one line. Hover over a link to see its full destination. The copy icon beside the meeting link copies its full address. Use the **Add calendar** card next to your accounts to connect another.

For a local API, set the provider variables in the root `.env` using the examples in `.env.example`. Register the matching localhost callback and restart `uv run copilot-api` from the repository root to load the new settings.

## Flow and API contract

All paths below use `/v1`. Authenticated calls use the existing authorization and profile headers. Account-aware clients pass `?connection_id=<uuid>` to selection, sync, context and disconnect actions. Calendar connections, selections and synced events belong to the signed-in CoRuby account. Switching to another accessible profile shows the same calendars. People who share a profile each see their own connected accounts. Call setups, notes and linked calls are private to the signed-in account within each profile. Omitting the ID selects the lowest-numbered account for that provider, preserving existing clients’ behavior.

1. `GET /calendars?all_accounts=true` returns every configured connection with its `connection_id`, `account_label`, provider, availability, status, calendars, selected IDs, `last_sync_at`, `next_sync_at` and sanitized error. The default response exposes one entry per provider. During consent, watch `authorization_pending` on the exact connection. For Outlook, `event_details_granted` is `true` for a full invitation read grant, `false` for basic access, and `null` for an older grant whose scope is unknown.
2. `POST /calendars/{google|outlook}/connect` returns `authorization_url` and `connection_id`. Open the URL in the user's browser. Pass `?add_account=true` to connect another account, or `?connection_id=<uuid>` to reauthorize that specific connection. Add `event_details=true` on Outlook to request full read-only invitation details for the new or selected account. The API stores a ten-minute, one-use state bound to the account, provider, connection, requested permission and PKCE verifier. A newer attempt for the same connection invalidates the older attempt. The cache key contains only the state hash.
3. The provider redirects to `/calendars/{provider}/callback`. The callback consumes the state atomically, checks the connection owner and pending nonce, exchanges the code with PKCE, lists calendars and encrypts the credentials and cache using the account's data key. The browser confirmation directs the user back to CoRuby to choose calendars to sync. Provider credentials stay on the server. The desktop checks pending connections until sign-in completes or expires. Users can also refresh manually using the icon beside **Today**.
4. `PATCH /calendars/{provider}/selection` accepts `{ "calendar_ids": ["provider-calendar-id"] }`, with at most ten IDs drawn from that connection's returned calendars. CoRuby keeps events for calendars that remain checked and removes events for unchecked calendars. Checking another calendar imports its events immediately, including during the account’s full-sync cooldown. A provider failure can return a saved selection with a sync warning. After granting shared Outlook access, the desktop retries the saved selection through `POST /calendars/{provider}/selection/retry`, which reads the selections currently stored for that connection.
5. `POST /calendars/{provider}/sync` fetches the selected calendars for that connection. Page-open and focus refreshes have a five-minute cooldown, exposed as `next_sync_at`. The refresh button sends `manual=true` and can run again immediately. Overlapping requests share a provider read. A provider rate limit uses HTTP 429 and `Retry-After`. Synchronization reads yesterday through fourteen days ahead, up to five pages per collection and 2,000 events per connection. A successful snapshot replaces cached instances, including removals.
6. `GET /meeting-preparation?all_accounts=true` returns the participating connections’ upcoming/ongoing meetings in the next thirty minutes with title, aware UTC times, overlap indicators, profile-scoped application/resume/JD candidates, confirmed selection, previous recurring notes/actions, and connection freshness/error states. It also returns up to 500 current-profile application choices and 200 recent authorized saved calls (plus older calls already linked to a displayed meeting). Users can correct title matches to another application and explicitly link a saved call. Title matches always require user confirmation. No profile switch, session creation, recording, or auto-join occurs. The default query uses one connection per provider.
7. `PUT /calendars/{provider}/context` saves explicit context for a cached selected meeting: `{ "calendar_id": "...", "instance_id": "...", "application_id": "UUID or null", "session_id": "UUID or null", "unfinished_actions": ["..."] }`. Application/session IDs must belong to the current profile. Private session notes additionally require the current account. Saved context/actions are encrypted; recurring history is scoped to connection, calendar, series and profile. Only ended, accessible calls can be linked. Unfinished actions are explicit user input; no action extraction or model request is made. For recurring meetings, the most recently saved action list replaces the series's open-action state, including an empty list; completing an action therefore does not resurrect it from older occurrences. Historical linked notes remain available while their source call is authorized and retained. The UI labels the action list as a replacement and lets users remove a call link.
8. `DELETE /calendars/{provider}` deletes local credentials, cached calendar metadata/events, and saved context immediately, then attempts provider revocation. The response reports `provider_revoked` and `provider_consent_removal_required`. Local deletion succeeds even when credential decryption or the provider is unavailable. Pending callbacks cannot recreate a disconnected connection.

9. `GET /calendars/events` returns every event in the selected, synced calendar snapshots across the user's connections. Each item includes `provider`, `connection_id`, `account_label`, `calendar_id`, `calendar_name`, `instance_id`, `title`, `start`, `end`, `all_day` and `is_recurring`. A null recurrence flag means the snapshot has no series information. Timed events use UTC instants. All-day events use an inclusive start date and an exclusive end date, so their display follows calendar dates across time zones.

10. `GET /calendars/{provider}/event-details` takes `connection_id`, `calendar_id` and `instance_id`. Opening a synced event uses that connection to read the exact occurrence from Google or Outlook. The response includes the invitation fields the provider makes available and uses `Cache-Control: private, no-store`. On Outlook, `needs_detail_consent` tells the desktop when to offer read-only invitation access. An empty accessible invitation body is a valid result.
11. `GET /calendars/{provider}/context` takes the same event identifiers and returns its saved CoRuby call setup, including the application or company name and focused document names. Send `call_context` with the existing context PUT to save the configuration for this event. A null value removes it. Editing a calendar event uses the same Interview and Work setup as the Call tab. Starting a call rechecks the saved configuration.

The event list and context endpoint return `supports_series_setup` and `setup_version`. Editing uses those values immediately. Recurring events offer **This event** and **Entire series**. A single event opens its call setup directly. The desktop sends `expected_setup_version` when saving or removing launch settings. If the selected event’s setup changed in the meantime, the API returns HTTP 409 so the user can reopen the latest setup. The context endpoint also returns the effective `setup_scope` for recurring meetings. The API continues to resolve previously saved `following` rules. Notes and linked calls stay with each occurrence.

`GET /calendars/preferences` returns the signed-in account’s `sync_invitation_materials` flag and count of excluded events. `PUT /calendars/preferences` accepts a JSON boolean under `sync_invitation_materials`. `DELETE /calendars/preferences/exclusions` clears previous per-event exclusions across the account’s accessible profiles.

Click an empty half-hour in Week view, or select a date in Month view and use the plus button beside the day’s heading, to schedule a CoRuby call. Saving creates the appointment and its Interview or Work setup together. The signed-in account owns the title and times. Switching profiles inside setup opens that profile’s saved choices for the same appointment. CoRuby appointments work without a connected provider.

### Windows meeting reminders

CoRuby schedules Windows notifications 15, 10 and 5 minutes before timed meetings from selected Google and Outlook calendars and appointments created in CoRuby. Windows uses your notification settings at delivery. The notification shows the lead time and a session action. The meeting title, attendees and link stay out of the notification.

Choose **Set up session** to configure an upcoming meeting, or **Start session** when a saved setup is available. CoRuby checks the latest event and setup when you choose the action. If several accessible profiles have a setup, it uses your **Me** profile first, then a stable choice among the others.

`GET /calendars/reminders` returns the signed-in account’s timed occurrences, start and end instants, and the accessible setup mode and profile when configured. The snapshot reads synced events locally on the server. Older desktop clients use `GET /calendars/interview-reminders`.

A regular reconnect can replace the external account and clears the previous selections, cached meetings and confirmed associations. An explicit Outlook invitation-detail upgrade checks the mailbox's default calendar ID and retains these settings. Adding another account creates a separate connection with its own selections, cache and sync cooldown.

## Failure and security behavior

Expired access tokens refresh under a row lock; rotated credentials commit before event fetching so a later provider failure cannot roll them back. Revocation/expired permission marks the connection `reauth_required`; transient/offline/rate-limit failures retain the last encrypted successful cache with an explicit error state. Sync and disconnect/reconnect races cannot overwrite a changed connection. Authenticated requests validate the selected profile. The callback completes consent for the account that started it, including after a profile switch.

Google revocation uses its token-revocation endpoint. Microsoft does not expose an equivalent per-refresh-token revocation endpoint under these minimal calendar scopes. Disconnect deletes the local tokens and cache, and reports that the user may remove the application's consent in Microsoft My Apps/account permissions. The app does not request broad directory permissions or revoke all of a user's Microsoft sessions.

Graph pagination URLs are restricted to the HTTPS Microsoft Graph origin and `/v1.0/me/` path; bearer tokens cannot follow a provider-supplied external next link. HTTP redirects are disabled. Upstream error bodies, authorization codes, tokens, and client secrets are never included in user-facing errors. Calendar token/cache columns and saved associations use separate authenticated-encryption namespaces and row IDs; account RLS protects calendar grants and events. Queries for call setup and preparation also match the active profile.

Google recurring events are expanded with `singleEvents=true`; Outlook uses `calendarView`. Cancelled/deleted and declined instances are excluded; all-day entries are retained in the cache but do not become call reminders. Timezone offsets are normalized to UTC, with explicit Graph UTC responses; invalid or missing timestamps/timezones fail synchronization rather than silently attaching the wrong meeting context. Meeting links are not required.

## Validation evidence and remaining setup

Executable on this host: 23 calendar adapter/policy tests, plus the earlier 25 call-policy/meeting-preparation tests, all passing. Ruff and Pyright pass for the new calendar core/routes/tests.

The real database/RLS/encryption lifecycle test is `apps/api/tests/test_calendar_stack.py`. It passed against the restored local PostgreSQL/Valkey stack on 2026-11-19, covering migrations, encrypted tokens/cache, one-use consent state, account isolation, sync, preparation, and disconnect despite provider revoke failure. Real Google/Microsoft credentials and external consent were not available. Re-run against the repository local stack before release:

`python -m pytest apps/api/tests/test_calendar_stack.py -q`

Real Google and Microsoft consent, tenant policies, token refresh/revocation, and provider data require configured production/test OAuth applications and user accounts. No real external calendar consent or real meeting test was performed by this implementation task.


Post-merge completion checks (2026-11-19): full application correction, saved ended-call association and latest recurring action-state replacement are covered by three desktop tests and the new migrated-stack lifecycle test. The stack test proves unmatched selection, encrypted linked notes, empty action completion, separate-series isolation, foreign/private/live call rejection and source deletion. Scoped backend Ruff/Pyright, desktop TypeScript and 35 deterministic calendar/policy checks pass. The existing calendar-to-Ask regression is included in the final combined retrieval run; it is not replaced by mocks of the calendar lifecycle.
