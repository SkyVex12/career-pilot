"""Synchronize invitation materials for one account, workspace and occurrence."""

import asyncio
import json
import logging
from datetime import UTC, datetime
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.routes import calendar
from copilot_core import keys
from copilot_core.auth import Principal
from copilot_core.calendar_document_text import (
    extract_calendar_document,
    supports_calendar_document,
)
from copilot_core.calendar_material_context import (
    FILE_CHARS,
    INVITATION_CHARS,
    MAX_IMPORTED_FILES,
    TABLE,
    file_access_granted,
    material_sync_enabled,
    read_calendar_material_context,
)
from copilot_core.calendar_materials import Attachment, CalendarMaterialsClient
from copilot_core.calendars import CalendarError, Provider
from copilot_core.db import Conn
from copilot_core.ids import uuid7
from copilot_core.valkey_client import text

router = APIRouter()
log = logging.getLogger(__name__)
MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
MAX_PREFETCH_OCCURRENCES = 8
MATERIAL_RETRY_SECONDS = 300
# Bound downloaded files held in memory across all requests while their text is extracted.
_file_slots = asyncio.Semaphore(2)
FILES_ACCESS_WARNING = "Allow file access to include these attachments in the session."

# A disconnected or replaced session must never be recreated by a slow context read.
CLAIM_MATERIAL_SESSION = """
local id = KEYS[1]
if redis.call('HGET', id, 'account_id') ~= ARGV[1]
    or redis.call('HGET', id, 'user_id') ~= ARGV[2]
    or redis.call('HGET', id, 'calendar_material_id') ~= ARGV[3] then return 0 end
local status = redis.call('HGET', id, 'status')
local owner = redis.call('HGET', id, 'private_context_account_id')
if not status or status == 'ended' or (owner and owner ~= '' and owner ~= ARGV[1]) then return 0 end
redis.call('HSET', id, 'private_context_account_id', ARGV[1], 'sharing', '0')
return 1
"""


class EventRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_id: UUID
    calendar_id: str = Field(min_length=1, max_length=2000)
    instance_id: str = Field(min_length=1, max_length=2000)


EventQuery = Annotated[EventRef, Query()]


class ImportMaterials(BaseModel):
    model_config = ConfigDict(extra="forbid")
    automatic: bool = False


class CalendarPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sync_invitation_materials: bool = Field(strict=True)


_EXCLUSIONS = (
    "from app.calendar_event_materials where account_id=$1 and content_enc is null"
    " and app.has_workspace_access(profile_id)"
)


async def preferences(conn: Conn, account_id: UUID) -> dict[str, bool | int]:
    return {
        "sync_invitation_materials": await material_sync_enabled(conn, account_id),
        "excluded_event_count": await conn.fetchval(
            "select count(distinct (connection_id,calendar_id,instance_id)) " + _EXCLUSIONS,
            account_id,
        ),
    }


@router.get("/calendars/preferences")
async def get_preferences(
    svc: SvcDep, account: AccountDep, response: Response
) -> dict[str, bool | int]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        return await preferences(conn, account.user_id)


@router.put("/calendars/preferences")
async def set_preferences(
    body: CalendarPreferences, svc: SvcDep, account: AccountDep, response: Response
) -> dict[str, bool | int]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        await conn.execute(
            "update app.accounts set settings=jsonb_set(settings, '{sync_invitation_materials}',"
            " to_jsonb($2::boolean)) where id=$1",
            account.user_id,
            body.sync_invitation_materials,
        )
        return await preferences(conn, account.user_id)


@router.delete("/calendars/preferences/exclusions")
async def clear_exclusions(
    svc: SvcDep, account: AccountDep, response: Response
) -> dict[str, bool | int]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        await conn.execute("delete " + _EXCLUSIONS, account.user_id)
        return await preferences(conn, account.user_id)


async def material_row(conn: Conn, ref: EventRef, account_id: UUID, profile_id: UUID) -> Any:
    return await conn.fetchrow(
        "select id,content_enc,key_version,revision from app.calendar_event_materials"
        " where connection_id=$1 and calendar_id=$2 and instance_id=$3"
        " and account_id=$4 and profile_id=$5",
        ref.connection_id,
        ref.calendar_id,
        ref.instance_id,
        account_id,
        profile_id,
    )


