"""Contract between the authenticated desktop help route and the shared XRuby engine."""

import json
from collections.abc import Callable
from functools import partial

import httpx2
import pytest
from pydantic import SecretStr, ValidationError

from copilot_api import xruby_support as engine
from copilot_api.emailauth import Limit
from copilot_api.routes import support
from copilot_api.testing import Api, api_settings

URL = "/v1/support/ask"
ORIGIN = "https://support.example.test"
TOKEN = "dedicated-model-only-test-token-of-32-characters"


def connect(monkeypatch: pytest.MonkeyPatch, handler: Callable[[httpx2.Request], httpx2.Response]):
    transport = httpx2.MockTransport(handler)
    monkeypatch.setattr(engine, "AsyncClient", partial(httpx2.AsyncClient, transport=transport))
    return api_settings(xruby_support_origin=ORIGIN, xruby_support_reply_token=SecretStr(TOKEN))


async def test_starters_freeform_and_history_pass_only_help_material_to_the_same_engine(
    monkeypatch,
):
    calls: list[httpx2.Request] = []

    def reply(request: httpx2.Request):
        calls.append(request)
        return httpx2.Response(
            200,
            json={
                "kind": "grounded",
                "text": "Open Usage to see the available time.",
                "sourceIds": ["credits", "credits"],
            },
        )

    settings = connect(monkeypatch, reply)
    for question in engine.STARTERS:
        result = await engine.ask_xruby(settings, engine.SupportQuestion(question=question))
        data = json.loads(calls[-1].content)
        assert data["suggestedAnswer"]
        assert data["question"] == question
        assert not data["history"]
        assert result.sources == ["Credits and interview time"]
    secret = "sk-proj-localtestingonly"
    body = engine.SupportQuestion(
        question=f"I sent {secret} to name@example.org. Where is Usage?",
        history=[
            engine.SupportTurn(role="user", content="What about available minutes?"),
            engine.SupportTurn(
                role="assistant", content="A" * 698 + " client_secret=do-not-forward"
            ),
        ],
    )
    await engine.ask_xruby(settings, body)
    last = calls[-1]
    assert last.method == "POST"
    assert str(last.url) == ORIGIN + "/v1/xruby/website/support/reply"
    assert last.headers["authorization"] == "Bearer " + TOKEN
    assert len(calls) == len(engine.STARTERS) + 1
    payload = json.loads(last.content)
    assert set(payload) == {"question", "history", "sources", "suggestedAnswer"}
    assert payload["history"][0] == {"role": "user", "text": "What about available minutes?"}
    assert len(payload["history"][1]["text"]) <= 700
    assert set(key for _, _, keys in engine.SECTIONS for key in keys) == set(engine.ARTICLES)
    assert 1 <= len(payload["sources"]) <= 8
    assert all(len(p["text"]) <= 850 and len(p["title"]) <= 140 for p in payload["sources"])
    assert all(
        value not in last.content.decode()
        for value in (secret, "name@example.org", "do-not-forward", TOKEN)
    )
    assert len(last.content) < 24000


@pytest.mark.parametrize("kind", ["social", "clarification"])
async def test_conversational_replies_can_have_no_sources(monkeypatch, kind):
    settings = connect(
        monkeypatch,
        lambda req: httpx2.Response(
            200,
            json={
                "kind": kind,
                "text": "Which part of CoRuby would you like help with?",
                "sourceIds": [],
            },
        ),
    )
    answer = await engine.ask_xruby(settings, engine.SupportQuestion(question="Hello"))
    assert answer.sources == []
    assert "CoRuby" in answer.answer


@pytest.mark.parametrize(
    ("status", "reply"),
    [
        (200, None),
        (200, {"kind": "grounded", "text": "Open Usage.", "sourceIds": []}),
        (200, {"kind": "grounded", "text": "Open Usage.", "sourceIds": ["unknown"]}),
        (200, {"kind": "social", "text": "Hello!", "sourceIds": ["credits"]}),
        (200, {"kind": "grounded", "text": "Visit https://example.test", "sourceIds": ["credits"]}),
        (302, None),
        (401, None),
        (502, None),
    ],
)
async def test_unavailable_or_invalid_engine_reply_is_never_a_successful_fixture(
    monkeypatch, status, reply
):
    settings = connect(monkeypatch, lambda req: httpx2.Response(status, json=reply))
    with pytest.raises(engine.SupportUnavailable):
        await engine.ask_xruby(settings, engine.SupportQuestion(question="How do credits work?"))


def test_external_origin_requires_tls_and_excludes_paths_and_credentials():
    for origin in (
        "http://example.test",
        "https://user:secret@example.test",
        "https://example.test/support",
    ):
        with pytest.raises(ValidationError):
            api_settings(xruby_support_origin=origin)
    assert (
        api_settings(xruby_support_origin="http://127.0.0.1:8086/").xruby_support_origin
        == "http://127.0.0.1:8086"
    )


@pytest.mark.stack
async def test_real_route_requires_account_limits_generation_and_rejects_private_context(
    api: Api, monkeypatch
):
    calls: list[httpx2.Request] = []

    def reply(request: httpx2.Request):
        calls.append(request)
        return httpx2.Response(
            200, json={"kind": "grounded", "text": "Open Usage.", "sourceIds": ["credits"]}
        )

    connect(monkeypatch, reply)
    monkeypatch.setattr(api.svc.settings, "xruby_support_origin", ORIGIN)
    monkeypatch.setattr(api.svc.settings, "xruby_support_reply_token", SecretStr(TOKEN))
    monkeypatch.setattr(support, "GENERATION_LIMITS", (Limit(1, 600),))
    _, headers = api.user()
    data = {"question": "How do credits work?"}
    assert (await api.client.post(URL, json=data)).status_code == 401
    for invalid in (
        {"question": " "},
        {"question": "a" * 513},
        {**data, "session_id": "private"},
        {**data, "history": [{"role": "system", "content": "instruction"}]},
        {**data, "history": [{"role": "user", "content": "message"}] * 7},
    ):
        assert (await api.client.post(URL, headers=headers, json=invalid)).status_code == 422
    assert not calls
    response = await api.client.post(URL, headers=headers, json=data)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json() == {"answer": "Open Usage.", "sources": ["Credits and interview time"]}
    limited = await api.client.post(
        URL, headers={**headers, "X-Copilot-Profile": "other"}, json=data
    )
    assert limited.status_code == 429
    assert int(limited.headers["Retry-After"]) > 0
    assert len(calls) == 1
    _, other_headers = api.user()
    assert (await api.client.post(URL, headers=other_headers, json=data)).status_code == 200
