"""Account-owned, profile-scoped calendar consent and read-only meeting preparation."""

import hashlib
import json
import secrets
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal
from uuid import UUID

import httpx2
from fastapi import APIRouter, Header, HTTPException, Query
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.calendar_page import calendar_connected_page, calendar_error_page
from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_core import calendars, profiles
from copilot_core.auth import Principal
from copilot_core.calendars import CalendarClient, CalendarError, Provider, ProviderConfig
from copilot_core.db import Conn, user_tx
from copilot_core.ids import uuid7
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
    profile_id: UUID,
    connection_id: UUID | None = None,
    *,
    lock: bool = False,
) -> Any:
    row = await conn.fetchrow(
        "select * from app.calendar_connections where provider=$1 and profile_id=$2"
        " and ($3::uuid is null or id=$3) order by account_number limit 1"
        + (" for update" if lock else ""),
        provider,
        profile_id,
        connection_id,
    )
    if row is None:
        raise HTTPException(404, "Calendar is not connected for this profile")
    return row


async def connection_rows(conn: Conn, profile_id: UUID, all_accounts: bool) -> list[Any]:
    columns = "*" if all_accounts else "distinct on (provider) *"
    return await conn.fetch(
        f"select {columns} from app.calendar_connections where profile_id=$1"
        " order by provider, account_number",
        profile_id,
    )


def account_label(row: Any, cache: dict[str, Any]) -> str:
    for item in cache["calendars"]:
        if item.get("account_label"):
            return item["account_label"]
    provider = "Google" if row["provider"] == "google" else "Outlook"
    return f"{provider} account {row['account_number']}"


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


async def access_token(
    svc: Services, account: Principal, user: Principal, client: CalendarClient, connection_id: UUID
) -> tuple[str, Any, dict[str, Any]]:
    # Serialize refresh-token rotation and commit it before subsequent provider calls,
    # so a failed event fetch cannot roll back a successfully rotated refresh token.
    async with svc.tx(account) as conn:
        row = await connection(conn, client.config.provider, user.user_id, connection_id, lock=True)
        tokens = await token_of(svc, conn, account.user_id, row)
        if float(tokens["expires_at"]) <= datetime.now(UTC).timestamp() + 60:
            tokens = await client.tokens(refresh_token=str(tokens["refresh_token"]))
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
    return str(tokens["access_token"]), row, cache


