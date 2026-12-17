"""The desktop bridge preserves the visitor protocol and only forwards authenticated ownership."""

import json
from collections.abc import Callable
from functools import partial
from types import SimpleNamespace
from uuid import uuid4

import httpx2
import pytest
from fastapi import FastAPI, HTTPException
from pydantic import SecretStr, ValidationError

from copilot_api import support_chat as chat
from copilot_api.deps import current_account, current_user, services
from copilot_api.routes.support import router
from copilot_api.testing import api_settings

TOKEN = "separate-server-credential-for-the-chat-only"
ORIGIN = "https://hubruby.example.test"
WEBSITE = "https://website.example.test"
WEBSITE_TOKEN = "separate-legacy-website-chat-credential"
PREFIX = "/v1/xruby/coruby/support"


def configure(
    monkeypatch: pytest.MonkeyPatch,
    handler: Callable[[httpx2.Request], httpx2.Response],
    *,
    direct: bool = True,
):
    account, profile = uuid4(), uuid4()
    settings = api_settings(
        hubruby_support_chat_origin=ORIGIN if direct else "",
        hubruby_support_chat_token=SecretStr(TOKEN),
        xruby_support_chat_origin=WEBSITE,
        xruby_coruby_support_chat_token=SecretStr(WEBSITE_TOKEN),
    )
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[services] = lambda: SimpleNamespace(settings=settings)
    app.dependency_overrides[current_account] = lambda: SimpleNamespace(user_id=account)
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(user_id=profile)
    monkeypatch.setattr(
        chat, "AsyncClient", partial(httpx2.AsyncClient, transport=httpx2.MockTransport(handler))
    )
    return (
        httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test"),
        account,
        profile,
        app,
    )


async def test_messages_carry_server_knowledge_and_stable_retry_id_and_hide_server_metadata(
    monkeypatch,
):
    calls = []
    thread = str(uuid4())
    turn = {
        "requestId": str(uuid4()),
        "text": "How do I start a session?",
        "conversationId": thread,
    }
    answer = {
        "conversationId": thread,
        "messages": [
            {
                "id": turn["requestId"] + "-user",
                "role": "user",
                "text": turn["text"],
                "createdAt": "2026-12-09T18:00:00.000Z",
            },
            {
                "id": turn["requestId"] + "-assistant",
                "role": "assistant",
                "text": "Open Session.",
                "createdAt": "2026-12-09T18:00:00.000Z",
                "sources": [{"id": "session-setup", "title": "Session setup and audio"}],
            },
        ],
        "handoff": "bot",
        "private": "do not forward",
    }

    def website(req):
        calls.append(req)
        if req.headers["accept"] == chat.NDJSON:
            return httpx2.Response(
                200,
                content=chat.frame({"type": "delta", "text": "Open Session."})
                + chat.frame({"type": "done", **answer}),
                headers={"Content-Type": chat.NDJSON},
            )
        return httpx2.Response(200, json=answer, headers={"Set-Cookie": "private=website"})

    client, account, profile, _ = configure(monkeypatch, website)
    async with client:
        for accept in ("application/json", chat.NDJSON):
            res = await client.post(
                "/support/messages",
                json=turn,
                headers={
                    "Accept": accept,
                    "Authorization": "Bearer renderer-input",
                    "X-CoRuby-Account-ID": str(uuid4()),
                    "X-CoRuby-Profile-ID": str(uuid4()),
                    "Cookie": "from=renderer",
                },
            )
            assert res.status_code == 200, res.text
            assert res.headers["cache-control"] == "private, no-store"
            assert "set-cookie" not in res.headers
            expected = {k: v for k, v in answer.items() if k != "private"}
            if accept == chat.NDJSON:
                assert [json.loads(line) for line in res.text.splitlines()] == [
                    {"type": "delta", "text": "Open Session."},
                    {"type": "done", **expected},
                ]
            else:
                assert res.json() == expected
        assert (
            await client.post("/support/messages", json={**turn, "desktopHelp": {"sources": []}})
        ).status_code == 422
    assert len(calls) == 2
    for req in calls:
        assert str(req.url) == ORIGIN + PREFIX + "/messages"
        assert req.headers["authorization"] == "Bearer " + TOKEN
        assert req.headers["x-coruby-account-id"] == str(account)
        assert req.headers["x-coruby-profile-id"] == str(profile)
        assert "cookie" not in req.headers
        sent = json.loads(req.content)
        assert sent["requestId"] == turn["requestId"]
        assert sent["page"] == "/coruby/desktop"
        help = sent["desktopHelp"]
        assert help["suggestedAnswer"]
        assert help["suggestedSourceId"] == "session-setup"
        assert help["suggestedSourceId"] in {s["id"] for s in help["sources"]}