async def snapshot_of(svc: Services, conn: Conn, account_id: UUID, row: Any) -> dict[str, Any]:
    if row is None or row["content_enc"] is None:
        return {}
    return json.loads(
        await svc.crypto.decrypt(
            conn, account_id, TABLE, str(row["id"]), bytes(row["content_enc"]), row["key_version"]
        )
    )


def material_status(
    row: Any,
    snapshot: dict[str, Any],
    provider: Provider,
    tokens: dict[str, Any],
    *,
    sync_enabled: bool = True,
) -> dict[str, Any]:
    if not sync_enabled:
        snapshot = {}
    can_files = file_access_granted(provider, tokens)
    files = snapshot.get("attachments", [])
    return {
        "imported": bool(snapshot),
        "calendar_material_id": str(row["id"]) if snapshot else None,
        "auto_import_materials": sync_enabled and row is None,
        "sync_invitation_materials": sync_enabled,
        "invitation_included": bool(snapshot.get("invitation")),
        "attachments": [
            {k: v for k, v in a.items() if k in {"name", "status", "reason"}}
            if can_files
            else {"name": a["name"], "status": "unavailable"}
            for a in files
        ],
        "attachment_warning": FILES_ACCESS_WARNING
        if files and not can_files
        else snapshot.get("attachment_warning"),
        "event_files_granted": can_files,
    }


async def event_connection(
    svc: Services,
    conn: Conn,
    account: Principal,
    provider: Provider,
    ref: EventRef,
    *,
    lock: bool = False,
) -> Any:
    row = await calendar.connection(conn, provider, account.user_id, ref.connection_id, lock=lock)
    await calendar.selected_event(svc, conn, account.user_id, row, ref.calendar_id, ref.instance_id)
    return row


def source_stamp(
    event: dict[str, Any], source: Any, tokens: dict[str, Any], provider: Provider
) -> dict[str, Any]:
    # A Drive document can change without its Google invitation changing.
    synced = source["last_sync_at"]
    version = event.get("source_version")
    can_files = file_access_granted(provider, tokens)
    check_files = provider == "google" and can_files and event.get("has_attachments") is not False
    return {
        "version": version,
        "sync": synced.isoformat() if synced and (not version or check_files) else None,
        "details": tokens.get("event_details_granted"),
        "files": can_files,
        "reader": 3,
    }


def material_current(snapshot: dict[str, Any], stamp: dict[str, Any]) -> bool:
    source = snapshot.get("source")
    retry_at = snapshot.get("retry_at")
    if retry_at is None:
        return source == stamp
    # Another refresh of an unchanged invitation must respect a provider backoff. A
    # changed invitation or newly granted access can still be imported immediately.
    return (
        retry_at > datetime.now(UTC).timestamp()
        and isinstance(source, dict)
        and {**source, "sync": stamp["sync"]} == stamp
    )


def retry_delay(failure: CalendarError) -> int:
    if failure.temporary or failure.status >= 500 or failure.status == 429:
        return max(MATERIAL_RETRY_SECONDS, failure.retry_after or 0)
    return 0


def invitation_text(invitation: dict[str, Any]) -> str:
    parts: list[str] = []
    for key, label in (
        ("title", "Meeting"),
        ("start", "Starts"),
        ("end", "Ends"),
        ("all_day", "All day"),
        ("is_recurring", "Recurring"),
        ("organizer", "Organizer"),
        ("attendees", "Attendees"),
        ("location", "Location"),
        ("description", "Invitation"),
    ):
        value = invitation.get(key)
        if key in {"all_day", "is_recurring"} and isinstance(value, bool):
            value = "Yes" if value else "No"
        if key == "attendees" and isinstance(value, list):
            value = ", ".join(
                name for name in cast(list[object], value)[:40] if isinstance(name, str)
            )
        if isinstance(value, str) and value.strip():
            limit = INVITATION_CHARS if key == "description" else 600
            parts.append(f"{label}: {value.strip()[:limit]}")
    invitation_body = "\n".join(parts)[:INVITATION_CHARS]
    url = invitation.get("meeting_url")
    if isinstance(url, str) and url:
        with_link = f"{invitation_body}\nMeeting link: {url}".lstrip("\n")
        if len(with_link) <= INVITATION_CHARS:
            return with_link
    return invitation_body