@router.get("/calendars")
async def list_connections(
    svc: SvcDep, account: AccountDep, user: UserDep, all_accounts: bool = False
) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    async with svc.tx(account) as conn:
        rows = await connection_rows(conn, user.user_id, all_accounts)
        for provider in ("google", "outlook"):
            base: dict[str, Any] = {
                "provider": provider,
                "available": calendars.configured(provider) is not None,
            }
            matches = [row for row in rows if row["provider"] == provider]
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
            for row in matches:
                cache = await cache_of(svc, conn, account.user_id, row)
                items.append(
                    {
                        **base,
                        "connection_id": str(row["id"]),
                        "account_label": account_label(row, cache),
                        "connected": row["token_enc"] is not None,
                        "authorization_pending": row["oauth_nonce"] is not None
                        and row["updated_at"] + CONSENT_LIFETIME > datetime.now(UTC),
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


def call_context(saved: dict[str, Any]) -> dict[str, str] | None:
    if "call_context" in saved:
        return saved["call_context"]
    # Earlier clients explicitly saved an interview application in this field.
    if saved.get("application_id"):
        return {"mode": "interview", "application_id": saved["application_id"]}
    return None


def target_key(target: dict[str, str]) -> tuple[str, str]:
    if target["mode"] == "interview":
        return "application_id", target["application_id"]
    return "employer_id", target["employer_id"]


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


@router.get("/calendars/events")
async def synced_events(svc: SvcDep, account: AccountDep, user: UserDep) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    async with svc.tx(account) as conn:
        for row in await connection_rows(conn, user.user_id, all_accounts=True):
            if row["status"] != "active" or not row["selected_calendars"]:
                continue
            cache = await cache_of(svc, conn, account.user_id, row)
            names = {item["id"]: item["name"] for item in cache["calendars"]}
            label = account_label(row, cache)
            events = [e for e in cache["events"] if e["calendar_id"] in row["selected_calendars"]]
            if not events:
                continue
            # Fetch only contexts belonging to the exact instances in this snapshot.
            records = await conn.fetch(
                "select id,calendar_id,instance_id,context_enc,key_version"
                " from app.calendar_meeting_context where connection_id=$1"
                " and (calendar_id,instance_id) in (select * from unnest($2::text[],$3::text[]))",
                row["id"],
                [e["calendar_id"] for e in events],
                [e["instance_id"] for e in events],
            )
            targets = {
                (record["calendar_id"], record["instance_id"]): call_context(
                    await decrypted_context(svc, conn, account.user_id, record)
                )
                for record in records
            }
            for event in events:
                calendar_id = event["calendar_id"]
                start, end = event["start"], event["end"]
                if event["all_day"]:
                    start = (
                        event.get("start_date") or datetime.fromisoformat(start).date().isoformat()
                    )
                    end = event.get("end_date") or datetime.fromisoformat(end).date().isoformat()
                items.append(
                    {
                        "provider": row["provider"],
                        "connection_id": str(row["id"]),
                        "account_label": label,
                        "calendar_id": calendar_id,
                        "calendar_name": names.get(calendar_id, calendar_id),
                        "call_context": targets.get((calendar_id, event["instance_id"])),
                        "instance_id": event["instance_id"],
                        "title": event["title"],
                        "start": start,
                        "end": end,
                        "all_day": event["all_day"],
                    }
                )
    keys = {target_key(item["call_context"]) for item in items if item["call_context"]}
    if keys:
        async with svc.tx(user) as conn:
            allowed = await accessible_targets(conn, keys)
        for item in items:
            if item["call_context"] and target_key(item["call_context"]) not in allowed:
                item["call_context"] = None
    items.sort(
        key=lambda item: (
            item["start"],
            item["connection_id"],
            item["calendar_id"],
            item["instance_id"],
        )
    )
    return {"items": items}


@router.post("/calendars/{provider}/connect")
async def connect(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
    add_account: bool = False,
) -> dict[str, str]:
    config = config_of(provider)
    if connection_id is not None and add_account:
        raise HTTPException(422, "Choose an existing connection or add a new account")
    state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(64)
    nonce = hashlib.sha256(state.encode()).hexdigest()
    async with svc.tx(account) as conn:
        # Concurrent consent starts must agree on the default and the next account number.
        await conn.execute(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            f"calendar:{account.user_id}:{user.user_id}:{provider}",
        )
        if connection_id is not None:
            row = await connection(conn, provider, user.user_id, connection_id, lock=True)
        elif not add_account:
            row = await conn.fetchrow(
                "select * from app.calendar_connections where profile_id=$1 and provider=$2"
                " order by account_number limit 1 for update",
                user.user_id,
                provider,
            )
        else:
            row = None
        outlook_read = outlook_read_retry(row)
        if row is None:
            row_id = await conn.fetchval(
                "insert into app.calendar_connections"
                " (id,user_id,profile_id,provider,oauth_nonce,account_number)"
                " select $1,$2,$3,$4,$5,coalesce(max(account_number),0)+1"
                " from app.calendar_connections where profile_id=$3 and provider=$4 returning id",
                uuid7(),
                account.user_id,
                user.user_id,
                provider,
                nonce,
            )
        else:
            row_id = row["id"]
            await conn.execute(
                "update app.calendar_connections set oauth_nonce=$2,updated_at=now() where id=$1",
                row_id,
                nonce,
            )
        # If consent state cannot be saved, roll back the pending connection/nonce.
        await svc.valkey.set(
            calendars.state_key(state),
            json.dumps(
                {
                    "account_id": str(account.user_id),
                    "profile_id": str(user.user_id),
                    "connection_id": str(row_id),
                    "provider": provider,
                    "verifier": verifier,
                    "outlook_read": outlook_read,
                    "nonce": nonce,
                }
            ),
            ex=CONSENT_LIFETIME,
        )
    return {
        "authorization_url": calendars.authorization_url(
            config, state, verifier, choose_account=add_account, outlook_read=outlook_read
        ),
        "connection_id": str(row_id),
    }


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


def prefers_html(accept: str | None) -> bool:
    qualities: dict[str, float] = {}
    for entry in (accept or "").split(","):
        media_type, *parameters = entry.lower().strip().split(";")
        if media_type not in {"text/html", "application/json"}:
            continue
        try:
            weight = next(
                (float(p.strip()[2:]) for p in parameters if p.strip().startswith("q=")), 1.0
            )
        except ValueError:
            continue
        if 0 < weight <= 1:
            qualities[media_type] = max(weight, qualities.get(media_type, 0))
    return "text/html" in qualities and qualities["text/html"] >= qualities.get(
        "application/json", 0
    )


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
    account_id, profile_id, row_id = (
        UUID(pending[key]) for key in ("account_id", "profile_id", "connection_id")
    )
    account = Principal(account_id, "", None)
    try:
        await profiles.resolve(svc.pool, account, str(profile_id))
    except profiles.ProfileError as failure:
        raise HTTPException(403, "Calendar profile is no longer accessible") from failure
    async with user_tx(svc.pool, account_id) as conn:
        valid = await conn.fetchval(
            "select id from app.calendar_connections where id=$1 and profile_id=$2"
            " and oauth_nonce=$3",
            row_id,
            profile_id,
            pending["nonce"],
        )
    if valid is None:
        raise HTTPException(400, "Calendar authorization was replaced or disconnected")
    if error or not code:
        async with user_tx(svc.pool, account_id) as conn:
            await conn.execute(
                "update app.calendar_connections set oauth_nonce=null,"
                "last_error=case when $4::boolean then last_error else $2 end"
                " where id=$1 and oauth_nonce=$3",
                row_id,
                "Calendar authorization was declined",
                pending["nonce"],
                bool(pending.get("outlook_read")),
            )
        raise HTTPException(400, "Calendar authorization was declined")
    try:
        async with provider_http() as http:
            client = CalendarClient(config_of(provider), http)
            tokens = await client.tokens(
                code=code,
                verifier=pending["verifier"],
                outlook_read=pending.get("outlook_read", False),
            )
            available = await client.calendars(tokens["access_token"])
        async with user_tx(svc.pool, account_id) as conn:
            # Check nonce again under lock: disconnect/reconnect during provider exchange
            # cannot resurrect or replace a newer connection.
            row = await conn.fetchrow(
                "select id from app.calendar_connections where id=$1 and oauth_nonce=$2 for update",
                row_id,
                pending["nonce"],
            )
            if row is None:
                raise HTTPException(409, "Calendar connection changed; reconnect")
            # Reauthorization may choose another provider account. Without requesting
            # identity scopes, clear old associations rather than matching unrelated IDs.
            await conn.execute(
                "delete from app.calendar_meeting_context where connection_id=$1", row_id
            )
            token_enc, token_version = await svc.crypto.encrypt(
                conn, account_id, TABLE + ":tokens", str(row_id), json.dumps(tokens)
            )
            cache_enc, cache_version = await svc.crypto.encrypt(
                conn,
                account_id,
                TABLE + ":cache",
                str(row_id),
                json.dumps({"calendars": available, "events": []}),
            )
            await conn.execute(
                "update app.calendar_connections set status='active',oauth_nonce=null,token_enc=$2,"
                "token_key_version=$3,cache_enc=$4,cache_key_version=$5,selected_calendars='{}',"
                "last_sync_at=null,last_error=null,updated_at=now() where id=$1",
                row_id,
                token_enc,
                token_version,
                cache_enc,
                cache_version,
            )
    except CalendarError as failure:
        if failure.calendar_list_denied:
            message = (
                calendars.OUTLOOK_READ_DENIED
                if pending.get("outlook_read")
                else calendars.OUTLOOK_READ_RETRY
            )
            failure = CalendarError(message, reauthorize=True, status=failure.status)
        await mark_failed(svc, account, row_id, failure, nonce=pending["nonce"])
        raise HTTPException(failure.status, str(failure)) from failure
    return calendar_connected_page(provider)


@router.patch("/calendars/{provider}/selection")
async def select_calendars(
    provider: Provider,
    body: Selection,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
) -> dict[str, Any]:
    selected = list(dict.fromkeys(body.calendar_ids))
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, user.user_id, connection_id, lock=True)
        cache = await cache_of(svc, conn, account.user_id, row)
        allowed = {item["id"] for item in cache.get("calendars", [])}
        if any(value not in allowed for value in selected):
            raise HTTPException(422, "Choose calendars from this connection")
        if set(selected) == set(row["selected_calendars"]):
            return {"selected_calendars": list(row["selected_calendars"])}
        retained = set(row["selected_calendars"]).intersection(selected)
        cache["events"] = [
            event for event in cache.get("events", []) if event.get("calendar_id") in retained
        ]
        sealed, version = await svc.crypto.encrypt(
            conn, account.user_id, TABLE + ":cache", str(row["id"]), json.dumps(cache)
        )
        await conn.execute(
            "update app.calendar_connections set selected_calendars=$2,cache_enc=$3,"
            "cache_key_version=$4,last_sync_at=$5,updated_at=now() where id=$1",
            row["id"],
            selected,
            sealed,
            version,
            row["last_sync_at"] if cache["events"] else None,
        )
    return {"selected_calendars": selected}


@router.post("/calendars/{provider}/sync")
async def sync(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
) -> dict[str, Any]:
    config = config_of(provider)
    async with svc.tx(account) as conn:
        original = await connection(conn, provider, user.user_id, connection_id)
    # No periodic jobs: explicit refresh is bounded to once per five minutes per connection.
    if not await svc.valkey.set(f"calendar:sync:{original['id']}", "1", ex=300, nx=True):
        remaining = max(1, int(await svc.valkey.ttl(f"calendar:sync:{original['id']}")))
        raise HTTPException(
            429, "Calendar sync is on cooldown", headers={"Retry-After": str(remaining)}
        )
    try:
        async with provider_http() as http:
            client = CalendarClient(config, http)
            token, row, cache = await access_token(svc, account, user, client, original["id"])
            available = await client.calendars(token)
            allowed = {item["id"] for item in available}
            selected = list(row["selected_calendars"])
            if any(value not in allowed for value in selected):
                raise CalendarError(
                    "A selected calendar is no longer available; select calendars again"
                )
            now = datetime.now(UTC)
            events: list[dict[str, Any]] = []
            for calendar_id in selected:
                events.extend(
                    await client.events(
                        token, calendar_id, now - timedelta(days=1), now + timedelta(days=14)
                    )
                )
                if len(events) > calendars.MAX_EVENTS:
                    raise CalendarError("Selected calendars exceed the synchronization limit")
            cache = {"calendars": available, "events": events}
        async with svc.tx(account) as conn:
            current = await connection(conn, provider, user.user_id, original["id"], lock=True)
            if current["id"] != row["id"] or current["updated_at"] != row["updated_at"]:
                raise HTTPException(
                    409, "Calendar connection changed during synchronization; refresh again"
                )
            sealed, version = await svc.crypto.encrypt(
                conn, account.user_id, TABLE + ":cache", str(row["id"]), json.dumps(cache)
            )
            await conn.execute(
                "update app.calendar_connections set cache_enc=$2,cache_key_version=$3,"
                "last_sync_at=now(),status='active',last_error=null,updated_at=now() where id=$1",
                row["id"],
                sealed,
                version,
            )
    except CalendarError as failure:
        await mark_failed(
            svc, account, original["id"], failure, expected_updated_at=original["updated_at"]
        )
        raise HTTPException(failure.status, str(failure)) from failure
    return {
        "event_count": len(events),
        "synced_at": now.isoformat(),
        "next_sync_at": await next_sync(svc, original["id"]),
    }


@router.delete("/calendars/{provider}")
async def disconnect(
    provider: Provider,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
) -> dict[str, bool]:
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, user.user_id, connection_id, lock=True)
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


