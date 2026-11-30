"""Server-to-server management of account minute allowances and their signup default."""

from collections.abc import AsyncIterator
from hmac import compare_digest
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.deps import SvcDep
from copilot_core.auth import bearer_token
from copilot_core.db import Conn, user_tx
from copilot_core.usage import usage_totals


def require_usage_admin(
    svc: SvcDep, response: Response, authorization: Annotated[str | None, Header()] = None
) -> None:
    secret = svc.settings.usage_admin_token
    expected = secret.get_secret_value() if secret else ""
    if not expected.strip():
        raise HTTPException(503, "minute administration is disabled")
    supplied = bearer_token(authorization)
    if not supplied or not compare_digest(expected.encode(), supplied.encode()):
        raise HTTPException(401, "invalid admin credential", headers={"WWW-Authenticate": "Bearer"})
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Authorization"


router = APIRouter(dependencies=[Depends(require_usage_admin)])


class MinuteAssignment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assigned_minutes: int = Field(strict=True, ge=0, le=2_147_483_647)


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
async def set_default_minutes(body: MinuteAssignment, conn: DefaultMinutesConn) -> MinuteAssignment:
    """Set the initial minute allowance for accounts created after this change."""
    minutes = await conn.fetchval(
        "update app.account_minute_defaults set assigned_minutes=$1"
        " where singleton returning assigned_minutes",
        body.assigned_minutes,
    )
    return MinuteAssignment(assigned_minutes=minutes)


@router.get("/admin/accounts/{account_id}/minutes")
async def get_minutes(account_id: UUID, svc: SvcDep) -> MinuteBalance:
    """Read an active account's current assignment and remaining live minutes."""
    async with user_tx(svc.pool, account_id, isolation="repeatable_read") as conn:
        if not await conn.fetchval(
            "select 1 from app.accounts where id=$1 and status='active'", account_id
        ):
            raise HTTPException(404, "active account not found")
        return await balance(conn, account_id)


@router.put("/admin/accounts/{account_id}/minutes")
async def assign_minutes(account_id: UUID, body: MinuteAssignment, svc: SvcDep) -> MinuteBalance:
    """Set the absolute lifetime assignment. Identical retries never add minutes."""
    async with user_tx(svc.pool, account_id, actor_account_id=account_id) as conn:
        await conn.execute("select set_config('app.manage_minutes','1',true)")
        assigned = await conn.fetchval(
            "insert into app.account_minute_allocations(account_id,assigned_minutes)"
            " select id,$2 from app.accounts where id=$1 and status='active'"
            " on conflict(account_id) do update set assigned_minutes=excluded.assigned_minutes"
            " returning assigned_minutes",
            account_id,
            body.assigned_minutes,
        )
        if assigned is None:
            raise HTTPException(404, "active account not found")
        return await balance(conn, account_id)
