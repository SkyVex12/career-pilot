"""Calendar call material crosses the authenticated API boundary only for its private session."""

from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID

import httpx2
import pytest

from copilot_core.ids import uuid7
from copilot_gateway.auth import Principal
from copilot_gateway.testing import GatewayServer, ProtocolClient

MATERIAL = uuid7()
BASE_URL = "https://calendar-api.example.test"
REFERENCE = (
    "Calendar invitation\nQuarterly review\nInvitation attachment: Forecast.xlsx\nRevenue: 713"
)


class MaterialAPI:
    def __init__(self, env, monkeypatch):
        self.store = env.services().store
        self.calls: list[tuple[httpx2.Request, dict[str, str]]] = []
        self.code = 200
        self.payload: Any = {"text": REFERENCE}
        self.raise_network_error = False
        factory = httpx2.AsyncClient
        monkeypatch.setattr(
            httpx2,
            "AsyncClient",
            lambda **kwargs: factory(transport=httpx2.MockTransport(self.get), **kwargs),
        )

    async def get(self, request):
        assert request.method == "GET"
        assert request.url.host == "calendar-api.example.test"
        assert request.url.path == f"/v1/calendars/materials/{MATERIAL}/call-context"
        sid = UUID(request.url.params["session_id"])
        self.calls.append((request, await self.store.load_state(sid)))
        if self.raise_network_error:
            raise httpx2.ConnectError("API unavailable")
        return httpx2.Response(self.code, json=self.payload)

    def assert_bound(self, index, sid, owner, token, *, profile=None):
        request, state = self.calls[index]
        assert request.url.params["session_id"] == sid
        assert request.headers["Authorization"] == f"Bearer {token}"
        assert request.headers["x-copilot-profile"] == str(profile or owner)
        assert state["account_id"] == str(owner)
        assert state["user_id"] == str(profile or owner)
        assert state["private_context_account_id"] == str(owner)
        assert state["calendar_material_id"] == str(MATERIAL)
        assert state["status"] != "ended"
        assert "Revenue: 713" not in str(state)


async def question(client, text):
    await client.send({"type": "question.force", "text": text})
    confirmed = await client.wait(lambda m: m["type"] == "question.detected" and m["text"] == text)
    await client.wait_type("answer.done", pass_="fast", question_id=confirmed["question_id"])


def answer_requests(env):
    return [req for job, req in env.providers[0].requests if job == "fast"]


async def test_bound_start_and_restore_read_fresh_private_material_without_sharing_cache(
    env, monkeypatch
):
    api = MaterialAPI(env, monkeypatch)
    first = env.services(env.settings(calendar_api_url=BASE_URL))
    restored = env.services(env.settings(calendar_api_url=BASE_URL))
    async with GatewayServer(first) as a, GatewayServer(restored) as b:
        client = ProtocolClient(a.url)
        await client.start("meeting", calendar_material_id=str(MATERIAL))
        api.assert_bound(0, client.session_id, env.user_a, "token-a")
        assert len(api.calls) == 1
        session = a.manager.sessions[UUID(client.session_id)]
        assert session.prompt_context().calendar_materials == REFERENCE

        await first.store.qa_put(env.user_a, "meeting-key", {"answer": "a different meeting"})
        assert await session.qa_get("meeting-key") is None
        await session.qa_put("meeting-key", {"answer": REFERENCE})
        assert await first.store.qa_get(env.user_a, "meeting-key") == {
            "answer": "a different meeting"
        }
        await question(client, "What does the forecast say?")
        req = answer_requests(env)[-1]
        assert "quoted source material" in req.system[0].text
        reference_blocks = [block for block in req.system if REFERENCE in block.text]
        assert len(reference_blocks) == 1
        assert reference_blocks[0].text.startswith("<calendar_materials>")
        assert not reference_blocks[0].cache

        # A new gateway task reauthorizes the material using the current account token.
        await client.drop()
        client.url, client.token = b.url, "token-a2"
        api.payload = {"text": "Revised forecast: 894"}
        await client.resume()
        await question(client, "Which number was revised?")
        api.assert_bound(1, client.session_id, env.user_a, "token-a2")
        assert len(api.calls) == 2
        updated = answer_requests(env)[-1]
        assert any("Revised forecast: 894" in block.text for block in updated.system)
        assert all(REFERENCE not in block.text for block in updated.system)
        state = await restored.store.load_state(client.session_id)
        assert set(key for key in state if "calendar_material" in key) == {"calendar_material_id"}
        assert "Revised forecast: 894" not in str(state)
        await client.send({"type": "session.end"})
        assert await client.closed() == 1000


@pytest.mark.parametrize("failure", ["forbidden", "missing", "invalid", "network"])
async def test_live_reconnect_drops_calendar_text_when_authorized_read_fails(
    env, monkeypatch, failure
):
    api = MaterialAPI(env, monkeypatch)
    async with GatewayServer(env.services(env.settings(calendar_api_url=BASE_URL))) as gw:
        client = ProtocolClient(gw.url)
        await client.start(calendar_material_id=str(MATERIAL))
        session = gw.manager.sessions[UUID(client.session_id)]
        assert session.prompt_context().calendar_materials == REFERENCE
        await client.drop()
        api.code = 403 if failure == "forbidden" else 404 if failure == "missing" else 200
        api.payload = [] if failure == "invalid" else {}
        api.raise_network_error = failure == "network"
        await client.resume()
        await question(client, "What can we cover today?")
        api.assert_bound(1, client.session_id, env.user_a, "token-a")
        assert session.prompt_context().calendar_materials is None
        assert all(
            "<calendar_materials>" not in block.text
            for req in answer_requests(env)
            for block in req.system
        )
        assert await session.qa_get("private-call") is None
        await session.qa_put("private-call", {"answer": "cannot share private history"})
        assert await api.store.qa_get(env.user_a, "private-call") is None
        await client.send({"type": "session.end"})
        assert await client.closed() == 1000


async def test_other_account_cannot_resume_the_private_session_and_ordinary_calls_skip_the_api(
    env, monkeypatch
):
    api = MaterialAPI(env, monkeypatch)
    async with GatewayServer(env.services(env.settings(calendar_api_url=BASE_URL))) as gw:
        # Both accounts have workspace access. The calendar call belongs to its starting account.
        profile = uuid7()
        monkeypatch.setattr(
            gw.manager, "as_profile", AsyncMock(return_value=Principal(profile, "Team", None))
        )
        workspace = f"{gw.url}?profile={profile}"
        owner = ProtocolClient(workspace)
        await owner.start(calendar_material_id=str(MATERIAL))
        api.assert_bound(0, owner.session_id, env.user_a, "token-a", profile=profile)
        await owner.drop()
        other = ProtocolClient(workspace, token="token-b")
        other.session_id = owner.session_id
        await other.resume()
        assert await other.closed() == 4401
        assert len(api.calls) == 1
        other.url = gw.url
        await other.start()
        await question(other, "How do we prepare for tomorrow?")
        assert all(REFERENCE not in block.text for block in answer_requests(env)[-1].system)
        assert len(api.calls) == 1
        await other.send({"type": "session.end"})
        assert await other.closed() == 1000
