"""Explicit provider imports for one account, workspace and invitation occurrence."""

import asyncio
import json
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
    THREAD_CHARS,
    file_access_granted,
    read_calendar_material_context,
)
from copilot_core.calendar_materials import Attachment, CalendarMaterialsClient
from copilot_core.calendars import CalendarError, Provider
from copilot_core.db import Conn
from copilot_core.ids import uuid7
from copilot_core.valkey_client import text

router = APIRouter()
MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
# Bound downloaded files held in memory across all requests while their text is extracted.
_file_slots = asyncio.Semaphore(2)
MAIL_ACCESS_WARNING = "Allow email access and refresh to include this thread in the call."
FILES_ACCESS_WARNING = "Allow file access and refresh to include these attachments in the call."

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
    connection_id: UUID
    calendar_id: str = Field(min_length=1, max_length=2000)
    instance_id: str = Field(min_length=1, max_length=2000)


EventQuery = Annotated[EventRef, Query()]


class ImportMaterials(BaseModel):
    model_config = ConfigDict(extra="forbid")
    thread_id: str | None = Field(default=None, min_length=1, max_length=2000)
    automatic: bool = False


class SearchMail(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    query: str = Field(min_length=2, max_length=120)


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
    row: Any, snapshot: dict[str, Any], provider: Provider, tokens: dict[str, Any]
) -> dict[str, Any]:
    thread = snapshot.get("thread")
    can_mail = tokens.get("mail_threads_granted") is True
    can_files = file_access_granted(provider, tokens)
    files = snapshot.get("attachments", [])
    return {
        "imported": bool(snapshot),
        "calendar_material_id": str(row["id"]) if snapshot else None,
        "auto_import_materials": row is None,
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
        "thread": {"id": thread["id"], "subject": thread["subject"]} if thread else None,
        "thread_warning": MAIL_ACCESS_WARNING
        if thread and not can_mail
        else snapshot.get("thread_warning"),
        "event_files_granted": can_files,
        "mail_threads_granted": can_mail,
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


def invitation_text(invitation: dict[str, Any]) -> str:
    parts: list[str] = []
    for key, label in (
        ("title", "Meeting"),
        ("start", "Starts"),
        ("end", "Ends"),
        ("organizer", "Organizer"),
        ("attendees", "Attendees"),
        ("location", "Location"),
        ("description", "Invitation"),
    ):
        value = invitation.get(key)
        if key == "attendees" and isinstance(value, list):
            value = ", ".join(
                name for name in cast(list[object], value)[:40] if isinstance(name, str)
            )
        if isinstance(value, str) and value.strip():
            limit = INVITATION_CHARS if key == "description" else 600
            parts.append(f"{label}: {value.strip()[:limit]}")
    return "\n".join(parts)[:INVITATION_CHARS]


async def import_files(
    client: CalendarMaterialsClient, token: str, ref: EventRef, previous: list[dict[str, Any]]
) -> tuple[list[dict[str, str]], str | None]:
    try:
        files = await client.event_attachments(token, ref.calendar_id, ref.instance_id)
    except CalendarError as failure:
        if failure.status == 404:
            raise
        if previous and (failure.temporary or failure.status >= 500 or failure.status == 429):
            raise HTTPException(
                503, "Attachments could not be refreshed. Your last import was kept."
            ) from failure
        return [], "The calendar provider could not list this event's attachments."
    cached = {item["id"]: item for item in previous if item.get("text") and item.get("id")}

    async def extract(file: Attachment) -> dict[str, str]:
        async with _file_slots:
            try:
                raw = await client.attachment_bytes(token, ref.calendar_id, ref.instance_id, file)
                body = await extract_calendar_document(file["name"], file["mime_type"], raw)
            except ValueError as failure:
                return {"name": file["name"], "status": "unavailable", "reason": str(failure)}
            except CalendarError as failure:
                if (failure.temporary or failure.status >= 500 or failure.status == 429) and (
                    prior := cached.get(file["id"])
                ):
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
    return result, None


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


@router.post("/calendars/{provider}/mail-threads/search")
async def search(
    provider: Provider,
    ref: EventQuery,
    body: SearchMail,
    response: Response,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        source = await event_connection(svc, conn, account, provider, ref)
    try:
        async with asyncio.timeout(15), calendar.provider_http() as http:
            client = CalendarMaterialsClient(calendar.config_of(provider), http)
            tokens, current, _ = await calendar.authorized_connection(
                svc, account, client, ref.connection_id
            )
            if current["updated_at"] != source["updated_at"]:
                raise HTTPException(409, "Calendar connection changed; reopen this event")
            if tokens.get("mail_threads_granted") is not True:
                raise HTTPException(403, "Allow read access to this account's email first")
            items = await client.search_threads(tokens["access_token"], body.query)
    except TimeoutError as failure:
        raise HTTPException(504, "Email search timed out. Try again.") from failure
    except CalendarError as failure:
        raise HTTPException(failure.status, str(failure)) from failure
    async with svc.tx(account) as conn:
        final = await event_connection(svc, conn, account, provider, ref)
        if final["updated_at"] != source["updated_at"]:
            raise HTTPException(409, "Calendar connection changed; reopen this event")
    return {"items": items}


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
    return material_status(row, {}, provider, tokens)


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
    selecting = "thread_id" in body.model_fields_set
    if body.automatic and selecting:
        raise HTTPException(422, "An automatic import cannot select an email thread")
    async with svc.tx(account) as conn:
        source = await event_connection(svc, conn, account, provider, ref)
        prior = await material_row(conn, ref, account.user_id, user.user_id)
        old = await snapshot_of(svc, conn, account.user_id, prior)
        if body.automatic and prior is not None:
            tokens = await calendar.token_of(svc, conn, account.user_id, source)
            return material_status(prior, old, provider, tokens)
        if selecting and not body.thread_id and old:
            # Unlink only the chosen email, including when the provider is offline.
            source = await event_connection(svc, conn, account, provider, ref, lock=True)
            prior = await material_row(conn, ref, account.user_id, user.user_id)
            old = await snapshot_of(svc, conn, account.user_id, prior)
            if not old:
                raise HTTPException(409, "Call materials changed; reopen this event")
            tokens = await calendar.token_of(svc, conn, account.user_id, source)
            data = {**old, "thread": None, "thread_warning": None}
            row = await store_snapshot(svc, conn, account.user_id, user.user_id, ref, prior, data)
            return material_status(row, data, provider, tokens)
    thread: dict[str, Any] | None = old.get("thread")
    try:
        async with asyncio.timeout(45), calendar.provider_http() as http:
            client = CalendarMaterialsClient(calendar.config_of(provider), http)
            tokens, current, _ = await calendar.authorized_connection(
                svc, account, client, ref.connection_id
            )
            if current["updated_at"] != source["updated_at"]:
                raise HTTPException(409, "Calendar connection changed; reopen this event")
            token = tokens["access_token"]
            if selecting and body.thread_id and tokens.get("mail_threads_granted") is not True:
                raise HTTPException(403, "Allow read access to this account's email first")
            details = await client.event_details(
                token,
                ref.calendar_id,
                ref.instance_id,
                event_details_granted=tokens.get("event_details_granted"),
            )
            files, warning = (
                await import_files(client, token, ref, old.get("attachments", []))
                if file_access_granted(provider, tokens)
                else ([], FILES_ACCESS_WARNING if old.get("attachments") else None)
            )
            selected_thread = body.thread_id if selecting else thread["id"] if thread else None
            thread_warning = None
            if selected_thread and tokens.get("mail_threads_granted") is True:
                try:
                    latest_thread = await client.mail_thread(token, selected_thread)
                    thread = {**latest_thread, "text": latest_thread["text"][:THREAD_CHARS]}
                except CalendarError as failure:
                    if selecting or not thread or failure.status not in {403, 404}:
                        raise
                    thread = {"id": selected_thread, "subject": thread["subject"]}
                    thread_warning = (
                        "This thread is no longer readable. Choose a thread or remove it."
                    )
            elif selected_thread and thread:
                thread = {"id": selected_thread, "subject": thread["subject"]}
                thread_warning = MAIL_ACCESS_WARNING
            data = {
                "invitation": invitation_text(details),
                "basic_invitation": invitation_text({**details, "description": None}),
                "attachments": files,
                "attachment_warning": warning,
                "thread": thread,
                "thread_warning": thread_warning,
            }
    except TimeoutError as failure:
        raise HTTPException(
            504, "Import timed out. Your previous selections are unchanged."
        ) from failure
    except CalendarError as failure:
        raise HTTPException(failure.status, str(failure)) from failure
    async with svc.tx(account) as conn:
        final = await event_connection(svc, conn, account, provider, ref, lock=True)
        if final["updated_at"] != source["updated_at"]:
            raise HTTPException(409, "Calendar connection changed; reopen this event")
        latest = await material_row(conn, ref, account.user_id, user.user_id)
        if (latest["revision"] if latest else 0) != (prior["revision"] if prior else 0):
            if body.automatic:
                data = await snapshot_of(svc, conn, account.user_id, latest)
                return material_status(latest, data, provider, tokens)
            raise HTTPException(409, "Call materials changed; reopen the event and try again")
        row = await store_snapshot(svc, conn, account.user_id, user.user_id, ref, latest, data)
    return material_status(row, data, provider, tokens)