@pytest.mark.parametrize("streaming", [False, True])
async def test_staff_history_presence_images_and_streamed_reply(monkeypatch, streaming):
    thread, image = str(uuid4()), str(uuid4())
    staff = {"id": str(uuid4()), "role": "staff", "authorName": "Test Support", "text": "I joined."}
    state = {"conversationId": thread, "handoff": "active", "messages": [staff]}
    history = {**state, "tickets": [], "nextCursor": None, "staffTyping": "Test Support"}
    presence = {"handoff": "active", "staffTyping": "Test Support", "updatedAt": None}

    def website(req):
        endpoint = req.url.path.removeprefix(PREFIX)
        if endpoint == "/session":
            assert dict(req.url.params) == {"conversationId": thread, "cursor": "older"}
            return httpx2.Response(200, json=history)
        if endpoint == "/typing":
            if req.method == "GET":
                assert req.url.params["conversationId"] == thread
                return httpx2.Response(200, json=presence)
            assert json.loads(req.content) == {"conversationId": thread, "typing": True}
            return httpx2.Response(200, json={"ok": True})
        if endpoint == "/image":
            assert req.url.params["id"] == image
            return httpx2.Response(200, content=b"image", headers={"Content-Type": "image/webp"})
        assert endpoint == "/messages"
        assert req.headers["accept"] == chat.NDJSON
        if not streaming:
            return httpx2.Response(200, json=state)
        data = b"".join(
            chat.frame(e)
            for e in [
                {"type": "status", "text": "Sendingâ€¦"},
                {"type": "delta", "text": "Done."},
                {"type": "done", **state, "private": True},
            ]
        )
        return httpx2.Response(200, content=data, headers={"Content-Type": chat.NDJSON})

    client, _, _, _ = configure(monkeypatch, website)
    params = {"conversationId": thread}
    async with client:
        assert (
            await client.get("/support/session", params={**params, "cursor": "older"})
        ).json() == history
        assert (await client.get("/support/typing", params=params)).json() == presence
        assert (await client.post("/support/typing", json={**params, "typing": True})).json() == {
            "ok": True
        }
        assert (await client.get("/support/image", params={"id": image})).json() == {
            "dataUrl": "data:image/webp;base64,aW1hZ2U="
        }
        res = await client.post(
            "/support/messages",
            headers={"Accept": chat.NDJSON},
            json={**params, "text": "Hello", "requestId": str(uuid4())},
        )
        frames = [json.loads(line) for line in res.text.splitlines()]
        assert res.status_code == 200
        assert res.headers["content-type"].startswith(chat.NDJSON)
        assert [e["type"] for e in frames] == (
            ["status", "delta", "done"] if streaming else ["done"]
        )
        assert frames[-1] == {"type": "done", **state}


async def test_scope_rejection_service_failure_and_invalid_ids(monkeypatch):
    calls = []

    def website(req):
        calls.append(req)
        return httpx2.Response(401, json={"error": "sensitive upstream diagnostics"})

    client, _, _, app = configure(monkeypatch, website)
    async with client:
        assert (
            await client.get("/support/session", params={"conversationId": "someone-else"})
        ).status_code == 422
        assert not calls
        reply = await client.get("/support/conversations")
        assert reply.status_code == 503
        assert "sensitive" not in reply.text

        def denied():
            raise HTTPException(404, "Unknown profile")

        app.dependency_overrides[current_user] = denied
        assert (await client.get("/support/session")).status_code == 404
        assert len(calls) == 1
        assert str(calls[0].url) == ORIGIN + PREFIX + "/conversations"


@pytest.mark.parametrize("field", ["detail", "error"])
async def test_retryable_errors_preserve_the_public_explanation(monkeypatch, field):
    def upstream(req):
        return httpx2.Response(409, json={field: "A reply is already in progress."})

    client, _, _, _ = configure(monkeypatch, upstream)
    async with client:
        response = await client.post(
            "/support/messages", json={"requestId": str(uuid4()), "text": "Hi"}
        )
    assert response.status_code == 409
    assert response.json()["detail"] == "A reply is already in progress."


async def test_existing_website_configuration_keeps_its_protocol(monkeypatch):
    def website(req):
        assert str(req.url) == WEBSITE + "/api/xruby/coruby/support/greeting"
        assert req.headers["authorization"] == "Bearer " + WEBSITE_TOKEN
        return httpx2.Response(200, json={"hasChatted": False})

    client, _, _, _ = configure(monkeypatch, website, direct=False)
    async with client:
        assert (await client.get("/support/greeting")).json() == {"hasChatted": False}


def test_chat_origin_requires_tls_except_on_loopback_and_credentials_are_distinct():
    with pytest.raises(ValidationError):
        api_settings(xruby_support_chat_origin="http://website.example.test/path")
    with pytest.raises(ValidationError):
        api_settings(hubruby_support_chat_origin="http://hubruby.example.test")
    settings = api_settings(
        hubruby_support_chat_origin=ORIGIN,
        xruby_support_reply_token=SecretStr(TOKEN),
        xruby_support_chat_origin=WEBSITE,
        xruby_coruby_support_chat_token=SecretStr(WEBSITE_TOKEN),
    )
    with pytest.raises(HTTPException) as failure:
        chat.ChatBridge(settings, uuid4(), uuid4())
    assert failure.value.status_code == 503