async def import_files(
    client: CalendarMaterialsClient, token: str, ref: EventRef, previous: list[dict[str, Any]]
) -> tuple[list[dict[str, str]], str | None, int]:
    try:
        files = await client.event_attachments(token, ref.calendar_id, ref.instance_id)
    except CalendarError as failure:
        if failure.status == 404:
            raise
        delay = retry_delay(failure)
        if previous and delay:
            raise HTTPException(
                503, "Attachments could not be refreshed. Your last import was kept."
            ) from failure
        return [], "The calendar provider could not list this event's attachments.", delay
    cached = {item["id"]: item for item in previous if item.get("text") and item.get("id")}
    delay = 0

    async def extract(file: Attachment) -> dict[str, str]:
        nonlocal delay
        async with _file_slots:
            try:
                raw = await client.attachment_bytes(token, ref.calendar_id, ref.instance_id, file)
                body = await extract_calendar_document(file["name"], file["mime_type"], raw)
            except ValueError as failure:
                return {"name": file["name"], "status": "unavailable", "reason": str(failure)}
            except CalendarError as failure:
                file_delay = retry_delay(failure)
                delay = max(delay, file_delay)
                if file_delay and (prior := cached.get(file["id"])):
                    return {
                        "id": file["id"],
                        "name": file["name"],
                        "status": "imported",
                        "text": prior["text"],
                        "reason": "Refresh failed. Using the last imported text.",
                    }
                return {
                    "name": file["name"],
                    "status": "unavailable",
                    "reason": "The file could not be read.",
                }
            return {
                "id": file["id"],
                "name": file["name"],
                "status": "imported",
                "text": body[:FILE_CHARS],
            }

    result: list[dict[str, str]] = []
    pending: list[tuple[int, Attachment]] = []
    for file in files:
        item = {"name": file["name"], "status": "unsupported"}
        if supports_calendar_document(file["name"], file["mime_type"]):
            if file["size"] is not None and file["size"] > MAX_ATTACHMENT_BYTES:
                item.update(status="unavailable", reason="The file exceeds 8 MiB.")
            elif len(pending) >= MAX_IMPORTED_FILES:
                item.update(status="unavailable", reason="Only four attachments can be imported.")
            else:
                pending.append((len(result), file))
        result.append(item)
    extracted = await asyncio.gather(*(extract(file) for _, file in pending))
    for (index, _), item in zip(pending, extracted, strict=True):
        result[index] = item
    return result, None, delay


@router.get("/calendars/{provider}/materials")
async def status(
    provider: Provider,
    ref: EventQuery,
    response: Response,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        source = await event_connection(svc, conn, account, provider, ref)
        tokens = await calendar.token_of(svc, conn, account.user_id, source)
        if not await material_sync_enabled(conn, account.user_id):
            return material_status(None, {}, provider, tokens, sync_enabled=False)
        row = await material_row(conn, ref, account.user_id, user.user_id)
        data = await snapshot_of(svc, conn, account.user_id, row)
    return material_status(row, data, provider, tokens)


@router.get("/calendars/materials/{material_id}/call-context")
async def call_context(
    material_id: UUID,
    session_id: UUID,
    response: Response,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, str]:
    """Release text only to the private live session that requested this exact import."""
    response.headers["Cache-Control"] = "private, no-store"
    state_key = keys.sess_state(session_id)
    state = {text(k): text(v) for k, v in (await svc.valkey.hgetall(state_key)).items()}
    if (
        state.get("account_id") != str(account.user_id)
        or state.get("user_id") != str(user.user_id)
        or state.get("calendar_material_id") != str(material_id)
        or state.get("status") in (None, "ended")
        or state.get("private_context_account_id") not in (None, "", str(account.user_id))
    ):
        raise HTTPException(404, "No such active calendar session")
    async with svc.tx(user) as conn:
        await conn.execute(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))", "private:" + str(session_id)
        )
        parent = await conn.fetchrow(
            "select user_id,created_by_account_id,payer_account_id,private_context_account_id,"
            "admission_state,ended_at from app.sessions where id=$1 for update",
            session_id,
        )
        if (
            parent is None
            or parent["user_id"] != user.user_id
            or parent["created_by_account_id"] != account.user_id
            or parent["payer_account_id"] != account.user_id
            or parent["ended_at"] is not None
            or parent["admission_state"] != "active"
            or parent["private_context_account_id"] not in (None, account.user_id)
        ):
            raise HTTPException(404, "No such active calendar session")
        if await conn.fetchval(
            "select 1 from app.session_seats where session_id=$1"
            " and status='admitted' and expires_at>now() limit 1",
            session_id,
        ):
            raise HTTPException(409, "Private calendar materials are unavailable with guests")
        content = await read_calendar_material_context(
            conn, svc.crypto, account.user_id, user.user_id, material_id
        )
        if not content:
            raise HTTPException(404, "Calendar materials are unavailable for this event")
        await conn.execute(
            "update app.sessions set private_context_account_id=$2 where id=$1",
            session_id,
            account.user_id,
        )
        await conn.execute(
            "update app.session_seats set status='removed',ended_at=now(),rev=rev+1"
            " where session_id=$1 and status in ('invited','accepted')",
            session_id,
        )
    if not await svc.valkey.eval(
        CLAIM_MATERIAL_SESSION,
        1,
        state_key,
        str(account.user_id),
        str(user.user_id),
        str(material_id),
    ):
        raise HTTPException(409, "Calendar session changed; retry")
    return {"text": content}


