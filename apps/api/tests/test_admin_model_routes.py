import hashlib
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx2
import pytest
from fastapi import FastAPI

from copilot_api.routes import admin_model_routes as api
from copilot_core.careeros import CareerOsClient
from copilot_core.model_routes import RouteConflict, RouteState

PATH = "/v1/admin/model-routes"
TICKET = "x" * 43
HEADERS = {"X-HubRuby-Model-Route-Ticket": TICKET}


@pytest.fixture
def app():
    @asynccontextmanager
    async def acquire():
        yield object()

    instance = FastAPI()
    instance.include_router(api.router, prefix="/v1")
    instance.state.services = SimpleNamespace(
        settings=SimpleNamespace(career_os_sign_in=True, model_route_deployment={}),
        career_os=None,
        pool=SimpleNamespace(acquire=acquire),
    )
    return instance


async def test_registered_staff_operation_and_verified_actor(app, monkeypatch):
    checked = []
    wire = json.dumps(
        {
            "overrides": {"fast": "terra-fast"},
            "expected_revision": 0,
            "request_id": str(uuid4()),
            "reason": "Test a new default",
        },
        indent=2,
    ).encode()

    def redeem(request):
        assert str(request.url) == "https://hub.test/v1/internal/coruby/model-route-ticket"
        assert request.headers["Authorization"] == "Bearer " + TICKET
        checked.append(json.loads(request.content)["requestHash"])
        return httpx2.Response(200, json={"actor": "staff-123"})

    app.state.services.career_os = CareerOsClient(
        "https://hub.test", transport=httpx2.MockTransport(redeem)
    )
    saved = AsyncMock(return_value=RouteState(revision=1, overrides={"fast": "terra-fast"}))
    monkeypatch.setattr(api, "save_route_state", saved)
    monkeypatch.setattr(
        api, "read_route_state", AsyncMock(return_value=RouteState(revision=0, overrides={}))
    )
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app), base_url="http://test"
    ) as client:
        result = await client.get(PATH, headers=HEADERS)
        assert result.status_code == 200
        assert result.headers["Cache-Control"] == "private, no-store"
        assert result.json()["revision"] == 0
        result = await client.put(
            PATH, headers={**HEADERS, "Content-Type": "application/json"}, content=wire
        )
        assert result.status_code == 200
        assert result.json()["overrides"] == {"fast": "terra-fast"}
        assert saved.await_args is not None
        assert saved.await_args.kwargs["actor"] == "staff-123"
        saved.side_effect = RouteConflict("Another administrator saved a newer revision.")
        assert (
            await client.put(
                PATH, headers={**HEADERS, "Content-Type": "application/json"}, content=wire
            )
        ).status_code == 409
    assert checked[:2] == [
        hashlib.sha256(b"GET\n" + PATH.encode() + b"\n").hexdigest(),
        hashlib.sha256(b"PUT\n" + PATH.encode() + b"\n" + wire).hexdigest(),
    ]


async def test_other_credentials_and_unverified_tickets_are_rejected(app):
    hits = []

    def rejected(request):
        hits.append(request)
        return httpx2.Response(401)

    transport = httpx2.MockTransport(rejected)
    svc = app.state.services
    svc.career_os = CareerOsClient("https://hub.test", transport=transport)
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app), base_url="http://test"
    ) as client:
        for headers in (
            {},
            {"Authorization": "Bearer customer"},
            {"X-HubRuby-Minute-Ticket": TICKET},
        ):
            assert (await client.get(PATH, headers=headers)).status_code == 401
        for url in ("http://hub.test", "https://user@hub.test", "https://hub.test/path"):
            svc.career_os = CareerOsClient(url, transport=transport)
            assert (await client.get(PATH, headers=HEADERS)).status_code == 503
        svc.career_os = CareerOsClient("https://hub.test", transport=transport)
        svc.settings.career_os_sign_in = False
        assert (await client.get(PATH, headers=HEADERS)).status_code == 503
        assert not hits
        svc.settings.career_os_sign_in = True
        assert (await client.get(PATH, headers=HEADERS)).status_code == 401
        assert len(hits) == 1


@pytest.mark.parametrize(("status", "payload"), [(200, {}), (204, None), (302, None), (500, None)])
async def test_unconfirmed_staff_actor_fails_closed(app, status, payload):
    def malformed(_request):
        return httpx2.Response(status, json=payload)

    app.state.services.career_os = CareerOsClient(
        "https://hub.test", transport=httpx2.MockTransport(malformed)
    )
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app), base_url="http://test"
    ) as client:
        assert (await client.get(PATH, headers=HEADERS)).status_code == 503
