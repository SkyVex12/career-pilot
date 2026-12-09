"""One private, grant-scoped helper screen publication for the authenticated host desktop."""

import asyncio
import hmac
import logging
import re
import time
from collections.abc import Awaitable, Callable
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from valkey.exceptions import ValkeyError

from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_core import keys, livekit
from copilot_core.auth import Principal
from copilot_core.db import Conn
from copilot_core.valkey_client import text


def _return_enabled(svc: SvcDep) -> None:
    if not svc.settings.screen_return_enabled:
        raise HTTPException(404, "Helper screen sharing is disabled.")


router = APIRouter(dependencies=[Depends(_return_enabled)])
log = logging.getLogger(__name__)
Proof = Annotated[str | None, Header(alias="X-CoRuby-Host-Proof")]
MEDIA_PATH = re.compile(r"/v1/(?:sessions|seats)/[^/]+/screen(?:-return(?:/(?:token|quality))?)?/?")


class PrivateScreenResponses:
    """Keep current grants, credentials and transient denials out of intermediary caches."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not MEDIA_PATH.fullmatch(scope["path"]):
            await self.app(scope, receive, send)
            return

        async def private(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "private, no-store"
            await send(message)

        await self.app(scope, receive, private)


class Selection(BaseModel):
    seat_id: UUID | None
    expected_revision: int = Field(ge=0)


class TokenRequest(BaseModel):
    grant_id: UUID


class QualityHint(TokenRequest):
    quality: Literal["720p", "1080p", "1440p", "2160p"] | None


async def _lock(conn: Conn, sid: UUID) -> None:
    await conn.execute(
        "select pg_advisory_xact_lock(hashtextextended($1,0))", f"screen-return:{sid}"
    )


async def _live(svc: Services, sid: UUID) -> dict[str, str]:
    async with svc.valkey.pipeline(transaction=False) as pipe:
        pipe.hgetall(keys.sess_state(sid))
        pipe.get(keys.sess_lease(sid))
        raw, lease = await pipe.execute()
    state = {text(k): text(v) for k, v in raw.items()}
    if (
        not lease
        or text(lease) != state.get("task_id")
        or state.get("private_context_account_id")
        or state.get("screen_ending")
    ):
        return {}
    return state if state.get("status") in ("active", "reconnecting") else {}


def _configured(svc: Services) -> livekit.LiveKit:
    lk = svc.settings.livekit()
    if lk is None:
        raise HTTPException(404, "Screen sharing is not configured.")
    return lk


def _view(sid: UUID, row: Any, selected: bool = True) -> dict[str, Any]:
    return {
        "session_id": sid,
        "revision": row["revision"] if row else 0,
        "seat_id": row["seat_id"] if row and selected else None,
        "grant_id": row["grant_id"] if row and selected else None,
        "quality": row["quality"] if row and selected and row["grant_id"] else None,
    }


def _current(row: Any, state: dict[str, str]) -> bool:
    return bool(
        row
        and row["grant_id"]
        and row["valid"]
        and str(row["host_account_id"]) == state.get("account_id")
        and row["desktop_hash"] == state.get("screen_host_hash")
    )


async def _head(conn: Conn, sid: UUID) -> Any:
    return await conn.fetchrow(
        "select r.*, exists(select 1 from app.session_seats s where s.id=r.seat_id"
        " and s.session_id=r.session_id and s.status='admitted' and s.expires_at>clock_timestamp())"
        " and r.expires_at>clock_timestamp() as valid"
        " from app.screen_returns r where r.session_id=$1",
        sid,
    )


async def _host(
    svc: Services, conn: Conn, sid: UUID, user: Principal, account: Principal, proof: str | None
) -> dict[str, str]:
    _configured(svc)
    # Finalization owns the session row before its trigger takes the grant lock.
    # Take locks in the same order when a first selection may insert a foreign key.
    available = await conn.fetchval(
        "select 1 from app.sessions where id=$1 and user_id=$2 and ended_at is null"
        " and admission_state in ('active','legacy') and private_context_account_id is null"
        " for key share",
        sid,
        user.user_id,
    )
    await _lock(conn, sid)
    state = await _live(svc, sid)
    if state.get("user_id") != str(user.user_id) or state.get("account_id") != str(account.user_id):
        raise HTTPException(404, "No such live host call.")
    digest = livekit.host_proof_hash(proof)
    if (
        state["status"] != "active"
        or not digest
        or not hmac.compare_digest(digest, state.get("screen_host_hash", ""))
    ):
        raise HTTPException(403, "Only the connected host desktop can manage this screen.")
    if not available:
        raise HTTPException(409, "The call is no longer shareable.")
    return state


def _token(svc: Services, sid: UUID, row: Any, expected: UUID, *, host: bool) -> dict[str, Any]:
    if not row or row["grant_id"] != expected:
        raise HTTPException(409, "The presenter grant changed.")
    room = livekit.screen_return_room(sid, row["seat_id"], expected)
    identity = livekit.HOST if host else livekit.guest_identity(row["seat_id"])
    lk = _configured(svc)
    token = lk.token(
        room,
        identity,
        "Host" if host else "Presenter",
        publish=() if host else ("screen_share",),
        subscribe=host,
    )
    return {
        "url": lk.url,
        "room": room,
        "identity": identity,
        "token": token,
        "expires_in": livekit.TOKEN_TTL_S,
        "grant_id": expected,
        "seat_id": row["seat_id"],
    }


@router.get("/sessions/{session_id}/screen-return")
async def host_selection(
    session_id: UUID, svc: SvcDep, user: UserDep, account: AccountDep, proof: Proof = None
) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        state = await _host(svc, conn, session_id, user, account, proof)
        row = await _head(conn, session_id)
        return _view(session_id, row, _current(row, state))


@router.put("/sessions/{session_id}/screen-return")
async def set_selection(
    session_id: UUID,
    body: Selection,
    svc: SvcDep,
    user: UserDep,
    account: AccountDep,
    proof: Proof = None,
) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        state = await _host(svc, conn, session_id, user, account, proof)
        row = await _head(conn, session_id)
        revision = row["revision"] if row else 0
        current = _current(row, state)
        unchanged = (
            (not row or row["seat_id"] is None)
            if body.seat_id is None
            else (current and row["seat_id"] == body.seat_id)
        )
        if unchanged and body.expected_revision in (revision, revision - 1):
            return _view(session_id, row, current)
        if body.expected_revision != revision:
            raise HTTPException(409, "The presenter selection changed. Refresh it.")
        expiry = None
        if body.seat_id:
            expiry = await conn.fetchval(
                "select expires_at from app.session_seats where id=$1 and session_id=$2"
                " and status='admitted' and expires_at>clock_timestamp()",
                body.seat_id,
                session_id,
            )
            if expiry is None:
                raise HTTPException(409, "The assistant is no longer admitted.")
        row = await conn.fetchrow(
            "insert into app.screen_returns(session_id,user_id,host_account_id,revision,seat_id,"
            "grant_id,desktop_hash,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8)"
            " on conflict(session_id) do update set revision=excluded.revision,"
            "seat_id=excluded.seat_id,grant_id=excluded.grant_id,desktop_hash=excluded.desktop_hash,"
            "expires_at=excluded.expires_at,quality=null,check_after=now()"
            " returning revision,seat_id,grant_id,quality",
            session_id,
            user.user_id,
            account.user_id,
            revision + 1,
            body.seat_id,
            uuid4() if body.seat_id else None,
            state["screen_host_hash"] if body.seat_id else None,
            expiry,
        )
        return _view(session_id, row)


@router.post("/sessions/{session_id}/screen-return/quality")
async def set_quality(
    session_id: UUID,
    body: QualityHint,
    svc: SvcDep,
    user: UserDep,
    account: AccountDep,
    proof: Proof = None,
) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        state = await _host(svc, conn, session_id, user, account, proof)
        row = await _head(conn, session_id)
        if not _current(row, state) or row["grant_id"] != body.grant_id:
            raise HTTPException(409, "The presenter grant changed.")
        if row["quality"] != body.quality:
            row = await conn.fetchrow(
                "update app.screen_returns set quality=$2 where session_id=$1"
                " returning revision,seat_id,grant_id,quality",
                session_id,
                body.quality,
            )
        return _view(session_id, row)


@router.post("/sessions/{session_id}/screen-return/token")
async def host_token(
    session_id: UUID,
    body: TokenRequest,
    svc: SvcDep,
    user: UserDep,
    account: AccountDep,
    proof: Proof = None,
) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        state = await _host(svc, conn, session_id, user, account, proof)
        row = await _head(conn, session_id)
        if not _current(row, state):
            raise HTTPException(409, "No current presenter.")
        return _token(svc, session_id, row, body.grant_id, host=True)


async def _guest(
    svc: Services, account: Principal, seat: UUID, expected: UUID | None
) -> dict[str, Any]:
    _configured(svc)
    async with svc.tx(account) as conn:
        record = await conn.fetchrow(
            "select session_id,user_id from app.session_seats where id=$1 and guest_id=$2"
            " and status='admitted' and expires_at>clock_timestamp()",
            seat,
            account.user_id,
        )
        if not record:
            raise HTTPException(404, "No open seat.")
        sid = record["session_id"]
        await _lock(conn, sid)
        state = await _live(svc, sid)
        if state.get("user_id") != str(record["user_id"]):
            raise HTTPException(409, "The call is no longer shareable.")
        row = await _head(conn, sid)
        if not _current(row, state) or row["seat_id"] != seat:
            if expected is not None:
                raise HTTPException(403, "Only the selected assistant can share back.")
            return _view(sid, None)
        if expected is not None:
            return _token(svc, sid, row, expected, host=False)
        return _view(sid, row)


@router.get("/seats/{seat_id}/screen-return")
async def guest_selection(seat_id: UUID, svc: SvcDep, account: AccountDep) -> dict[str, Any]:
    return await _guest(svc, account, seat_id, None)


@router.post("/seats/{seat_id}/screen-return/token")
async def guest_token(
    seat_id: UUID, body: TokenRequest, svc: SvcDep, account: AccountDep
) -> dict[str, Any]:
    return await _guest(svc, account, seat_id, body.grant_id)


async def evict_if_due(svc: Services, room: str, identity: str) -> None:
    """Fence workers and token reissue around an acknowledged SFU removal."""
    async with svc.pool.acquire() as conn, conn.transaction():
        if not await conn.fetchval("select app.lock_screen_eviction($1,$2)", room, identity):
            return
        # The identity is locked across the bounded RPC. Delayed workers recheck after
        # obtaining this lock and never remove an already-acknowledged, regranted viewer.
        cutoff = int(time.time()) + 1
        await _configured(svc).remove(room, identity, revoke_token_ts=cutoff)
        await conn.execute("select app.finish_screen_eviction($1,$2,$3)", room, identity, cutoff)


async def retire_invalid_grants(svc: Services) -> None:
    async with svc.pool.acquire() as conn:
        active = await conn.fetch("select * from app.screen_returns_due()")
    gateway_available = True
    for row in active:
        if svc.settings.screen_return_enabled and not row["expired"]:
            if not gateway_available:
                continue
            try:
                state = await _live(svc, row["session_id"])
            except (OSError, ValkeyError):
                gateway_available = False
                continue
            if (
                str(row["user_id"]) == state.get("user_id")
                and str(row["host_account_id"]) == state.get("account_id")
                and row["desktop_hash"] == state.get("screen_host_hash")
            ):
                continue
        async with svc.pool.acquire() as conn:
            await conn.execute(
                "select app.retire_screen_return($1,$2)", row["session_id"], row["grant_id"]
            )


async def drain_evictions(svc: Services) -> None:
    async with svc.pool.acquire() as conn:
        work = await conn.fetch("select * from app.screen_evictions_due()")
    if not work:
        return

    slots = asyncio.Semaphore(2)

    async def evict(room: str, identity: str) -> None:
        async with slots:
            try:
                await evict_if_due(svc, room, identity)
            except livekit.LiveKitError as e:
                log.warning("Screen participant removal pending: %s", e)

    await asyncio.gather(*(evict(row["room"], row["identity"]) for row in work))


async def maintain(svc: Services) -> None:
    async def repeat(job: Callable[[Services], Awaitable[None]]) -> None:
        while True:
            try:
                await job(svc)
            except Exception:
                log.exception("Could not reconcile screen permissions in %s", job.__name__)
            await asyncio.sleep(1)

    # Slow LiveKit RPCs never delay expiry, and a gateway-store outage never
    # blocks a removal that was already committed in Postgres.
    async with asyncio.TaskGroup() as group:
        group.create_task(repeat(retire_invalid_grants))
        group.create_task(repeat(drain_evictions))
