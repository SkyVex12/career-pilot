"""Staff administration of the shared AI model configuration."""

import hashlib
import re
from typing import Annotated, Any, cast
from urllib.parse import urlsplit

import httpx2
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response

from copilot_api.deps import SvcDep
from copilot_core.model_routes import (
    ModelRouteUpdate,
    RouteConflict,
    describe_routes,
    read_route_state,
    save_route_state,
)

router = APIRouter()
_PATH = "/v1/admin/model-routes"


async def staff_actor(
    svc: SvcDep,
    request: Request,
    response: Response,
    x_hubruby_model_route_ticket: Annotated[str | None, Header()] = None,
) -> str:
    """Redeem a one-use capability for this exact request at our configured staff authority."""
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "X-HubRuby-Model-Route-Ticket"
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", x_hubruby_model_route_ticket or ""):
        raise HTTPException(401, "valid staff authorization required")
    hub = svc.career_os
    if not svc.settings.career_os_sign_in or hub is None:
        raise HTTPException(503, "staff authorization is unavailable")
    origin = urlsplit(hub.base_url)
    if (
        origin.scheme != "https"
        or not origin.hostname
        or origin.username is not None
        or origin.password is not None
        or origin.path not in ("", "/")
        or origin.query
        or origin.fragment
    ):
        raise HTTPException(503, "staff authorization is unavailable")
    body = await request.body()
    digest = hashlib.sha256(request.method.encode() + b"\n" + _PATH.encode() + b"\n" + body)
    try:
        async with httpx2.AsyncClient(
            base_url=hub.base_url,
            transport=hub.transport,
            timeout=5.0,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            reply = await client.post(
                "/v1/internal/coruby/model-route-ticket",
                headers={"Authorization": f"Bearer {x_hubruby_model_route_ticket}"},
                json={"requestHash": digest.hexdigest()},
            )
    except httpx2.HTTPError:
        raise HTTPException(503, "staff authorization is unavailable") from None
    if reply.status_code in {401, 403}:
        raise HTTPException(401, "invalid or expired staff authorization")
    if reply.status_code != 200:
        raise HTTPException(503, "staff authorization is unavailable")
    try:
        result = reply.json()
    except ValueError:
        result = None
    actor = cast(dict[str, object], result).get("actor") if isinstance(result, dict) else None
    if not isinstance(actor, str) or not actor.strip() or len(actor) > 255:
        raise HTTPException(503, "staff authorization is unavailable")
    return actor


StaffActor = Annotated[str, Depends(staff_actor)]


@router.get("/admin/model-routes")
async def get_model_routes(svc: SvcDep, _actor: StaffActor) -> dict[str, Any]:
    async with svc.pool.acquire() as conn:
        state = await read_route_state(conn)
    return describe_routes(state, svc.settings)


@router.put("/admin/model-routes")
async def put_model_routes(
    body: ModelRouteUpdate,
    svc: SvcDep,
    actor: StaffActor,
) -> dict[str, Any]:
    try:
        async with svc.pool.acquire() as conn:
            state = await save_route_state(conn, body, actor=actor)
    except RouteConflict as exc:
        raise HTTPException(409, str(exc)) from None
    return describe_routes(state, svc.settings)
