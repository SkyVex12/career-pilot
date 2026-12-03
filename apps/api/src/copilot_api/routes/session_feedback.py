"""Answer helpfulness from completed live sessions and the staff-only summary."""

import json
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict

from copilot_api.deps import SvcDep, UserDep
from copilot_api.routes.admin_model_routes import StaffActor

router = APIRouter()


class AnswerHelpfulnessIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rating: Literal["yes", "partially", "no"]


@router.put("/sessions/{session_id}/answer-helpfulness", status_code=204)
async def rate_session_answers(
    session_id: UUID,
    body: AnswerHelpfulnessIn,
    svc: SvcDep,
    user: UserDep,
) -> Response:
    async with svc.tx(user) as conn:
        result = await conn.fetchval(
            "select app.record_session_answer_feedback($1,$2)", session_id, body.rating
        )
    if result == "unknown":
        raise HTTPException(404, "No such session.")
    if result == "pending":
        raise HTTPException(409, "This session is still finishing.", headers={"Retry-After": "3"})
    if result == "ineligible":
        raise HTTPException(422, "This session has no AI answers to rate.")
    if result != "recorded":
        raise RuntimeError("Unexpected feedback write result")
    return Response(status_code=204)


@router.get("/admin/session-feedback")
async def get_session_feedback(svc: SvcDep, _actor: StaffActor) -> dict[str, Any]:
    async with svc.pool.acquire() as conn:
        return json.loads(await conn.fetchval("select app.staff_session_answer_feedback()"))