async def store_snapshot(
    svc: Services,
    conn: Conn,
    account_id: UUID,
    profile_id: UUID,
    ref: EventRef,
    previous: Any,
    snapshot: dict[str, Any] | None,
) -> Any:
    record_id = previous["id"] if previous else uuid7()
    sealed, version = (
        await svc.crypto.encrypt(conn, account_id, TABLE, str(record_id), json.dumps(snapshot))
        if snapshot
        else (None, None)
    )
    return await conn.fetchrow(
        "insert into app.calendar_event_materials(id,account_id,profile_id,connection_id,"
        "calendar_id,instance_id,content_enc,key_version) values($1,$2,$3,$4,$5,$6,$7,$8)"
        " on conflict(connection_id,profile_id,calendar_id,instance_id) do update set"
        " content_enc=excluded.content_enc,key_version=excluded.key_version,"
        " revision=app.calendar_event_materials.revision+1 returning id,revision",
        record_id,
        account_id,
        profile_id,
        ref.connection_id,
        ref.calendar_id,
        ref.instance_id,
        sealed,
        version,
    )


@router.delete("/calendars/{provider}/materials")
async def clear(
    provider: Provider,
    ref: EventQuery,
    response: Response,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        source = await event_connection(svc, conn, account, provider, ref, lock=True)
        tokens = await calendar.token_of(svc, conn, account.user_id, source)
        previous = await material_row(conn, ref, account.user_id, user.user_id)
        row = await store_snapshot(svc, conn, account.user_id, user.user_id, ref, previous, None)
        return material_status(
            row,
            {},
            provider,
            tokens,
            sync_enabled=await material_sync_enabled(conn, account.user_id),
        )


@router.post("/calendars/{provider}/materials")
async def import_materials(
    provider: Provider,
    ref: EventQuery,
    body: ImportMaterials,
    response: Response,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    return await sync_occurrence(svc, account, user, provider, ref, automatic=body.automatic)


async def sync_occurrence(
    svc: Services,
    account: Principal,
    user: Principal,
    provider: Provider,
    ref: EventRef,
    *,
    automatic: bool,
) -> dict[str, Any]:
    async with svc.tx(account) as conn:
        source = await calendar.connection(conn, provider, account.user_id, ref.connection_id)
        event = await calendar.selected_event(
            svc, conn, account.user_id, source, ref.calendar_id, ref.instance_id
        )
        if not await material_sync_enabled(conn, account.user_id):
            return material_status(None, {}, provider, {}, sync_enabled=False)
        prior = await material_row(conn, ref, account.user_id, user.user_id)
        old = await snapshot_of(svc, conn, account.user_id, prior)
        tokens = await calendar.token_of(svc, conn, account.user_id, source)
        if (
            automatic
            and prior is not None
            and (not old or material_current(old, source_stamp(event, source, tokens, provider)))
        ):
            return material_status(prior, old, provider, tokens)
    try:
        async with asyncio.timeout(45), calendar.provider_http() as http:
            client = CalendarMaterialsClient(calendar.config_of(provider), http)
            tokens, current, _ = await calendar.authorized_connection(
                svc, account, client, ref.connection_id
            )
            if current["updated_at"] != source["updated_at"]:
                raise HTTPException(409, "Calendar connection changed; reopen this event")
            token = tokens["access_token"]
            details = await client.event_details(
                token,
                ref.calendar_id,
                ref.instance_id,
                event_details_granted=tokens.get("event_details_granted"),
            )
            files, warning, delay = (
                await import_files(client, token, ref, old.get("attachments", []))
                if file_access_granted(provider, tokens)
                else ([], FILES_ACCESS_WARNING if old.get("attachments") else None, 0)
            )
            checked = datetime.now(UTC)
            data = {
                "source": source_stamp(event, source, tokens, provider),
                "checked": checked.isoformat(),
                "retry_at": checked.timestamp() + delay if delay else None,
                "invitation": invitation_text(details),
                "basic_invitation": invitation_text({**details, "description": None}),
                "attachments": files,
                "attachment_warning": warning,
            }
    except TimeoutError as failure:
        raise HTTPException(
            504, "The provider timed out while syncing the meeting materials."
        ) from failure
    except CalendarError as failure:
        raise HTTPException(failure.status, str(failure)) from failure
    async with svc.tx(account) as conn:
        # Serialize this commit against Settings, without holding a lock on the provider request.
        if not await material_sync_enabled(conn, account.user_id, lock=True):
            return material_status(None, {}, provider, {}, sync_enabled=False)
        final = await event_connection(svc, conn, account, provider, ref, lock=True)
        if final["updated_at"] != source["updated_at"]:
            raise HTTPException(409, "Calendar connection changed; reopen this event")
        # Token refresh may narrow optional grants without changing the connection version.
        latest_tokens = await calendar.token_of(svc, conn, account.user_id, final)
        if source_stamp(event, final, latest_tokens, provider) != data["source"]:
            raise HTTPException(409, "Calendar permissions changed; reopen this event")
        latest = await material_row(conn, ref, account.user_id, user.user_id)
        if (latest["revision"] if latest else 0) != (prior["revision"] if prior else 0):
            if automatic:
                data = await snapshot_of(svc, conn, account.user_id, latest)
                return material_status(latest, data, provider, tokens)
            raise HTTPException(409, "Session materials changed. Reopen the event and try again")
        row = await store_snapshot(svc, conn, account.user_id, user.user_id, ref, latest, data)
    return material_status(row, data, provider, tokens)


async def sync_selected_materials(
    svc: Services,
    account: Principal,
    user: Principal,
    provider: Provider,
    connection_id: UUID,
    events: list[dict[str, Any]],
) -> None:
    """Warm invitation file imports without blocking the calendar response."""
    if not events:
        return
    try:
        remaining = {(event["calendar_id"], event["instance_id"]): event for event in events}
        candidates: list[tuple[str, tuple[str, str]]] = []
        async with svc.tx(account) as conn:
            if not await material_sync_enabled(conn, account.user_id):
                return
            source = await calendar.connection(conn, provider, account.user_id, connection_id)
            tokens = await calendar.token_of(svc, conn, account.user_id, source)
            # A full calendar may have thousands of encrypted snapshots. Stream a small
            # window of them so the worker never holds all of their contents in memory.
            async for row in conn.cursor(
                "select id,calendar_id,instance_id,content_enc,key_version"
                " from app.calendar_event_materials where connection_id=$1"
                " and account_id=$2 and profile_id=$3 and (calendar_id,instance_id) in"
                " (select * from unnest($4::text[],$5::text[]))",
                connection_id,
                account.user_id,
                user.user_id,
                [e["calendar_id"] for e in events],
                [e["instance_id"] for e in events],
                prefetch=16,
            ):
                key = (row["calendar_id"], row["instance_id"])
                event = remaining.pop(key)
                if row["content_enc"] is None:
                    continue  # This profile explicitly disabled this occurrence.
                data = await snapshot_of(svc, conn, account.user_id, row)
                if not material_current(data, source_stamp(event, source, tokens, provider)):
                    candidates.append((data.get("checked", ""), key))
        candidates.extend(
            ("", key) for key, event in remaining.items() if event.get("has_attachments")
        )
        # New files go first, then the least recently synchronized occurrences.
        async with asyncio.timeout(90):
            for _, (cal, occurrence) in sorted(candidates, key=lambda c: c[0])[
                :MAX_PREFETCH_OCCURRENCES
            ]:
                ref = EventRef(connection_id=connection_id, calendar_id=cal, instance_id=occurrence)
                try:
                    await sync_occurrence(svc, account, user, provider, ref, automatic=True)
                except HTTPException as failure:
                    # An inaccessible individual invitation should not starve the rest.
                    if failure.status_code in {401, 429} or failure.status_code >= 500:
                        break
    except (HTTPException, TimeoutError):
        return
    except Exception:
        # Provider errors may contain private URLs or identifiers.
        log.warning("Calendar attachment prefetch could not complete")
