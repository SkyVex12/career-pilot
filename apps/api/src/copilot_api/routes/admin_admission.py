"""Manage new interview admission through HubRuby's verified staff channel."""

from typing import Any
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from copilot_api.deps import SvcDep
from copilot_api.routes.admin_model_routes import StaffActor

router = APIRouter()


class AdmissionUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    expectedVersion: int = Field(strict=True, ge=0, le=2**31 - 2)
    requestId: UUID
    reason: str = Field(min_length=3, max_length=500, pattern=r"^[^\x00-\x1F\x7F]+$")
    paused: StrictBool


@router.get("/admin/admission/{scope}")
async def read_admission(scope: str, svc: SvcDep, _actor: StaffActor) -> dict[str, Any]:
    payer = _payer(scope)
    async with svc.pool.acquire() as conn:
        result: dict[str, Any] = await conn.fetchval(
            "select app.read_interview_admission($1)", payer
        )
    return result


def _payer(scope: str) -> UUID | None:
    if scope == "global":
        return None
    try:
        return UUID(scope)
    except ValueError:
        raise HTTPException(422, "Choose an interview payer.") from None


@router.put("/admin/admission/{scope}")
async def set_admission(
    scope: str, body: AdmissionUpdate, svc: SvcDep, actor: StaffActor
) -> dict[str, Any]:
    payer = _payer(scope)
    try:
        async with svc.pool.acquire() as conn:
            result: dict[str, Any] | None = await conn.fetchval(
                "select app.set_interview_admission($1,$2,$3,$4,$5,$6)",
                payer,
                body.expectedVersion,
                body.paused,
                actor,
                body.reason,
                body.requestId,
            )
    except asyncpg.ForeignKeyViolationError:
        raise HTTPException(404, "This payer no longer exists.") from None
    if not result:
        raise HTTPException(409, "Review the latest interview availability.")
    return result
