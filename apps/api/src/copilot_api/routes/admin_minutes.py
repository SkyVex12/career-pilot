"""Server-to-server management of account minute allowances and their signup default."""

import hashlib
import json
import re
from collections.abc import AsyncIterator
from hmac import compare_digest
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

import httpx2
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.deps import SvcDep
from copilot_core.auth import bearer_token
from copilot_core.db import Conn, user_tx
from copilot_core.usage import usage_totals


async def require_usage_admin(
    svc: SvcDep,
    request: Request,
    response: Response,
    authorization: Annotated[str | None, Header()] = None,
    x_hubruby_minute_ticket: Annotated[str | None, Header()] = None,
) -> None:
    secret = svc.settings.usage_admin_token
    expected = secret.get_secret_value() if secret else ""
    if not expected.strip():
        raise HTTPException(503, "minute administration is disabled")
    if x_hubruby_minute_ticket is not None:
        hub = svc.career_os
        if (
            authorization is not None
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", x_hubruby_minute_ticket)
            or not svc.settings.career_os_sign_in
            or hub is None
        ):
            raise HTTPException(401, "invalid minute permission")
        origin = urlsplit(hub.base_url)
        if (
            not origin.hostname
            or origin.username is not None
            or origin.password is not None
            or origin.path not in ("", "/")
            or origin.query
            or origin.fragment
            or not (
                origin.scheme == "https"
                or (
                    origin.scheme == "http" and origin.hostname in ("localhost", "127.0.0.1", "::1")
                )
            )
        ):
            raise HTTPException(503, "minute authorization unavailable")
        body = ""
        if request.method == "PUT":
            try:
                assignment = MinuteUpdate.model_validate_json(await request.body())
            except ValueError:
                raise HTTPException(422, "invalid minute assignment") from None
            if assignment.expected_assigned_minutes is None:
                raise HTTPException(422, "reviewed assignment is required")
            body = json.dumps(assignment.model_dump(), sort_keys=True, separators=(",", ":"))
        fingerprint = hashlib.sha256(
            "\n".join((request.method, request.url.path, body)).encode()
        ).hexdigest()
        try:
            async with (
                httpx2.AsyncClient(
                    base_url=hub.base_url,
                    transport=hub.transport,
                    timeout=5.0,
                    follow_redirects=False,
                    trust_env=False,
                ) as client,
                client.stream(
                    "POST",
                    "/v1/internal/coruby/minute-ticket",
                    headers={"Authorization": "Bearer " + x_hubruby_minute_ticket},
                    json={"requestHash": fingerprint},
                ) as checked,
            ):
                if checked.status_code != 204:
                    raise HTTPException(
                        401 if checked.status_code in (401, 403) else 503,
                        "minute permission could not be verified",
                    )
        except httpx2.HTTPError:
            raise HTTPException(503, "minute authorization unavailable") from None
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["Vary"] = "Authorization, X-HubRuby-Minute-Ticket"
        return
    supplied = bearer_token(authorization)
    if not supplied or not compare_digest(expected.encode(), supplied.encode()):
        raise HTTPException(401, "invalid admin credential", headers={"WWW-Authenticate": "Bearer"})
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Authorization"


router = APIRouter(dependencies=[Depends(require_usage_admin)])


class MinuteAssignment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assigned_minutes: int = Field(strict=True, ge=0, le=2_147_483_647)


class MinuteUpdate(MinuteAssignment):
    expected_assigned_minutes: int | None = Field(default=None, strict=True, ge=0, le=2_147_483_647)


class MinuteBalance(BaseModel):
    account_id: UUID
    assigned_minutes: int
    remaining_minutes: float


async def balance(conn: Conn, account_id: UUID) -> MinuteBalance:
    totals = await usage_totals(conn, payer_account_id=account_id)
    assert totals is not None
    return MinuteBalance(
        account_id=account_id,
        assigned_minutes=totals.assigned_minutes,
        remaining_minutes=totals.remaining_minutes,
    )


async def default_minutes_tx(svc: SvcDep) -> AsyncIterator[Conn]:
    async with svc.pool.acquire() as conn, conn.transaction():
        await conn.execute("select set_config('app.manage_minutes','1',true)")
        yield conn


DefaultMinutesConn = Annotated[Conn, Depends(default_minutes_tx)]


@router.get("/admin/defaults/minutes")
async def get_default_minutes(conn: DefaultMinutesConn) -> MinuteAssignment:
    """Read the initial minute allowance for newly created accounts."""
    minutes = await conn.fetchval(
        "select assigned_minutes from app.account_minute_defaults where singleton"
    )
    return MinuteAssignment(assigned_minutes=minutes)


@router.put("/admin/defaults/minutes")
async def set_default_minutes(body: MinuteUpdate, conn: DefaultMinutesConn) -> MinuteAssignment:
    """Set the initial minute allowance for accounts created after this change."""
    minutes = await conn.fetchval(
        "update app.account_minute_defaults set assigned_minutes=$1"
        " where singleton and ($2::integer is null or assigned_minutes=$2)"
        " returning assigned_minutes",
        body.assigned_minutes,
        body.expected_assigned_minutes,
    )
    if minutes is None:
        raise HTTPException(409, "minute assignment changed")
    return MinuteAssignment(assigned_minutes=minutes)


@router.get("/admin/accounts/{account_id}/minutes")
async def get_minutes(account_id: UUID, svc: SvcDep) -> MinuteBalance:
    """Read an active account's current assignment and remaining live minutes."""
    async with user_tx(
        svc.pool, account_id, actor_account_id=account_id, isolation="repeatable_read"
    ) as conn:
        if not await conn.fetchval(
            "select 1 from app.accounts where id=$1 and status='active'", account_id
        ):
            raise HTTPException(404, "active account not found")
        return await balance(conn, account_id)


@router.put("/admin/accounts/{account_id}/minutes")
async def assign_minutes(account_id: UUID, body: MinuteUpdate, svc: SvcDep) -> MinuteBalance:
    """Set the absolute lifetime assignment. Identical retries never add minutes."""
    async with user_tx(svc.pool, account_id, actor_account_id=account_id) as conn:
        await conn.execute("select set_config('app.manage_minutes','1',true)")
        if not await conn.fetchval(
            "select 1 from app.accounts where id=$1 and status='active'", account_id
        ):
            raise HTTPException(404, "active account not found")
        # Accounts created before allocations existed have an effective assignment of zero.
        await conn.execute(
            "insert into app.account_minute_allocations(account_id,assigned_minutes) values($1,0)"
            " on conflict(account_id) do nothing",
            account_id,
        )
        assigned = await conn.fetchval(
            "update app.account_minute_allocations a set assigned_minutes=$2"
            " from app.accounts p where a.account_id=$1 and p.id=a.account_id and p.status='active'"
            " and ($3::integer is null or a.assigned_minutes=$3) returning a.assigned_minutes",
            account_id,
            body.assigned_minutes,
            body.expected_assigned_minutes,
        )
        if assigned is None:
            raise HTTPException(409, "minute assignment changed")
        return await balance(conn, account_id)
