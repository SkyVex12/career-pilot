import hashlib
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx2
from fastapi import FastAPI

from copilot_api.routes.admin_admission import router
from copilot_core.careeros import CareerOsClient


async def test_staff_admission_scopes_the_checked_path_and_limits_the_changes():
    conn = AsyncMock()

    @asynccontextmanager
    async def acquire():
        yield conn

    checked = []

    def verify(request):
        checked.append(json.loads(request.content)["requestHash"])
        return httpx2.Response(200, json={"actor": "staff"})

    app = FastAPI()
    app.include_router(router, prefix="/v1")
    app.state.services = SimpleNamespace(
        settings=SimpleNamespace(career_os_sign_in=True),
        career_os=CareerOsClient("https://hub.test", transport=httpx2.MockTransport(verify)),
        pool=SimpleNamespace(acquire=acquire),
    )
    headers = {"X-HubRuby-Model-Route-Ticket": "x" * 43, "Content-Type": "application/json"}
    target = uuid4()
    path = f"/v1/admin/admission/{target}"
    change = {"requestId": str(uuid4()), "expectedVersion": 0, "paused": True, "reason": "Review"}
    content = json.dumps(change).encode()
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app), base_url="http://app") as c:
        assert (await c.put(path, json=change)).status_code == 401
        conn.fetchval.assert_not_awaited()
        conn.fetchval.return_value = {"paused": False}
        result = await c.get("/v1/admin/admission/global", headers=headers)
        assert result.status_code == 200
        assert not result.json()["paused"]
        assert conn.fetchval.await_args.args[1] is None
        conn.fetchval.return_value = {"paused": True, "version": 1}
        result = await c.put(path, content=content, headers=headers)
        assert result.status_code == 200
        assert result.headers["cache-control"] == "private, no-store"
        assert checked[-1] == hashlib.sha256(b"PUT\n" + path.encode() + b"\n" + content).hexdigest()
        assert conn.fetchval.await_args.args[1:5] == (target, 0, True, "staff")
        conn.fetchval.return_value = None
        assert (await c.put(path, json=change, headers=headers)).status_code == 409
        for invalid in ({"actor": "other"}, {"reason": " "}, {"paused": 1}):
            result = await c.put(path, json={**change, **invalid}, headers=headers)
            assert result.status_code == 422
