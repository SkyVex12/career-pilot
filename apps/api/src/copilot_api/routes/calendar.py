"""Account-owned calendars with profile-specific meeting preparation."""

import hashlib
import json
import secrets
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal, Self, cast
from uuid import UUID

import httpx2
from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Query, Response
from fastapi.responses import HTMLResponse
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    field_validator,
    model_validator,
)

from copilot_api.application_setup import select_calendar_target
from copilot_api.calendar_page import calendar_connected_page, calendar_error_page
from copilot_api.calendar_series_setup import (
    SeriesRules,
    call_context,
    effective_call_context,
    load_series_rules,
    next_setup_revision,
    save_series_rule,
)
from copilot_api.calendar_sync import run_sync
from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.routes.consent_view import prefers_html
from copilot_core import calendars, profiles, seats, workplace
from copilot_core.auth import Principal
from copilot_core.calendar_material_context import file_access_granted, material_sync_enabled
from copilot_core.calendars import CalendarClient, CalendarError, Provider, ProviderConfig
from copilot_core.db import Conn, user_tx
from copilot_core.identities import normalize_email
from copilot_core.ids import uuid7
from copilot_core.languages import recognition_supported, validate_language
from copilot_core.meeting_preparation import (
    ApplicationContext,
    CalendarMeeting,
    PreviousMeeting,
    prepare_meetings,
)
from copilot_core.valkey_client import text

router = APIRouter()
TABLE = "calendar_connections"
CONSENT_LIFETIME = timedelta(minutes=10)


def provider_http() -> httpx2.AsyncClient:
    return httpx2.AsyncClient(timeout=10, follow_redirects=False)


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    calendar_ids: list[str] = Field(max_length=10)


def config_of(provider: Provider) -> ProviderConfig:
    config = calendars.configured(provider)
    if config is None:
        raise HTTPException(503, "This calendar provider has not been configured on the server")
    return config


async def connection(
    conn: Conn,
    provider: Provider,
    account_id: UUID,
    connection_id: UUID | None = None,
    *,
    lock: bool = False,
) -> Any:
    row = await conn.fetchrow(
        "select * from app.calendar_connections where provider=$1 and user_id=$2"
        " and ($3::uuid is null or id=$3) order by account_number limit 1"
        + (" for update" if lock else ""),
        provider,
        account_id,
        connection_id,
    )
    if row is None:
        raise HTTPException(404, "Calendar is not connected for this account")
    return row


async def connection_rows(conn: Conn, account_id: UUID, all_accounts: bool) -> list[Any]:
    columns = "*" if all_accounts else "distinct on (provider) *"
    return await conn.fetch(
        f"select {columns} from app.calendar_connections where user_id=$1"
        " order by provider, account_number",
        account_id,
    )


def account_label(row: Any, cache: dict[str, Any]) -> str:
    for item in cache["calendars"]:
        if item.get("account_label"):
            return item["account_label"]
    provider = "Google" if row["provider"] == "google" else "Outlook"
    return f"{provider} account {row['account_number']}"


def cached_primary_id(calendars_list: list[dict[str, Any]]) -> str | None:
    # Both providers mark the primary calendar with its owner's address.
    defaults = [item["id"] for item in calendars_list if item.get("account_label")]
    return defaults[0] if len(defaults) == 1 else None


def outlook_read_retry(row: Any) -> bool:
    if row is None or row["provider"] != "outlook":
        return False
    if row["last_error"] in (calendars.OUTLOOK_READ_RETRY, calendars.OUTLOOK_READ_DENIED):
        return True
    # Older releases used the same text for revoked existing grants and failed first consent.
    return (
        row["last_error"] == calendars.LEGACY_REVOKED
        and row["token_enc"] is None
        and row["status"] == "reauth_required"
    )


async def next_sync(svc: Services, connection_id: UUID) -> datetime | None:
    ttl = int(await svc.valkey.pttl(f"calendar:sync:{connection_id}"))
    return datetime.now(UTC) + timedelta(milliseconds=ttl) if ttl > 0 else None


async def pending_consent_expiry(svc: Services, row: Any) -> datetime | None:
    if not (nonce := row["oauth_nonce"]):
        return None
    now = datetime.now(UTC)
    expires = row["oauth_expires_at"]
    if expires is None:
        # An older server created this attempt. Its one-use state has the original deadline.
        ttl = int(await svc.valkey.pttl(f"calendar:oauth:{nonce}"))
        return now + timedelta(milliseconds=ttl) if ttl > 0 else None
    return expires if expires > now else None


async def cache_of(svc: Services, conn: Conn, account_id: UUID, row: Any) -> dict[str, Any]:
    if row["cache_enc"] is None:
        return {"calendars": [], "events": []}
    raw = await svc.crypto.decrypt(
        conn,
        account_id,
        TABLE + ":cache",
        str(row["id"]),
        bytes(row["cache_enc"]),
        int(row["cache_key_version"]),
    )
    return json.loads(raw)


async def token_of(svc: Services, conn: Conn, account_id: UUID, row: Any) -> dict[str, Any]:
    if row["token_enc"] is None:
        raise HTTPException(409, "Complete calendar authorization first")
    raw = await svc.crypto.decrypt(
        conn,
        account_id,
        TABLE + ":tokens",
        str(row["id"]),
        bytes(row["token_enc"]),
        int(row["token_key_version"]),
    )
    return json.loads(raw)


async def mark_failed(
    svc: Services,
    account: Principal,
    row_id: UUID,
    error: CalendarError,
    *,
    nonce: str | None = None,
    expected_updated_at: datetime | None = None,
) -> None:
    async with svc.tx(account) as conn:
        await conn.execute(
            "update app.calendar_connections set status=case when $6::boolean and status='active'"
            " and token_enc is not null and last_sync_at is not null then status else $2 end,"
            " oauth_nonce=case when $4::text is null then oauth_nonce else null end,"
            " oauth_expires_at=case when $4::text is null then oauth_expires_at else null end,"
            " last_error=$3,updated_at=now()"
            " where id=$1 and ($4::text is null or oauth_nonce=$4)"
            " and ($5::timestamptz is null or updated_at=$5)",
            row_id,
            "reauth_required" if error.reauthorize else "error",
            str(error),
            nonce,
            expected_updated_at,
            error.temporary and expected_updated_at is not None,
        )


async def authorized_connection(
    svc: Services, account: Principal, client: CalendarClient, connection_id: UUID
) -> tuple[dict[str, Any], Any, dict[str, Any]]:
    # Serialize refresh-token rotation and commit it before subsequent provider calls,
    # so a failed event fetch cannot roll back a successfully rotated refresh token.
    async with svc.tx(account) as conn:
        row = await connection(
            conn, client.config.provider, account.user_id, connection_id, lock=True
        )
        tokens = await token_of(svc, conn, account.user_id, row)
        if float(tokens["expires_at"]) <= datetime.now(UTC).timestamp() + 60:
            previous = tokens
            tokens = await client.tokens(refresh_token=str(previous["refresh_token"]))
            for grant in (
                "event_details_granted",
                "shared_calendars_granted",
                "event_files_granted",
            ):
                if grant in previous:
                    tokens.setdefault(grant, previous[grant])
            sealed, version = await svc.crypto.encrypt(
                conn, account.user_id, TABLE + ":tokens", str(row["id"]), json.dumps(tokens)
            )
            await conn.execute(
                "update app.calendar_connections set token_enc=$2,token_key_version=$3 where id=$1",
                row["id"],
                sealed,
                version,
            )
        cache = await cache_of(svc, conn, account.user_id, row)
    return tokens, row, cache


async def access_token(
    svc: Services, account: Principal, client: CalendarClient, connection_id: UUID
) -> tuple[str, Any, dict[str, Any], bool | None, bool | None]:
    tokens, row, cache = await authorized_connection(svc, account, client, connection_id)
    return (
        str(tokens["access_token"]),
        row,
        cache,
        tokens.get("event_details_granted"),
        tokens.get("shared_calendars_granted"),
    )


