# Connected live usage and billing preparation

The usage dashboard shows confirmed connected minutes. To start or reconnect to a hosted live interview, the payer needs at least one available second. The gateway reserves up to one minute at a time and ends CoRuby assistance when it cannot reserve more time. Standalone CoRuby uses the account’s assigned minutes. With shared billing enabled, CoRuby looks up the payer’s verified HubRuby identity and uses the published hourly Ruby rate for paid accounts. A disconnect releases unused time. Each new attachment opens a new reservation after settling its predecessor. The gateway journals active time every five seconds and retries final settlements with the original operation ID after a process or network failure.

A linked account with paid history always uses HubRuby. An expired, refunded or exhausted allowance stops the interview. A billing outage stops new service. A never-paid account may use its independently assigned CoRuby minutes. The configured allocation for a new account defaults to zero. Meetings, standups and no-call assessments have no published interview charge. See the gateway settings in [the Stage 0 deployment guide](../../infra/gcp/README.md#shared-ruby-allowance-for-live-interviews).

## What counts

The server measures the time a host is connected to a live session after the ready/replay
messages have been sent. Silence counts. Startup before readiness, reconnect gaps, background
generation after disconnect/end, guest connections, and `no_call` sessions do not count.
Pausing guest sharing is not a pause of the host's live service. Concurrent host sessions
in different workspaces each contribute their own connected time to the payer's total.

Each attachment uses a monotonic clock anchored to UTC. Same-process reconnects keep a
consistent UTC mapping even if the system clock changes. It emits a stable-ID checkpoint
every `COPILOT_USAGE_INTERVAL_S` (10 seconds by default), and the remaining confirmed time
on disconnect, normal completion, replacement, or orderly shutdown. A new attachment starts
a new clock. A gateway process crash can lose its unconfirmed tail. Recovery counts only
previously recorded intervals. Abrupt network loss is recognized when the socket detects
it; this is server-observed connection time, not proof that a human was actively listening.

The gateway requests a worker flush when the host socket disconnects, including when the
desktop process is force-quit. While connected, it schedules a flush every 30 seconds by
default. The usage screen reports committed checkpoints and can
lag the active call. This is not a per-audio-frame database write path.
At the default interval, an uninterrupted connected hour produces about 360 checkpoints.
Production storage retention, partitioning, and reporting rollups should be sized from
measured call hours and query load before increasing to the proposed user count.

## Durable records

Migration `0029_usage_ledger.sql` adds:

- `usage_prices`: immutable versions of currency and hourly minor-unit rates.
- `live_usage_sessions`: the authenticated payer, workspace and pinned price for a session.
- `live_usage_events`: the input checkpoints and stable idempotency keys.
- `live_usage_intervals`: accepted, non-overlapping time segments split at UTC midnight.
- `usage_adjustments`: append-only signed monetary corrections with a reason.
- `legacy_usage_estimates`: unpriced snapshots of historical wall-clock totals.

New durable admission pins attribution before the first interval; the worker validates it
when accepting checkpoints. The ledger retains the
distinction between the paying account and the workspace whose context was used. Another
account cannot resume the host connection and silently spend the first account's balance;
it must start a new session. Guest access remains separate from billing attribution.

An event and all its accepted segments commit atomically. Session-level locking serializes
writers; subtracting already-covered time prevents duplicate charges even when overlapping
checkpoints have different IDs. Reusing an event ID with changed contents is rejected.
Durations and money arithmetic use integers; displayed currency totals are rounded once
per reporting currency, not once per checkpoint.

These accounting records have no cascading foreign key to retained interview history.
Deleting a transcript/session therefore cannot change measured usage. Content-free accounting
records are retained independently of account/workspace deletion; there are no transcripts,
resumes, email addresses, or tokens in the ledger. A production accounting-retention policy
and controlled purge process are separate from the interview-history deletion workflow.

Runtime API roles can read only their authenticated payer's measured usage and cannot write
usage or adjustments. Workers append records under the workspace scope. A trusted correction
helper exists; no public payment or adjustment endpoint is exposed.

## Pricing configuration

The gateway defaults to a **tracking estimate of USD $5/hour**:

```text
COPILOT_BILLING_PRICE_VERSION=live-usd-v1
COPILOT_BILLING_CURRENCY=USD
COPILOT_BILLING_RATE_MINOR_PER_HOUR=500
COPILOT_USAGE_INTERVAL_S=10
```

Change the price version whenever changing its rate/currency. Existing sessions resume at
their original rate. The database rejects reuse of a price version with a different price.
The estimate does not include taxes, prepaid pack allocation, payment fees, or subscription
discounts. The estimate is informational and payment collection is disabled.

`GET /v1/usage?month=YYYY-MM` reports payer-scoped measured time, daily totals, price/currency
estimates, and the last recorded checkpoint from one consistent database snapshot. Responses
are not cached. The existing combined
`live_seconds` / `live_minutes` fields remain for older clients; new clients distinguish
measured connected time from nonbillable historical estimates.

`GET /v1/usage/totals?session_id=UUID` returns confirmed lifetime and optional current-session
seconds/minutes from one payer-scoped snapshot. It reads the merged connected ranges, so
polling does not scan every historical checkpoint. Unknown or another account's session
returns 404, including in a shared workspace. Totals survive call-history deletion.

## Assigning live minutes from an admin site

Store the same high-entropy `COPILOT_USAGE_ADMIN_TOKEN` secret on the API and on the
trusted admin site's backend. Keep it in a secret store and call the API over HTTPS
from that backend. On the GCP stage, enable `enable_usage_admin`, then populate the
secret with `python infra/gcp/scripts/stage.py secrets set usage-admin-token` before
restarting the API. An empty or missing secret disables minute administration. Apply
the database migrations through `0039` before deploying the API.

The admin site's backend can read the signup allowance with
`GET /v1/admin/defaults/minutes`. To change it, send `PUT` to the same URL with the
service token in `Authorization: Bearer <service token>` and a JSON body such as
`{"assigned_minutes": 60}`. Both methods return the current default in that same shape.
The initial default is zero. On account creation, the database copies the current default
into the payer's lifetime allocation. For example, if you change the default from 60 to
15, the next new account starts with 15 minutes. A previously created account that
started with 60 keeps its allocation and usage history. Additional profiles or workspaces
under an existing account share that account's allowance.

`PUT /v1/admin/accounts/{account_id}/minutes` takes the Career Pilot payer's account UUID
(the `id` returned by `GET /v1/me`), an `Authorization: Bearer <service token>` header
and a JSON body with the desired lifetime total. A server-to-server `GET` at the same
URL takes the same credential and reads the current balance before editing.

```json
{"assigned_minutes": 120}
```

The response is HTTP 200 with the account UUID, `assigned_minutes` and `remaining_minutes`.
For example, a payer with 22.5 measured minutes receives 97.5 remaining minutes after
the assignment above. Repeating the request sets the same total. An external admin
can raise or lower the total, including setting it to zero. Usage history is preserved.
The API returns 401 for a missing or invalid service token, 404 for an unknown or inactive
account, 422 for an invalid UUID or value, and 503 when administration is disabled.
The supported assignment is a whole number from 0 through 2,147,483,647.

Accounts created before signup allowances were introduced keep their individual allocations,
including zero for accounts with no assignment. The signed-in desktop reads
`assigned_minutes` and `remaining_minutes` from `GET /v1/usage/totals`. The balance
subtracts confirmed lifetime host time across the payer's workspaces, including usage
before the first assignment. The reported balance stops at zero.

The desktop reads `GET /v1/usage/wallet` for the signed-in payer. For paid accounts the
title-bar badge shows how many interview minutes the shared wallet covers at the current
hourly rate. Opening the badge shows the Ruby balance and rate. Funds already reserved by other sessions or products
are excluded. Opening interview setup or returning to the app refreshes the estimate.
The same wallet endpoint reports unreserved seconds as fractional minutes for accounts using assigned time. At zero, the desktop disables **Start session** for interviews. The overlay measures
the current session, and the account's usage history reports connected time.

## Migration and deployment

Completed historical sessions are snapshotted once as nonbillable estimates. Older gateways
can still finalize sessions through the legacy snapshot trigger. An already-running legacy
session remains legacy when resumed; only a new session starts connected-time measurement.
Historical wall time is never converted into a charge at the new rate.

Use the coordinated cutover in [production data foundation](production-data-foundation.md).
Although the metering tables are additive, the combined ownership migration changes RLS
and write contracts: drain calls and stop old writers before applying the full chain.
Rehearse against a backup using the normal migration runner; do not drop accounting
records or rewrite applied migration files.
The coordinated release applies the database changes without resizing the current VM
or enabling payment collection. Check the deployed schema/image versions for rollout status.

## Related reliability changes

Retained gateway logs and host send queues have entry and byte limits. Retention overflow
ends service explicitly instead of silently evicting accepted history. Slow host consumers
are disconnected resumably. Active-session claim/replacement is atomic, and new connections
are rejected when ownership cannot be verified. Lease acquisition for resumes and expired
lease recovery check session state atomically, so ended/deleted state cannot be revived by
a delayed reconnect or renewal. A bounded append receipt makes retrying
a storage write safe when its acknowledgement was lost. Flushes query only the question IDs
needed by the batch, with child lookup indexes supplied by migration `0030`.
For measured sessions, history deletion waits for durable finalization, release of the gateway
lease, and an empty retained log. An ended socket alone does not prove that usage was saved.

The account/workspace migration, synchronous durable session admission, operations/outbox,
worker generation checks and reserved persistence capacity are now implemented alongside
metering. This does not certify 1,000 concurrent calls or provide high availability on one
VM. Production load, restore and infrastructure failover testing remain deployment gates.
The current Valkey-to-worker persistence path can lose uncommitted data during a host failure,
prolonged storage outage, or shutdown that exceeds its drain window. Only retained, committed
usage contributes to estimates; enabling actual collection
requires reconciling those failure cases and deciding service-failure credit policy.