class InterviewCallContext(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["interview"]
    application_id: UUID


class WorkCallContext(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["meeting", "standup"]
    employer_id: UUID


class MeetingContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    calendar_id: str = Field(min_length=1, max_length=2000)
    instance_id: str = Field(min_length=1, max_length=2000)
    call_context: (
        Annotated[InterviewCallContext | WorkCallContext, Field(discriminator="mode")] | None
    ) = None
    application_id: UUID | None = None
    session_id: UUID | None = None
    unfinished_actions: list[Annotated[str, Field(min_length=1, max_length=2000)]] = Field(
        default_factory=list, max_length=50
    )


async def selected_event(
    svc: Services, conn: Conn, account_id: UUID, row: Any, calendar_id: str, instance_id: str
) -> dict[str, Any]:
    if row["status"] == "active" and calendar_id in row["selected_calendars"]:
        cache = await cache_of(svc, conn, account_id, row)
        for event in cache.get("events", []):
            if event["calendar_id"] == calendar_id and event["instance_id"] == instance_id:
                return event
    raise HTTPException(404, "Meeting is not in the selected calendar cache")


async def saved_event_context(
    svc: Services, conn: Conn, account_id: UUID, row_id: UUID, calendar_id: str, instance_id: str
) -> tuple[UUID | None, dict[str, Any]]:
    record = await conn.fetchrow(
        "select id,context_enc,key_version from app.calendar_meeting_context where connection_id=$1"
        " and calendar_id=$2 and instance_id=$3",
        row_id,
        calendar_id,
        instance_id,
    )
    if record is None:
        return None, {}
    return record["id"], await decrypted_context(svc, conn, account_id, record)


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
        row = await connection(conn, provider, user.user_id, connection_id)
        await selected_event(svc, conn, account.user_id, row, calendar_id, instance_id)
        _, saved = await saved_event_context(
            svc, conn, account.user_id, row["id"], calendar_id, instance_id
        )
    application = saved.get("application_id")
    linked_session = saved.get("session_id")
    target = call_context(saved)
    keys: set[tuple[str, str]] = {target_key(target)} if target else set()
    if application:
        keys.add(("application_id", application))
    async with svc.tx(user) as conn:
        allowed = await accessible_targets(conn, keys)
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
        "call_context": target if target and target_key(target) in allowed else None,
        "application_id": application if ("application_id", application) in allowed else None,
        "session_id": linked_session,
        "unfinished_actions": saved.get("unfinished_actions", []),
    }


@router.put("/calendars/{provider}/context")
async def save_context(
    provider: Provider,
    body: MeetingContext,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    connection_id: UUID | None = None,
) -> dict[str, bool]:
    async with svc.tx(user) as conn:
        if body.call_context is not None:
            key = target_key(body.call_context.model_dump(mode="json"))
            if key not in await accessible_targets(conn, {key}):
                raise HTTPException(404, "Call context does not belong to this profile")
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
    async with svc.tx(account) as conn:
        row = await connection(conn, provider, user.user_id, connection_id, lock=True)
        event = await selected_event(
            svc, conn, account.user_id, row, body.calendar_id, body.instance_id
        )
        context_id, saved = await saved_event_context(
            svc, conn, account.user_id, row["id"], body.calendar_id, body.instance_id
        )
        context_id = context_id or uuid7()
        updating_launch = "call_context" in body.model_fields_set
        if updating_launch:
            # A launch-only edit must preserve notes, call links and recurring action state.
            saved.update(body.model_dump(mode="json", exclude_unset=True))
            if isinstance(body.call_context, InterviewCallContext):
                saved["application_id"] = str(body.call_context.application_id)
        else:
            # Original clients replace all preparation fields when they submit their form.
            saved.update(body.model_dump(mode="json", exclude={"call_context"}))
            if saved.get("call_context") and saved["call_context"]["mode"] == "interview":
                saved.pop("call_context")  # Reflect the explicit legacy application selection.
        sealed, version = await svc.crypto.encrypt(
            conn,
            account.user_id,
            "calendar_meeting_context",
            str(context_id),
            json.dumps(saved),
        )
        await conn.execute(
            "insert into app.calendar_meeting_context"
            "(id,user_id,connection_id,calendar_id,instance_id,series_id,context_enc,key_version)"
            " values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(connection_id,calendar_id,instance_id)"
            " do update set context_enc=excluded.context_enc,key_version=excluded.key_version,"
            "series_id=excluded.series_id,updated_at=case when $9 then now()"
            " else app.calendar_meeting_context.updated_at end",
            context_id,
            account.user_id,
            row["id"],
            body.calendar_id,
            body.instance_id,
            event.get("series_id"),
            sealed,
            version,
            not updating_launch or "unfinished_actions" in body.model_fields_set,
        )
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
        rows = await connection_rows(conn, user.user_id, all_accounts)
        for row in rows:
            context_rows = await conn.fetch(
                "select * from app.calendar_meeting_context where connection_id=$1"
                " order by updated_at desc limit 1000",
                row["id"],
            )
            event_context: dict[tuple[str, str], dict[str, Any]] = {}
            for context_row in context_rows:
                content = await decrypted_context(svc, conn, account.user_id, context_row)
                event_context[(context_row["calendar_id"], context_row["instance_id"])] = content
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
            cache = await cache_of(svc, conn, account.user_id, row)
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
            for event in cache.get("events", []):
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
                        application_id=event_context.get(
                            (event["calendar_id"], event["instance_id"]), {}
                        ).get("application_id"),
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
                "title": row["title"] or "Saved call",
                "started_at": row["started_at"],
            }
            for row in saved_sessions
        ],
    }