@router.get("/calendars")
async def list_connections(
    svc: SvcDep, account: AccountDep, user: UserDep, all_accounts: bool = False
) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    async with svc.tx(account) as conn:
        rows = await connection_rows(conn, account.user_id, all_accounts=True)
        for provider in ("google", "outlook"):
            base: dict[str, Any] = {
                "provider": provider,
                "available": calendars.configured(provider) is not None,
                "event_details_granted": None,
                "event_files_granted": False,
                "shared_calendars_granted": None,
                "outlook_shared_consent_required": False,
            }
            matches: list[tuple[Any, datetime | None]] = []
            for row in rows:
                if row["provider"] != provider:
                    continue
                expires = await pending_consent_expiry(svc, row)
                if (
                    not expires
                    and row["status"] == "pending"
                    and row["token_enc"] is None
                    and not row["last_error"]
                ):
                    continue
                matches.append((row, expires))
                if not all_accounts:
                    break
            if not matches:
                items.append(
                    {
                        **base,
                        "connected": False,
                        "status": "disconnected",
                        "connection_id": None,
                        "authorization_pending": False,
                        "outlook_read_consent_required": False,
                        "account_label": None,
                        "next_sync_at": None,
                        "calendars": [],
                        "selected_calendars": [],
                    }
                )
            for row, expires in matches:
                cache = await cache_of(svc, conn, account.user_id, row)
                details_granted = None
                shared_granted = None
                tokens = {}
                if row["token_enc"] is not None:
                    tokens = await token_of(svc, conn, account.user_id, row)
                    details_granted = tokens.get("event_details_granted")
                    shared_granted = tokens.get("shared_calendars_granted")
                items.append(
                    {
                        **base,
                        "connection_id": str(row["id"]),
                        "event_details_granted": details_granted,
                        "event_files_granted": file_access_granted(provider, tokens),
                        "shared_calendars_granted": shared_granted,
                        "outlook_shared_consent_required": provider == "outlook"
                        and shared_granted is not True
                        and bool(
                            set(row["selected_calendars"]).intersection(
                                cache.get("shared_consent_calendars", [])
                            )
                        ),
                        "account_label": account_label(row, cache),
                        "connected": row["token_enc"] is not None,
                        "authorization_pending": expires is not None,
                        "authorization_expires_at": expires,
                        "authorization_attempt_id": row["oauth_nonce"] if expires else None,
                        "outlook_read_consent_required": outlook_read_retry(row)
                        and row["last_error"] != calendars.OUTLOOK_READ_DENIED,
                        "next_sync_at": await next_sync(svc, row["id"]),
                        "status": row["status"],
                        "calendars": cache.get("calendars", []),
                        "selected_calendars": list(row["selected_calendars"]),
                        "last_sync_at": row["last_sync_at"],
                        "last_error": row["last_error"],
                    }
                )
    return {"items": items}


async def decrypted_context(
    svc: Services, conn: Conn, account_id: UUID, record: Any
) -> dict[str, Any]:
    return json.loads(
        await svc.crypto.decrypt(
            conn,
            account_id,
            "calendar_meeting_context",
            str(record["id"]),
            bytes(record["context_enc"]),
            int(record["key_version"]),
        )
    )


def target_key(target: dict[str, Any]) -> tuple[str, str] | None:
    field = "application_id" if target["mode"] == "interview" else "employer_id"
    return (field, target[field]) if target[field] is not None else None


async def accessible_targets(conn: Conn, keys: set[tuple[str, str]]) -> set[tuple[str, str]]:
    if not keys:
        return set()
    rows = await conn.fetch(
        "select 'application_id' as kind, id from app.applications where id=any($1::uuid[])"
        " union all select 'employer_id', id from app.employers"
        " where status='active' and id=any($2::uuid[])",
        [UUID(value) for kind, value in keys if kind == "application_id"],
        [UUID(value) for kind, value in keys if kind == "employer_id"],
    )
    return {(row["kind"], str(row["id"])) for row in rows}


async def visible_call_contexts(
    conn: Conn, contexts: list[dict[str, Any] | None]
) -> list[dict[str, Any] | None]:
    keys = {key for target in contexts if target and (key := target_key(target))}
    allowed = await accessible_targets(conn, keys)
    document_ids = {
        UUID(doc) for target in contexts if target for doc in target.get("material_ids", [])
    }
    documents: dict[str, str] = {}
    if document_ids:
        # Match the normal Call picker: ingested company documents with approved, active facts.
        rows = await conn.fetch(
            "select d.id, d.employer_id from app.company_documents d"
            " where d.id=any($1::uuid[]) and d.work_log_id is null and d.status='ingested'"
            " and exists(select 1 from app.memory_nodes n where n.employer_id=d.employer_id"
            " and n.status='active' and n.source->>'type'='company_document'"
            " and n.source->>'ref'=d.id::text)",
            list(document_ids),
        )
        documents = {str(row["id"]): str(row["employer_id"]) for row in rows}
    result: list[dict[str, Any] | None] = []
    for target in contexts:
        if target is None or ((key := target_key(target)) is not None and key not in allowed):
            result.append(None)
        elif target.get("material_ids"):
            result.append(
                {
                    **target,
                    "material_ids": [
                        doc
                        for doc in target["material_ids"]
                        if documents.get(doc) == target["employer_id"]
                    ],
                }
            )
        else:
            result.append(target)
    return result


def setup_version(
    connection_id: UUID,
    profile_id: UUID,
    event: dict[str, Any],
    occurrence_revision: int,
    rules: SeriesRules,
) -> str:
    calendar_id, instance_id = event["calendar_id"], event["instance_id"]
    rule = rules.get((calendar_id, instance_id))
    identity = [
        str(connection_id),
        str(profile_id),
        calendar_id,
        instance_id,
        event.get("series_id"),
        occurrence_revision,
        rule.revision if rule else 0,
    ]
    return hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()


async def snapshot_setups(
    svc: Services,
    conn: Conn,
    account_id: UUID,
    connection_id: UUID,
    profile_id: UUID,
    events: list[dict[str, Any]],
) -> tuple[list[tuple[dict[str, Any] | None, int]], SeriesRules]:
    """Resolve this profile's call setup for the exact cached instances, in input order."""
    records = await conn.fetch(
        "select id,calendar_id,instance_id,context_enc,key_version,setup_revision"
        " from app.calendar_meeting_context where connection_id=$1 and profile_id=$4"
        " and (calendar_id,instance_id) in (select * from unnest($2::text[],$3::text[]))",
        connection_id,
        [e["calendar_id"] for e in events],
        [e["instance_id"] for e in events],
        profile_id,
    )
    occurrences = {
        (record["calendar_id"], record["instance_id"]): (
            await decrypted_context(svc, conn, account_id, record),
            record["setup_revision"],
        )
        for record in records
    }
    rules = await load_series_rules(svc, conn, account_id, connection_id, profile_id, events)
    resolved: list[tuple[dict[str, Any] | None, int]] = []
    for event in events:
        saved, revision = occurrences.get((event["calendar_id"], event["instance_id"]), ({}, 0))
        target, _ = effective_call_context(event, saved, revision, rules)
        resolved.append((target, revision))
    return resolved, rules


def snapshot_time(event: dict[str, Any], boundary: Literal["start", "end"]) -> str:
    if event["all_day"]:
        return (
            event.get(f"{boundary}_date")
            or datetime.fromisoformat(event[boundary]).date().isoformat()
        )
    return event[boundary]


@router.get("/calendars/events")
async def synced_events(svc: SvcDep, account: AccountDep, user: UserDep) -> dict[str, Any]:
    from copilot_api.routes.calendar_appointments import profile_appointments

    items: list[dict[str, Any]] = []
    async with svc.tx(account) as conn:
        for row in await connection_rows(conn, account.user_id, all_accounts=True):
            if row["status"] != "active" or not row["selected_calendars"]:
                continue
            cache = await cache_of(svc, conn, account.user_id, row)
            names = {item["id"]: item["name"] for item in cache["calendars"]}
            label = account_label(row, cache)
            events = [e for e in cache["events"] if e["calendar_id"] in row["selected_calendars"]]
            if not events:
                continue
            setups, rules = await snapshot_setups(
                svc, conn, account.user_id, row["id"], user.user_id, events
            )
            for event, (target, revision) in zip(events, setups, strict=True):
                calendar_id = event["calendar_id"]
                items.append(
                    {
                        "provider": row["provider"],
                        "connection_id": str(row["id"]),
                        "account_label": label,
                        "calendar_id": calendar_id,
                        "calendar_name": names.get(calendar_id, calendar_id),
                        "call_context": target,
                        "supports_series_setup": bool(event.get("series_id")),
                        "setup_version": setup_version(
                            row["id"], user.user_id, event, revision, rules
                        ),
                        "instance_id": event["instance_id"],
                        "title": event["title"],
                        "start": snapshot_time(event, "start"),
                        "end": snapshot_time(event, "end"),
                        "all_day": event["all_day"],
                        "is_recurring": bool(event["series_id"]) if "series_id" in event else None,
                        **(
                            {"has_attachments": event["has_attachments"]}
                            if "has_attachments" in event
                            else {}
                        ),
                    }
                )
        items.extend(await profile_appointments(svc, conn, account.user_id, user.user_id))
    if any(item["call_context"] for item in items):
        async with svc.tx(user) as conn:
            visible = await visible_call_contexts(conn, [item["call_context"] for item in items])
        for item, target in zip(items, visible, strict=True):
            item["call_context"] = target
    items.sort(
        key=lambda item: (
            item["start"],
            item["connection_id"],
            item["calendar_id"],
            item["instance_id"],
        )
    )
    return {"items": items}


@router.get("/calendars/interview-reminders")
async def interview_reminders(
    svc: SvcDep, account: AccountDep, response: Response
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    return await reminder_snapshot(svc, account, all_meetings=False)


@router.get("/calendars/reminders")
async def meeting_reminders(svc: SvcDep, account: AccountDep, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    return await reminder_snapshot(svc, account, all_meetings=True)


async def reminder_snapshot(
    svc: Services, account: Principal, *, all_meetings: bool
) -> dict[str, Any]:
    from copilot_api.routes.calendar_appointments import appointment_reminders

    items: list[dict[str, Any]] = []
    candidates: dict[UUID, list[tuple[dict[str, Any], str, tuple[str, str] | None]]] = {}
    async with svc.tx(account, isolation="repeatable_read") as conn:
        async for row in conn.cursor(
            "select id,provider,selected_calendars,cache_enc,cache_key_version"
            " from app.calendar_connections where user_id=$1 and status='active'"
            " and cardinality(selected_calendars)>0",
            account.user_id,
            prefetch=1,
        ):
            cache = await cache_of(svc, conn, account.user_id, row)
            selected = set(row["selected_calendars"]).intersection(synced_calendar_ids(cache))
            available = {c["id"] for c in cache["calendars"] if not c.get("unavailable")}
            selected.intersection_update(available)
            selected.difference_update(cache.get("shared_consent_calendars", []))
            events = [e for e in cache["events"] if e["calendar_id"] in selected]
            if not events:
                continue
            snapshot = [
                {
                    "provider": row["provider"],
                    "connection_id": str(row["id"]),
                    "calendar_id": e["calendar_id"],
                    "instance_id": e["instance_id"],
                    "start": snapshot_time(e, "start"),
                    **({"end": snapshot_time(e, "end")} if all_meetings else {}),
                    "all_day": e["all_day"],
                    "title": e["title"],
                    "setup_mode": None,
                }
                for e in events
            ]
            items.extend(snapshot)
            # Setup rows remain account-readable after a workspace grant is revoked.
            # Start from active memberships, and only visit workspaces with relevant setups.
            workspaces = await conn.fetch(
                "select w.id from app.account_workspaces() w where"
                " exists(select 1 from app.calendar_meeting_context m where m.connection_id=$1"
                " and m.profile_id=w.id and m.calendar_id=any($2::text[])) or"
                " exists(select 1 from app.calendar_series_setup s where s.connection_id=$1"
                " and s.profile_id=w.id and s.calendar_id=any($2::text[]))",
                row["id"],
                list(selected),
            )
            for workspace in workspaces:
                profile_id = workspace["id"]
                setups, _ = await snapshot_setups(
                    svc, conn, account.user_id, row["id"], profile_id, events
                )
                for item, (target, _) in zip(snapshot, setups, strict=True):
                    if target:
                        mode = "interview" if target["mode"] == "interview" else "work"
                        candidates.setdefault(profile_id, []).append(
                            (item, mode, target_key(target))
                        )

        await appointment_reminders(
            svc, conn, account.user_id, items, candidates, all_meetings=all_meetings
        )

    # Resolve actions against Me first, then accessible workspaces in stable order.
    for profile_id in sorted(candidates, key=lambda key: (key != account.user_id, key)):
        prepared = candidates[profile_id]
        # Validate the referenced application/company under its workspace's normal RLS.
        profile = Principal(profile_id, "", account.expires_at)
        async with svc.tx(profile, isolation="repeatable_read") as conn:
            if not await conn.fetchval("select app.has_workspace_access($1)", profile_id):
                continue
            allowed = await accessible_targets(conn, {key for _, _, key in prepared if key})
        for item, mode, key in prepared:
            if key is not None and key not in allowed:
                continue
            if all_meetings:
                if item["setup_mode"] is None:
                    item["setup_mode"] = mode
                    item["setup_profile_id"] = str(profile_id)
            elif item["setup_mode"] != "interview":
                item["setup_mode"] = mode
                item["title"] = ""  # Only unconfigured occurrences need title matching.
    if all_meetings:
        items = [item for item in items if not item["all_day"]]
        for item in items:
            item.setdefault("setup_profile_id", None)
    items.sort(key=lambda i: (i["start"], i["connection_id"], i["calendar_id"], i["instance_id"]))
    return {"items": items}


class ConnectionOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_id: UUID | None = None
    add_account: bool = False
    event_details: bool = False
    shared_calendars: bool = False
    event_files: bool = False

    @model_validator(mode="before")
    @classmethod
    def accept_event_reference(cls, data: object) -> object:
        # Existing event views also pass their occurrence identifiers to account actions.
        if isinstance(data, dict):
            return {
                key: value
                for key, value in cast(dict[str, Any], data).items()
                if key not in {"calendar_id", "instance_id"}
            }
        return data


@router.post("/calendars/{provider}/connect")
async def connect(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    options: Annotated[ConnectionOptions, Query()],
) -> dict[str, str]:
    config = config_of(provider)
    connection_id = options.connection_id
    event_files = options.event_files
    shared_calendars = options.shared_calendars
    if shared_calendars and provider != "outlook":
        raise HTTPException(422, "Shared calendar consent applies only to Outlook")
    if connection_id is not None and options.add_account:
        raise HTTPException(422, "Choose an existing connection or add a new account")
    if event_files and connection_id is None:
        raise HTTPException(422, "Choose a connected account to grant access")
    state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(64)
    nonce = hashlib.sha256(state.encode()).hexdigest()
    async with svc.tx(account) as conn:
        # Concurrent consent starts must agree on the default and the next account number.
        await conn.execute(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            f"calendar:{account.user_id}:{provider}",
        )
        if connection_id is not None:
            row = await connection(conn, provider, account.user_id, connection_id, lock=True)
        elif not options.add_account:
            row = await conn.fetchrow(
                "select * from app.calendar_connections where user_id=$1 and provider=$2"
                " order by account_number limit 1 for update",
                account.user_id,
                provider,
            )
        else:
            row = None
        if event_files and (row is None or row["token_enc"] is None):
            raise HTTPException(409, "Connect this calendar before granting access")
        request_details = provider == "outlook" and (options.event_details or event_files)
        preserve = (
            (request_details or shared_calendars or event_files)
            and row is not None
            and row["token_enc"] is not None
        )
        previous_default = None
        if preserve:
            previous = await token_of(svc, conn, account.user_id, row)
            shared_calendars |= previous.get("shared_calendars_granted") is True
            request_details |= (
                provider == "outlook" and previous.get("event_details_granted") is True
            )
            event_files |= file_access_granted(provider, previous)
            cache = await cache_of(svc, conn, account.user_id, row)
            previous_default = cached_primary_id(cache["calendars"])
        outlook_read = request_details or shared_calendars or outlook_read_retry(row)
        expires = datetime.now(UTC) + CONSENT_LIFETIME
        if row is None:
            row_id = await conn.fetchval(
                "insert into app.calendar_connections"
                " (id,user_id,provider,oauth_nonce,oauth_expires_at,account_number)"
                " select $1,$2,$3,$4,$5,coalesce(max(account_number),0)+1"
                " from app.calendar_connections where user_id=$2 and provider=$3 returning id",
                uuid7(),
                account.user_id,
                provider,
                nonce,
                expires,
            )
        else:
            row_id = row["id"]
            await conn.execute(
                "update app.calendar_connections set oauth_nonce=$2,oauth_expires_at=$3,"
                "updated_at=now() where id=$1",
                row_id,
                nonce,
                expires,
            )
        # If consent state cannot be saved, roll back the pending connection/nonce.
        await svc.valkey.set(
            calendars.state_key(state),
            json.dumps(
                {
                    "account_id": str(account.user_id),
                    "connection_id": str(row_id),
                    "provider": provider,
                    "verifier": verifier,
                    "outlook_read": outlook_read,
                    "event_details": request_details,
                    "shared_calendars": shared_calendars,
                    "event_files": event_files,
                    "preserve": preserve,
                    "previous_default": previous_default,
                    "nonce": nonce,
                }
            ),
            ex=CONSENT_LIFETIME,
        )
    return {
        "authorization_url": calendars.authorization_url(
            config,
            state,
            verifier,
            choose_account=options.add_account,
            outlook_read=outlook_read,
            shared_calendars=shared_calendars,
            event_files=event_files,
        ),
        "connection_id": str(row_id),
        "authorization_attempt_id": nonce,
        "authorization_expires_at": expires.isoformat(),
    }


class CancelAuthorization(BaseModel):
    authorization_attempt_id: str = Field(pattern=r"^[0-9a-f]{64}$")


@router.post("/calendars/{provider}/authorization/cancel")
async def cancel_authorization(
    provider: Provider,
    connection_id: UUID,
    body: CancelAuthorization,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, bool]:
    async with svc.tx(account) as conn:
        row = await conn.fetchrow(
            "select status,token_enc is not null as connected,last_error"
            " from app.calendar_connections"
            " where id=$1 and provider=$2 and user_id=$3 and oauth_nonce=$4 for update",
            connection_id,
            provider,
            account.user_id,
            body.authorization_attempt_id,
        )
        if row is None:
            return {"cancelled": False}
        if row["status"] == "pending" and not row["connected"] and not row["last_error"]:
            await conn.execute("delete from app.calendar_connections where id=$1", connection_id)
        else:
            await conn.execute(
                "update app.calendar_connections set oauth_nonce=null,oauth_expires_at=null"
                " where id=$1",
                connection_id,
            )
    return {"cancelled": True}


@router.get("/calendars/{provider}/callback", response_class=HTMLResponse)
async def callback(
    provider: Provider,
    svc: SvcDep,
    state: str = Query(min_length=20, max_length=256),
    code: str | None = Query(default=None, max_length=4096),
    error: str | None = Query(default=None, max_length=200),
    accept: Annotated[str | None, Header()] = None,
) -> HTMLResponse:
    try:
        return await complete_callback(provider, svc, state, code, error)
    except HTTPException as failure:
        if prefers_html(accept):
            return calendar_error_page(
                provider, message=str(failure.detail), status=failure.status_code
            )
        raise


async def complete_callback(
    provider: Provider, svc: Services, state: str, code: str | None, error: str | None
) -> HTMLResponse:
    # Public provider callback: only the random one-use server-side state grants access.
    raw = await svc.valkey.getdel(calendars.state_key(state))
    if raw is None:
        raise HTTPException(400, "Calendar authorization expired or was already used")
    pending = json.loads(text(raw))
    if pending["provider"] != provider:
        raise HTTPException(400, "Calendar provider does not match authorization")
    account_id, row_id = UUID(pending["account_id"]), UUID(pending["connection_id"])
    account = Principal(account_id, "", None)
    if "profile_id" in pending:
        # Honor the original restriction on one-use authorizations started before the upgrade.
        try:
            await profiles.resolve(svc.pool, account, pending["profile_id"])
        except profiles.ProfileError as failure:
            raise HTTPException(403, "Calendar profile is no longer accessible") from failure
    async with user_tx(svc.pool, account_id) as conn:
        valid = await conn.fetchval(
            "select id from app.calendar_connections where id=$1 and user_id=$2 and oauth_nonce=$3"
            " and (oauth_expires_at is null or oauth_expires_at > now())",
            row_id,
            account_id,
            pending["nonce"],
        )
    if valid is None:
        raise HTTPException(400, "Calendar authorization was replaced or disconnected")
    # Discard authorizations from the discontinued mailbox-consent flow before token exchange.
    obsolete_grant = pending.get("mail_threads") is True
    if error or not code or obsolete_grant:
        reason = (
            "Start a new calendar authorization"
            if obsolete_grant
            else "Calendar authorization was declined"
        )
        async with user_tx(svc.pool, account_id) as conn:
            await conn.execute(
                "update app.calendar_connections set oauth_nonce=null,oauth_expires_at=null,"
                "last_error=case when $4::boolean then last_error else $2 end"
                " where id=$1 and oauth_nonce=$3",
                row_id,
                reason,
                pending["nonce"],
                bool(pending.get("outlook_read") or pending.get("preserve")),
            )
        raise HTTPException(400, reason)
    try:
        async with provider_http() as http:
            client = CalendarClient(config_of(provider), http)
            tokens = await client.tokens(
                code=code,
                verifier=pending["verifier"],
                outlook_read=pending.get("outlook_read", False),
                shared_calendars=pending.get("shared_calendars", False),
                event_files=pending.get("event_files", False),
            )
            available = await client.calendars(tokens["access_token"])
            if (
                pending.get("shared_calendars")
                and tokens.get("shared_calendars_granted") is not True
            ):
                raise CalendarError(
                    "Microsoft did not grant read access to shared calendars.", status=403
                )
            if pending.get("event_details") and tokens.get("event_details_granted") is not True:
                raise CalendarError(
                    "Microsoft did not grant read access to invitation details.", status=403
                )
            if pending.get("event_files") and not file_access_granted(provider, tokens):
                raise CalendarError("Event attachment access was not granted.", status=403)
            if pending.get("preserve"):
                previous_default = pending.get("previous_default")
                if not previous_default:
                    old, _, _, _, _ = await access_token(svc, account, client, row_id)
                    previous_default = (
                        await client.outlook_default_calendar(old)
                        if provider == "outlook"
                        else cached_primary_id(await client.calendars(old))
                    )
                new_default = cached_primary_id(available)
                if not new_default and provider == "outlook":
                    new_default = await client.outlook_default_calendar(tokens["access_token"])
                if not previous_default or previous_default != new_default:
                    name = "Google" if provider == "google" else "Outlook"
                    raise CalendarError(
                        f"Select the original {name} account to change its permissions.", status=409
                    )
        async with user_tx(svc.pool, account_id) as conn:
            # Check nonce again under lock: disconnect/reconnect during provider exchange
            # cannot resurrect or replace a newer connection.
            row = await conn.fetchrow(
                "select * from app.calendar_connections where id=$1 and oauth_nonce=$2"
                " and (oauth_expires_at is null or oauth_expires_at > now()) for update",
                row_id,
                pending["nonce"],
            )
            if row is None:
                raise HTTPException(409, "Calendar connection changed; reconnect")
            token_enc, token_version = await svc.crypto.encrypt(
                conn, account_id, TABLE + ":tokens", str(row_id), json.dumps(tokens)
            )
            if pending.get("preserve"):
                if pending.get("shared_calendars"):
                    # New permissions may expose more calendars. Keep the last events and every
                    # selected calendar, even if the provider temporarily omits it from the list.
                    cache = await cache_of(svc, conn, account_id, row)
                    listed = {item["id"] for item in available}
                    calendars_list = available + [
                        item
                        for item in cache["calendars"]
                        if item["id"] in row["selected_calendars"] and item["id"] not in listed
                    ]
                    if calendars_list != cache["calendars"]:
                        cache["calendars"] = calendars_list
                        cache_enc, cache_version = await svc.crypto.encrypt(
                            conn, account_id, TABLE + ":cache", str(row_id), json.dumps(cache)
                        )
                        await conn.execute(
                            "update app.calendar_connections set cache_enc=$2,cache_key_version=$3"
                            " where id=$1",
                            row_id,
                            cache_enc,
                            cache_version,
                        )
                await conn.execute(
                    "update app.calendar_connections set status='active',"
                    "oauth_nonce=null,oauth_expires_at=null,"
                    "token_enc=$2,token_key_version=$3,last_error=null,"
                    "updated_at=now() where id=$1",
                    row_id,
                    token_enc,
                    token_version,
                )
                return calendar_connected_page(provider)
            # Regular reauthorization can pick another provider account. Clear its old associations.
            await conn.execute(
                "delete from app.calendar_meeting_context where connection_id=$1", row_id
            )
            await conn.execute(
                "delete from app.calendar_series_setup where connection_id=$1", row_id
            )
            await conn.execute(
                "delete from app.calendar_event_materials where connection_id=$1", row_id
            )
            cache_enc, cache_version = await svc.crypto.encrypt(
                conn,
                account_id,
                TABLE + ":cache",
                str(row_id),
                json.dumps({"calendars": available, "events": []}),
            )
            await conn.execute(
                "update app.calendar_connections set status='active',"
                "oauth_nonce=null,oauth_expires_at=null,token_enc=$2,"
                "token_key_version=$3,cache_enc=$4,cache_key_version=$5,selected_calendars='{}',"
                "last_sync_at=null,last_error=null,updated_at=now() where id=$1",
                row_id,
                token_enc,
                token_version,
                cache_enc,
                cache_version,
            )
    except (CalendarError, HTTPException) as failure:
        if pending.get("preserve"):
            # Clear only this attempt; a failed upgrade cannot alter the working original account.
            async with user_tx(svc.pool, account_id) as conn:
                await conn.execute(
                    "update app.calendar_connections set oauth_nonce=null,oauth_expires_at=null"
                    " where id=$1 and oauth_nonce=$2",
                    row_id,
                    pending["nonce"],
                )
        if isinstance(failure, HTTPException):
            raise
        if failure.calendar_list_denied and not pending.get("preserve"):
            message = (
                calendars.OUTLOOK_READ_DENIED
                if pending.get("outlook_read")
                else calendars.OUTLOOK_READ_RETRY
            )
            failure = CalendarError(message, reauthorize=True, status=failure.status)
        if not pending.get("preserve"):
            await mark_failed(svc, account, row_id, failure, nonce=pending["nonce"])
        raise HTTPException(failure.status, str(failure)) from failure
    return calendar_connected_page(provider)


SHARED_CALENDAR_WARNING = "Allow shared calendar access in Outlook to sync shared events."


def synced_calendar_ids(cache: dict[str, Any]) -> set[str]:
    # For older caches, only an event proves its selected calendar has been read.
    return set(cache.get("synced_calendars", (e["calendar_id"] for e in cache["events"])))


async def refresh_selected(
    svc: Services,
    account: Principal,
    row: Any,
    *,
    fill_only: bool,
    user: Principal,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    provider, row_id = row["provider"], row["id"]
    async with provider_http() as http:
        client = CalendarClient(config_of(provider), http)
        token, current, cache, _, shared_grant = await access_token(svc, account, client, row_id)
        if current["updated_at"] != row["updated_at"]:
            raise HTTPException(409, "Calendar connection changed; refresh again")
        selected = list(row["selected_calendars"])
        available = cache["calendars"] if fill_only else await client.calendars(token)
        by_id = {item["id"]: item for item in available}
        # Keep missing selected folders in the picker until the user unchecks them.
        missing = set(selected).difference(by_id)
        old_folders = {item["id"]: item for item in cache["calendars"]}
        for folder in selected:
            if folder in missing:
                by_id[folder] = {
                    **old_folders.get(folder, {"id": folder, "name": "Calendar"}),
                    "unavailable": True,
                }
        available = list(by_id.values())
        covered = synced_calendar_ids(cache).intersection(selected)
        needs_consent = set(cache.get("shared_consent_calendars", [])).intersection(selected)
        events = [e for e in cache["events"] if e["calendar_id"] in selected]
        now = datetime.now(UTC)
        changed = False
        fetched = False
        refreshed_events: list[dict[str, Any]] = []
        temporary_failure: CalendarError | None = None
        warning = None
        if shared_grant is True:
            needs_consent.clear()
        for calendar_id in selected:
            fill_key = None
            if calendar_id in missing or by_id[calendar_id].get("unavailable"):
                covered.discard(calendar_id)
                needs_consent.discard(calendar_id)
                events = [e for e in events if e["calendar_id"] != calendar_id]
                warning = (
                    "A selected calendar is no longer available. Uncheck it in calendar settings."
                )
                changed = True
                continue
            if fill_only:
                if calendar_id in covered:
                    continue
                # Unchecking and rechecking a folder must not bypass its refresh limit.
                digest = hashlib.sha256(calendar_id.encode()).hexdigest()
                fill_key = f"calendar:fill:{row_id}:{shared_grant is True}:{digest}"
                if not await svc.valkey.set(fill_key, "1", ex=300, nx=True):
                    if await svc.valkey.get(fill_key) in (b"shared_consent", "shared_consent"):
                        needs_consent.add(calendar_id)
                    warning = "Calendar selection saved. Refresh again in a few minutes."
                    continue
            try:
                incoming = await client.events(
                    token, calendar_id, now - timedelta(days=1), now + timedelta(days=14)
                )
            except CalendarError as failure:
                if not failure.event_access_denied:
                    if (
                        failure.reauthorize
                        or failure.status == 429
                        or (not fill_only and not failure.temporary)
                    ):
                        raise
                    warning = str(failure)
                    if not fill_only:
                        temporary_failure = failure
                        continue
                    changed = True
                    break
                # A denied folder cannot invalidate the other calendars on this mailbox.
                default_id = cached_primary_id(available)
                shared = by_id[calendar_id].get(
                    "is_shared", default_id is not None and calendar_id != default_id
                )
                if provider == "outlook" and shared and shared_grant is not True:
                    needs_consent.add(calendar_id)
                    if fill_key:
                        await svc.valkey.set(fill_key, "shared_consent", xx=True, keepttl=True)
                else:
                    needs_consent.discard(calendar_id)
                covered.discard(calendar_id)
                events = [e for e in events if e["calendar_id"] != calendar_id]
                warning = str(failure)
            else:
                retained = [e for e in events if e["calendar_id"] != calendar_id]
                if len(retained) + len(incoming) > calendars.MAX_EVENTS:
                    if not fill_only:
                        raise CalendarError("Selected calendars exceed the synchronization limit")
                    warning = "Selected calendars exceed the synchronization limit"
                    changed = True
                    break
                events = retained + incoming
                refreshed_events.extend(incoming)
                covered.add(calendar_id)
                needs_consent.discard(calendar_id)
                fetched = True
            changed = True
    if temporary_failure and not changed:
        raise temporary_failure
    if needs_consent:
        warning = SHARED_CALENDAR_WARNING
    result: dict[str, Any] = {"selected_calendars": selected, "selection_synced": True}
    if warning:
        result["sync_warning"] = warning
    if needs_consent:
        result["outlook_shared_consent_required"] = True
    if fill_only and not changed:
        return result
    cache.update(
        calendars=available,
        events=events,
        synced_calendars=sorted(covered),
        shared_consent_calendars=sorted(needs_consent),
    )
    async with svc.tx(account) as conn:
        latest = await connection(conn, provider, account.user_id, row_id, lock=True)
        if latest["updated_at"] != row["updated_at"]:
            raise HTTPException(
                409, "Calendar connection changed during synchronization; refresh again"
            )
        sealed, version = await svc.crypto.encrypt(
            conn, account.user_id, TABLE + ":cache", str(row_id), json.dumps(cache)
        )
        synced_at = row["last_sync_at"] if fill_only and row["last_sync_at"] else now
        if (not fetched and warning) or (temporary_failure and row["last_sync_at"]):
            synced_at = row["last_sync_at"]
        await conn.execute(
            "update app.calendar_connections set cache_enc=$2,cache_key_version=$3,"
            "last_sync_at=$4,status='active',last_error=$5,updated_at=now() where id=$1",
            row_id,
            sealed,
            version,
            synced_at,
            warning,
        )
    if refreshed_events:
        from copilot_api.routes.calendar_materials import sync_selected_materials

        background_tasks.add_task(
            sync_selected_materials, svc, account, user, provider, row_id, refreshed_events
        )
    return {**result, "event_count": len(events), "synced_at": now}


@router.patch("/calendars/{provider}/selection")
async def select_calendars(
    provider: Provider,
    body: Selection,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    background_tasks: BackgroundTasks,
    connection_id: UUID | None = None,
) -> dict[str, Any]:
    return await update_selection(
        provider, body.calendar_ids, svc, account, connection_id, user, background_tasks
    )


@router.post("/calendars/{provider}/selection/retry")
async def retry_calendar_selection(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    background_tasks: BackgroundTasks,
    connection_id: UUID | None = None,
) -> dict[str, Any]:
    return await update_selection(
        provider, None, svc, account, connection_id, user, background_tasks
    )


async def update_selection(
    provider: Provider,
    requested: list[str] | None,
    svc: Services,
    account: Principal,
    connection_id: UUID | None,
    user: Principal,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, account.user_id, connection_id, lock=True)
        cache = await cache_of(svc, conn, account.user_id, row)
        previous = list(row["selected_calendars"])
        selected = previous if requested is None else list(dict.fromkeys(requested))
        allowed = {item["id"] for item in cache["calendars"]}
        if any(value not in allowed for value in selected):
            raise HTTPException(422, "Choose calendars from this connection")
        if set(selected) != set(previous):
            retained = set(previous).intersection(selected)
            cache["synced_calendars"] = sorted(synced_calendar_ids(cache).intersection(retained))
            cache["shared_consent_calendars"] = sorted(
                retained.intersection(cache.get("shared_consent_calendars", []))
            )
            cache["events"] = [e for e in cache["events"] if e["calendar_id"] in retained]
            cache["calendars"] = [
                item
                for item in cache["calendars"]
                if not item.get("unavailable") or item["id"] in selected
            ]
            sealed, version = await svc.crypto.encrypt(
                conn, account.user_id, TABLE + ":cache", str(row["id"]), json.dumps(cache)
            )
            row = await conn.fetchrow(
                "update app.calendar_connections set selected_calendars=$2,cache_enc=$3,"
                "cache_key_version=$4,last_sync_at=$5,last_error=case when status='active' then $6"
                " else last_error end,updated_at=now() where id=$1 returning *",
                row["id"],
                selected,
                sealed,
                version,
                row["last_sync_at"] if cache["synced_calendars"] else None,
                SHARED_CALENDAR_WARNING if cache["shared_consent_calendars"] else None,
            )
            assert row is not None  # The transaction holds this row for update.
        else:
            selected = previous
    result = {"selected_calendars": selected, "selection_synced": True}
    if not selected or set(selected).issubset(synced_calendar_ids(cache)):
        return result
    if row["token_enc"] is None or row["status"] != "active":
        return {
            **result,
            "sync_warning": row["last_error"] or "Connect the calendar to sync events.",
        }
    try:
        return await refresh_selected(
            svc, account, row, fill_only=True, user=user, background_tasks=background_tasks
        )
    except CalendarError as failure:
        if failure.reauthorize:
            await mark_failed(
                svc, account, row["id"], failure, expected_updated_at=row["updated_at"]
            )
        else:
            async with svc.tx(account) as conn:
                await conn.execute(
                    "update app.calendar_connections set last_error=$2"
                    " where id=$1 and updated_at=$3",
                    row["id"],
                    str(failure),
                    row["updated_at"],
                )
        return {**result, "sync_warning": str(failure)}
    except HTTPException as failure:
        if failure.status_code == 503:
            return {**result, "sync_warning": failure.detail}
        raise


@router.post("/calendars/{provider}/sync")
async def sync(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    background_tasks: BackgroundTasks,
    connection_id: UUID | None = None,
    manual: bool = False,
) -> dict[str, Any]:
    config_of(provider)
    async with svc.tx(account) as conn:
        original = await connection(conn, provider, account.user_id, connection_id)

    async def refresh() -> dict[str, Any]:
        try:
            return await refresh_selected(
                svc,
                account,
                original,
                fill_only=False,
                user=user,
                background_tasks=background_tasks,
            )
        except CalendarError as failure:
            await mark_failed(
                svc, account, original["id"], failure, expected_updated_at=original["updated_at"]
            )
            headers = {"Retry-After": str(failure.retry_after)} if failure.retry_after else None
            raise HTTPException(failure.status, str(failure), headers=headers) from failure

    result = await run_sync(
        svc.valkey, original["id"], manual, list(original["selected_calendars"]), refresh
    )
    return {**result, "next_sync_at": await next_sync(svc, original["id"])}


@router.delete("/calendars/{provider}")
async def disconnect(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
) -> dict[str, bool]:
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, account.user_id, connection_id, lock=True)
        tokens = None
        if row["token_enc"]:
            try:
                tokens = await token_of(svc, conn, account.user_id, row)
            except Exception:
                # A lost key or unavailable key service must never prevent local deletion.
                # No exception detail is exposed, since provider/KMS errors may carry secrets.
                tokens = None
        # Remove local tokens/cache first even when the remote provider is offline.
        await conn.execute("delete from app.calendar_connections where id=$1", row["id"])
    config = calendars.configured(provider)
    revoked = False
    if config and tokens:
        async with provider_http() as http:
            revoked = await CalendarClient(config, http).revoke(str(tokens["refresh_token"]))
    return {
        "disconnected": True,
        "provider_revoked": revoked,
        "provider_consent_removal_required": not revoked,
    }


class PlannedGuest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: Annotated[str, AfterValidator(normalize_email)]
    name: str = Field(default="", max_length=320)
    screen: bool
    control: bool
    control_on_share: StrictBool = False

    @model_validator(mode="after")
    def control_requires_screen(self) -> Self:
        if self.control and not self.screen:
            raise ValueError("Guest control requires screen sharing")
        if self.control_on_share and not self.control:
            raise ValueError("Invited control requires control permission")
        return self


class CalendarCallOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Serialize only explicitly saved choices. Missing values use the Call defaults at launch.
    answer_style: Literal["bullets", "paragraph"] = "bullets"
    response_length: Literal["default", "concise", "detailed"] = "default"
    spoken_language: str = Field(default="en", min_length=2, max_length=16)
    store_transcript: bool = True
    guests: list[PlannedGuest] = Field(
        default_factory=list[PlannedGuest], max_length=seats.MAX_GUESTS
    )

    @field_validator("guests")
    @classmethod
    def unique_guests(cls, guests: list[PlannedGuest]) -> list[PlannedGuest]:
        if len({guest.email for guest in guests}) != len(guests):
            raise ValueError("Select each assistant only once")
        return guests


class InterviewCallContext(CalendarCallOptions):
    mode: Literal["interview"]
    application_id: UUID | None


class WorkCallContext(CalendarCallOptions):
    mode: Literal["meeting", "standup"]
    employer_id: UUID | None
    agenda: str | None = Field(default=None, max_length=2000)
    material_ids: list[UUID] = Field(
        default_factory=list[UUID], max_length=workplace.MAX_FOCUS_DOCUMENTS
    )

    @model_validator(mode="after")
    def validate_materials(self) -> Self:
        if self.material_ids and self.employer_id is None:
            raise ValueError("Focused documents require a company")
        if len(set(self.material_ids)) != len(self.material_ids):
            raise ValueError("Select each document only once")
        return self


def merge_call_context(
    previous: dict[str, Any] | None, submitted: dict[str, Any] | None
) -> dict[str, Any] | None:
    if not previous or submitted is None:
        return submitted
    remembered = {
        key: value for key, value in previous.items() if key in CalendarCallOptions.model_fields
    }
    if previous["mode"] != "interview" and submitted["mode"] != "interview":
        if "agenda" in previous:
            remembered["agenda"] = previous["agenda"]
        if previous["employer_id"] == submitted["employer_id"] and "material_ids" in previous:
            remembered["material_ids"] = previous["material_ids"]
    return {**remembered, **submitted}


class MeetingContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    calendar_id: str = Field(min_length=1, max_length=2000)
    instance_id: str = Field(min_length=1, max_length=2000)
    expected_setup_version: str | None = Field(
        default=None, min_length=1, max_length=128, exclude=True
    )
    scope: Literal["occurrence", "following", "series"] = "occurrence"
    call_context: (
        Annotated[InterviewCallContext | WorkCallContext, Field(discriminator="mode")] | None
    ) = None
    application_id: UUID | None = None
    session_id: UUID | None = None
    unfinished_actions: list[Annotated[str, Field(min_length=1, max_length=2000)]] = Field(
        default_factory=list, max_length=50
    )


async def selected_event(
    svc: Services,
    conn: Conn,
    account_id: UUID,
    row: Any,
    calendar_id: str,
    instance_id: str,
    *,
    cache: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if row["status"] == "active" and calendar_id in row["selected_calendars"]:
        if cache is None:
            cache = await cache_of(svc, conn, account_id, row)
        for event in cache.get("events", []):
            if event["calendar_id"] == calendar_id and event["instance_id"] == instance_id:
                return event
    raise HTTPException(404, "Meeting is not in the selected calendar cache")


@dataclass(frozen=True)
class FollowingBoundary:
    connection_id: UUID
    updated_at: datetime
    series_id: str
    original_start: str


async def following_boundary(
    svc: Services,
    account: Principal,
    provider: Provider,
    connection_id: UUID | None,
    body: MeetingContext,
) -> FollowingBoundary:
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, account.user_id, connection_id)
        event = await selected_event(
            svc, conn, account.user_id, row, body.calendar_id, body.instance_id
        )
    series_id = event.get("series_id")
    if not series_id:
        raise HTTPException(422, "Choose a recurring event to apply setup to a series")
    original_start = event.get("series_start")
    if not original_start:
        # Older snapshots only know the displayed time, which the organizer may have moved.
        try:
            async with provider_http() as http:
                client = CalendarClient(config_of(provider), http)
                token, current, *_ = await access_token(svc, account, client, row["id"])
                if current["updated_at"] != row["updated_at"]:
                    raise HTTPException(409, "Calendar connection changed; reopen this event")
                live_series, original_start = await client.occurrence_series_position(
                    token, body.calendar_id, body.instance_id
                )
        except CalendarError as failure:
            raise HTTPException(failure.status, str(failure)) from failure
        if live_series != series_id:
            raise HTTPException(409, "This meeting changed series; refresh the calendar")
    return FollowingBoundary(row["id"], row["updated_at"], series_id, original_start)


@router.get("/calendars/{provider}/event-details")
async def original_event_details(
    provider: Provider,
    response: Response,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID,
    calendar_id: Annotated[str, Query(min_length=1, max_length=2000)],
    instance_id: Annotated[str, Query(min_length=1, max_length=2000)],
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        original = await connection(conn, provider, account.user_id, connection_id)
        await selected_event(svc, conn, account.user_id, original, calendar_id, instance_id)
    try:
        async with provider_http() as http:
            client = CalendarClient(config_of(provider), http)
            token, current, _, grant, _ = await access_token(svc, account, client, connection_id)
            if current["updated_at"] != original["updated_at"]:
                raise HTTPException(409, "Calendar connection changed; reopen this event")
            details = await client.event_details(
                token, calendar_id, instance_id, event_details_granted=grant
            )
    except CalendarError as failure:
        raise HTTPException(failure.status, str(failure)) from failure
    # A reconnect, deselection or disconnect during the network read invalidates its result.
    async with svc.tx(account) as conn:
        final = await connection(conn, provider, account.user_id, connection_id)
        if final["updated_at"] != original["updated_at"] or final["status"] != "active":
            raise HTTPException(409, "Calendar connection changed; reopen this event")
    return dict(details)


async def saved_event_context(
    svc: Services,
    conn: Conn,
    account_id: UUID,
    row_id: UUID,
    profile_id: UUID,
    calendar_id: str,
    instance_id: str,
) -> tuple[UUID | None, dict[str, Any], int]:
    record = await conn.fetchrow(
        "select id,context_enc,key_version,setup_revision from app.calendar_meeting_context"
        " where connection_id=$1 and calendar_id=$2 and instance_id=$3 and profile_id=$4",
        row_id,
        calendar_id,
        instance_id,
        profile_id,
    )
    if record is None:
        return None, {}, 0
    return (
        record["id"],
        await decrypted_context(svc, conn, account_id, record),
        record["setup_revision"],
    )


async def context_labels(
    svc: Services, conn: Conn, profile_id: UUID, target: dict[str, Any] | None
) -> tuple[str | None, list[str]]:
    if not target or not (key := target_key(target)):
        return None, []
    if key[0] == "application_id":
        label = await conn.fetchval(
            "select company || ' · ' || role from app.applications where id=$1", UUID(key[1])
        )
        return label, []
    employer = UUID(key[1])
    label = await conn.fetchval(
        "select name from app.employers where status='active' and id=$1", employer
    )
    material_labels: list[str] = []
    if label and target.get("material_ids"):
        rows = await conn.fetch(
            "select id,name_enc,key_version from app.company_documents where employer_id=$1"
            " and id=any($2::uuid[]) order by array_position($2::uuid[], id)",
            employer,
            [UUID(doc) for doc in target["material_ids"]],
        )
        for row in rows:
            material_labels.append(
                await svc.crypto.decrypt(
                    conn,
                    profile_id,
                    "company_documents",
                    str(row["id"]),
                    bytes(row["name_enc"]),
                    row["key_version"],
                )
            )
    return label, material_labels


@router.get("/calendars/{provider}/context")
async def event_context_detail(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    calendar_id: Annotated[str, Query(min_length=1, max_length=2000)],
    instance_id: Annotated[str, Query(min_length=1, max_length=2000)],
    connection_id: UUID | None = None,
) -> dict[str, Any]:
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, account.user_id, connection_id)
        event = await selected_event(svc, conn, account.user_id, row, calendar_id, instance_id)
        sync_enabled = await material_sync_enabled(conn, account.user_id)
        material = None
        if sync_enabled:
            material = await conn.fetchrow(
                "select id,content_enc is not null as imported from app.calendar_event_materials"
                " where account_id=$1 and profile_id=$2 and connection_id=$3"
                " and calendar_id=$4 and instance_id=$5",
                account.user_id,
                user.user_id,
                row["id"],
                calendar_id,
                instance_id,
            )
        _, saved, revision = await saved_event_context(
            svc, conn, account.user_id, row["id"], user.user_id, calendar_id, instance_id
        )
        rules = await load_series_rules(
            svc, conn, account.user_id, row["id"], user.user_id, [event]
        )
        target, scope = effective_call_context(event, saved, revision, rules)
    application = saved.get("application_id")
    linked_session = saved.get("session_id")
    async with svc.tx(user) as conn:
        target, linked_app = await visible_call_contexts(
            conn,
            [
                target,
                {"mode": "interview", "application_id": application} if application else None,
            ],
        )
        target_label, material_labels = await context_labels(svc, conn, user.user_id, target)
        if linked_session and not await conn.fetchval(
            "select id from app.sessions where id=$1 and ended_at is not null and"
            " (private_context_account_id is null or private_context_account_id=$2)",
            UUID(linked_session),
            account.user_id,
        ):
            linked_session = None
    return {
        "calendar_id": calendar_id,
        "instance_id": instance_id,
        "supports_call_materials": True,
        "calendar_material_id": str(material["id"]) if material and material["imported"] else None,
        "auto_import_materials": sync_enabled and material is None,
        "call_context": target,
        "supports_series_setup": bool(event.get("series_id")),
        "setup_version": setup_version(row["id"], user.user_id, event, revision, rules),
        "target_label": target_label,
        "material_labels": material_labels,
        "application_id": application if linked_app else None,
        "session_id": linked_session,
        "unfinished_actions": saved.get("unfinished_actions", []),
        **(
            {
                "is_recurring": True,
                "setup_scope": scope if target else None,
            }
            if event.get("series_id")
            else {}
        ),
    }


def validate_launch_language(svc: Services, submitted: dict[str, Any] | None) -> None:
    if submitted and "spoken_language" in submitted:
        language = submitted["spoken_language"]
        try:
            validate_language(language, svc.settings.verified_call_languages)
            if not recognition_supported(
                language, svc.settings.deepgram_model, svc.settings.stt_providers
            ):
                raise ValueError(
                    "Selected language is unavailable on the configured recognition paths."
                )
        except ValueError as error:
            raise HTTPException(422, str(error)) from error


@router.put("/calendars/{provider}/context")
async def save_context(
    provider: Provider,
    body: MeetingContext,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
) -> dict[str, bool]:
    updating_launch = "call_context" in body.model_fields_set
    if body.scope != "occurrence" and (
        not updating_launch
        or body.model_fields_set & {"application_id", "session_id", "unfinished_actions"}
    ):
        raise HTTPException(422, "Only session setup can be applied to a series")
    submitted = (
        body.call_context.model_dump(mode="json", exclude_unset=True) if body.call_context else None
    )
    validate_launch_language(svc, submitted)
    async with svc.tx(user) as conn:
        if submitted and (await visible_call_contexts(conn, [submitted]))[0] != submitted:
            raise HTTPException(
                404, "Session context or focused document is unavailable for this profile"
            )
        if body.application_id and not await conn.fetchval(
            "select id from app.applications where id=$1", body.application_id
        ):
            raise HTTPException(404, "Application does not belong to this profile")
        if body.session_id and not await conn.fetchval(
            "select id from app.sessions where id=$1 and ended_at is not null and"
            " (private_context_account_id is null or private_context_account_id=$2)",
            body.session_id,
            account.user_id,
        ):
            raise HTTPException(404, "Session does not belong to this profile")
    boundary = (
        await following_boundary(svc, account, provider, connection_id, body)
        if body.scope == "following"
        else None
    )
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, account.user_id, connection_id, lock=True)
        if boundary and (
            boundary.connection_id != row["id"] or boundary.updated_at != row["updated_at"]
        ):
            raise HTTPException(409, "Calendar connection changed; reopen this event")
        cache = await cache_of(svc, conn, account.user_id, row) if boundary else None
        event = await selected_event(
            svc, conn, account.user_id, row, body.calendar_id, body.instance_id, cache=cache
        )
        if boundary and cache is not None and not event.get("series_start"):
            if event["series_id"] != boundary.series_id:
                raise HTTPException(409, "This meeting changed series; refresh the calendar")
            event["series_start"] = boundary.original_start
            sealed_cache, cache_version = await svc.crypto.encrypt(
                conn, account.user_id, TABLE + ":cache", str(row["id"]), json.dumps(cache)
            )
            await conn.execute(
                "update app.calendar_connections set cache_enc=$2,cache_key_version=$3,"
                "updated_at=now() where id=$1",
                row["id"],
                sealed_cache,
                cache_version,
            )
        context_id, saved, revision = await saved_event_context(
            svc, conn, account.user_id, row["id"], user.user_id, body.calendar_id, body.instance_id
        )
        rules = await load_series_rules(
            svc, conn, account.user_id, row["id"], user.user_id, [event]
        )
        if body.expected_setup_version is not None and body.expected_setup_version != setup_version(
            row["id"], user.user_id, event, revision, rules
        ):
            raise HTTPException(
                409,
                "The session setup changed. Reopen this event to review the latest setup "
                "before saving.",
            )
        if body.scope != "occurrence" and not event.get("series_id"):
            raise HTTPException(422, "Choose a recurring event to apply setup to a series")
        previous, _ = effective_call_context(event, saved, revision, rules)
        if body.scope != "occurrence":
            await save_series_rule(
                svc,
                conn,
                account.user_id,
                row["id"],
                user.user_id,
                event,
                body.scope,
                merge_call_context(previous, submitted),
            )
            await select_calendar_target(conn, user.user_id, account.user_id, submitted)
            return {"saved": True}
        if updating_launch:
            # A launch-only edit must preserve notes, call links and recurring action state.
            saved["call_context"] = merge_call_context(previous, submitted)
            saved.update(
                body.model_dump(mode="json", exclude_unset=True, exclude={"call_context", "scope"})
            )
            if submitted and submitted["mode"] == "interview":
                saved["application_id"] = submitted["application_id"]
            revision = await next_setup_revision(conn)
        else:
            # Original clients replace all preparation fields when they submit their form.
            previous_application = (
                previous["application_id"]
                if previous and previous["mode"] == "interview"
                else saved.get("application_id")
            )
            saved.update(body.model_dump(mode="json", exclude={"call_context", "scope"}))
            application = saved["application_id"]
            if (
                "application_id" in body.model_fields_set
                and application != previous_application
                and (previous is None or previous["mode"] == "interview")
            ):
                if application:
                    saved["call_context"] = {
                        **(previous or {}),
                        "mode": "interview",
                        "application_id": application,
                    }
                elif previous and previous.get("application_id"):
                    saved["call_context"] = None
                if call_context(saved) != previous:
                    revision = await next_setup_revision(conn)
        context_id = context_id or uuid7()
        sealed, version = await svc.crypto.encrypt(
            conn,
            account.user_id,
            "calendar_meeting_context",
            str(context_id),
            json.dumps(saved),
        )
        await conn.execute(
            "insert into app.calendar_meeting_context"
            "(id,user_id,connection_id,calendar_id,instance_id,series_id,context_enc,key_version,"
            "setup_revision,profile_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
            " on conflict(connection_id,profile_id,calendar_id,instance_id)"
            " do update set context_enc=excluded.context_enc,key_version=excluded.key_version,"
            "series_id=excluded.series_id,setup_revision=excluded.setup_revision,"
            "updated_at=case when $11 then now() else app.calendar_meeting_context.updated_at end",
            context_id,
            account.user_id,
            row["id"],
            body.calendar_id,
            body.instance_id,
            event.get("series_id"),
            sealed,
            version,
            revision,
            user.user_id,
            not updating_launch or "unfinished_actions" in body.model_fields_set,
        )
        if updating_launch or "application_id" in body.model_fields_set:
            await select_calendar_target(conn, user.user_id, account.user_id, call_context(saved))
    return {"saved": True}


@router.get("/meeting-preparation")
async def preparation(
    svc: SvcDep, account: AccountDep, user: UserDep, all_accounts: bool = False
) -> dict[str, Any]:
    meetings: list[CalendarMeeting] = []
    selected: set[tuple[str, str]] = set()
    states: list[dict[str, Any]] = []
    contexts: list[dict[str, Any]] = []
    current_contexts: dict[tuple[str, str, str], dict[str, Any]] = {}
    latest_actions: dict[tuple[str, str, str], list[str]] = {}
    async with svc.tx(account) as conn:
        rows = await connection_rows(conn, account.user_id, all_accounts)
        for row in rows:
            cache = await cache_of(svc, conn, account.user_id, row)
            events = [
                event
                for event in cache.get("events", [])
                if row["status"] == "active" and event["calendar_id"] in row["selected_calendars"]
            ]
            # Bound historical notes without dropping an older setup for a current occurrence.
            context_rows = await conn.fetch(
                """
                select c.* from app.calendar_meeting_context c
                join (
                    (select id from app.calendar_meeting_context
                     where connection_id=$1 and profile_id=$4
                     order by updated_at desc, id desc limit 1000)
                    union
                    select id from app.calendar_meeting_context
                      where connection_id=$1 and profile_id=$4
                      and (calendar_id,instance_id) in (select * from unnest($2::text[],$3::text[]))
                ) included using (id)
                order by c.updated_at desc, c.id desc
                """,
                row["id"],
                [e["calendar_id"] for e in events],
                [e["instance_id"] for e in events],
                user.user_id,
            )
            event_context: dict[tuple[str, str], tuple[dict[str, Any], int]] = {}
            for context_row in context_rows:
                content = await decrypted_context(svc, conn, account.user_id, context_row)
                event_context[(context_row["calendar_id"], context_row["instance_id"])] = (
                    content,
                    context_row["setup_revision"],
                )
                current_contexts[
                    (str(row["id"]), context_row["calendar_id"], context_row["instance_id"])
                ] = content
                if context_row["series_id"] and "unfinished_actions" in content:
                    # Rows are newest-first. An explicitly saved empty list is authoritative:
                    # completed actions must not be resurrected from older occurrences.
                    latest_actions.setdefault(
                        (str(row["id"]), context_row["calendar_id"], context_row["series_id"]),
                        content.get("unfinished_actions", []),
                    )
                contexts.append(
                    {
                        **content,
                        "connection_id": str(row["id"]),
                        "series_id": context_row["series_id"],
                        "instance_id": context_row["instance_id"],
                    }
                )
            connection_id = str(row["id"])
            selected.update(
                (connection_id, calendar_id) for calendar_id in row["selected_calendars"]
            )
            states.append(
                {
                    "provider": row["provider"],
                    "connection_id": connection_id,
                    "account_label": account_label(row, cache),
                    "status": row["status"],
                    "last_sync_at": row["last_sync_at"],
                    "last_error": row["last_error"],
                }
            )
            if row["status"] != "active":
                continue
            rules = await load_series_rules(
                svc, conn, account.user_id, row["id"], user.user_id, events
            )
            for event in events:
                saved, revision = event_context.get(
                    (event["calendar_id"], event["instance_id"]), ({}, 0)
                )
                setup, _ = effective_call_context(event, saved, revision, rules)
                application_id = (
                    setup["application_id"]
                    if setup and setup["mode"] == "interview"
                    else saved.get("application_id")
                )
                meetings.append(
                    CalendarMeeting(
                        account_id=connection_id,
                        calendar_id=event["calendar_id"],
                        instance_id=event["instance_id"],
                        title=event["title"],
                        start=datetime.fromisoformat(event["start"]),
                        end=datetime.fromisoformat(event["end"]),
                        all_day=event["all_day"],
                        series_id=event.get("series_id"),
                        application_id=application_id,
                    )
                )
    async with svc.tx(user) as conn:
        apps = await conn.fetch(
            "select id,company,role,app.paired_resume(id) as resume_id"
            " from app.applications order by updated_at desc limit 500"
        )
    history: list[PreviousMeeting] = []
    # Existing ended calls only; selecting an association must never create a session.
    async with svc.tx(user) as conn:
        saved_sessions = await conn.fetch(
            "select id,title,started_at from app.sessions where ended_at is not null "
            "and (private_context_account_id is null or private_context_account_id=$1) "
            "order by started_at desc limit 200",
            account.user_id,
        )
    authorized_sessions = {str(row["id"]) for row in saved_sessions}
    async with svc.tx(user) as conn:
        for context in contexts:
            if not context.get("series_id"):
                continue
            notes = ""
            if context.get("session_id"):
                session = await conn.fetchrow(
                    "select notes_enc,notes_key_version from app.sessions where id=$1 and"
                    " (private_context_account_id is null or private_context_account_id=$2)",
                    UUID(context["session_id"]),
                    account.user_id,
                )
                if session is not None and session["notes_enc"] is not None:
                    notes = await svc.crypto.decrypt(
                        conn,
                        user.user_id,
                        "sessions",
                        context["session_id"],
                        bytes(session["notes_enc"]),
                        session["notes_key_version"],
                    )
            # Historical notes remain inspectable, while action state is supplied once below.
            if notes:
                history.append(
                    PreviousMeeting(
                        str(user.user_id),
                        context["connection_id"],
                        context["calendar_id"],
                        context["series_id"],
                        notes,
                        (),
                    )
                )
    for (connection_id, calendar_id, series_id), actions in latest_actions.items():
        if actions:
            history.append(
                PreviousMeeting(
                    str(user.user_id), connection_id, calendar_id, series_id, "", tuple(actions)
                )
            )
    candidates = [
        ApplicationContext(
            str(app["id"]),
            str(user.user_id),
            app["company"],
            app["role"],
            str(app["resume_id"]) if app["resume_id"] else None,
            str(app["id"]),
        )
        for app in apps
    ]
    items = prepare_meetings(
        meetings,
        now=datetime.now(UTC),
        profile_id=str(user.user_id),
        selected_calendars=selected,
        applications=candidates,
        previous=history,
    )
    prepared: list[dict[str, Any]] = []
    for item in items:
        meeting = item.meeting
        selected_context = current_contexts.get(
            (meeting.account_id, meeting.calendar_id, meeting.instance_id), {}
        )
        linked_session = selected_context.get("session_id")
        # A removed/revoked source must not remain an apparently selectable link.
        if linked_session and linked_session not in authorized_sessions:
            async with svc.tx(user) as conn:
                linked = await conn.fetchrow(
                    "select id,title,started_at from app.sessions where id=$1 "
                    "and ended_at is not null "
                    "and (private_context_account_id is null or private_context_account_id=$2)",
                    UUID(linked_session),
                    account.user_id,
                )
            if linked:
                saved_sessions.append(linked)
                authorized_sessions.add(str(linked["id"]))
            linked_session = str(linked["id"]) if linked else None
        actions = (
            latest_actions.get((meeting.account_id, meeting.calendar_id, meeting.series_id), [])
            if meeting.series_id
            else selected_context.get("unfinished_actions", [])
        )
        prepared.append(
            {**asdict(item), "linked_session_id": linked_session, "unfinished_actions": actions}
        )
    return {
        "items": prepared,
        "connections": states,
        "applications": [asdict(candidate) for candidate in candidates],
        "saved_sessions": [
            {
                "id": str(row["id"]),
                "title": row["title"] or "Saved session",
                "started_at": row["started_at"],
            }
            for row in saved_sessions
        ],
    }
