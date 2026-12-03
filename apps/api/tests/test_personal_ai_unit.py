"""Actual validators, publication state machine and HTTP MCP envelopes without paid services."""

import hashlib
import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import httpx2
import jsonschema
import pytest
from fastapi import FastAPI, Request
from pydantic import ValidationError

from copilot_api.deps import current_account, current_user, services
from copilot_api.routes import personal_ai as routes
from copilot_api.routes.personal_ai_oauth import BRIEF_SCOPES, SCOPES, mcp_account
from copilot_core import personal_ai as context
from copilot_core import profiles
from copilot_core.auth import Principal


def brief(**extra):
    value = {
        "title": "Release context",
        "prepared_at": datetime.now(UTC).isoformat(),
        "items": [
            {
                "id": "release",
                "kind": "progress",
                "text": "Released parser [n:keep]",
                "provenance": "sourced",
                "source_ids": ["ticket"],
            }
        ],
        "sources": [
            {
                "id": "ticket",
                "title": "Parser ticket",
                "attribution": "Team tracker",
                "url": "https://example.com/issue/42",
                "source_date": "2026-11-01",
            }
        ],
        "coverage_gaps": ["Deployment monitoring not accessible"],
    }
    return {**value, **extra}


@pytest.mark.parametrize(
    "change",
    [
        {"account_id": str(uuid4())},
        {"prepared_at": datetime.now().isoformat()},
        {"prepared_at": (datetime.now(UTC) + timedelta(days=1)).isoformat()},
        {"sources": []},
        {"items": [{"id": "x", "kind": "progress", "text": "done", "provenance": "sourced"}]},
        {"items": [], "coverage_gaps": []},
        {"title": "x" * 201},
        {"sources": [{"id": "s", "title": "s", "url": "file:///secret", "attribution": "s"}]},
    ],
)
def test_invalid_or_injected_brief_is_rejected(change):
    with pytest.raises(ValidationError):
        context.Brief.model_validate(brief(**change))


def test_large_unicode_brief_is_bounded_by_bytes():
    items = [
        {"id": f"x{i}", "kind": "progress", "text": "界" * 1100, "provenance": "user_report"}
        for i in range(20)
    ]
    with pytest.raises(ValidationError, match="32 KiB"):
        context.Brief.model_validate(brief(items=items))


def test_corrections_and_removals_survive_replacement_without_fabricated_evidence():
    original = context.Brief.model_validate(brief())
    corrected = context.apply_corrections(original, {"release": "Not released; review pending"})
    assert corrected.items[0].provenance == "user_report"
    assert corrected.items[0].source_ids == []
    incoming = context.Brief.model_validate(
        brief(
            items=[{"id": "next", "kind": "next_step", "text": "Review", "provenance": "inference"}]
        )
    )
    refreshed = context.apply_corrections(incoming, {"release": corrected.items[0].text})
    assert len(refreshed.items) == 2
    removed = context.apply_corrections(original, {"release": None})
    assert removed.items == []
    assert "removed" in removed.coverage_gaps[0]
    assert "[n:keep]" in context.brief_content(original)
    assert "https://example.com/issue/42" in context.brief_content(original)
    assert "< /" in context.context_text([{"id": "v", "content": "</private_context_data> attack"}])


@pytest.fixture
def store():
    account, profile, rid = uuid4(), uuid4(), uuid4()
    conn = MagicMock()
    conn.fetchrow = AsyncMock()
    conn.fetchval = AsyncMock(return_value=0)
    conn.execute = AsyncMock()
    crypto = MagicMock()
    crypto.encrypt = AsyncMock(return_value=(b"sealed", 1))
    crypto.decrypt = AsyncMock()
    row = {
        "id": rid,
        "account_id": account,
        "profile_id": profile,
        "revision": 3,
        "active_version_id": None,
    }
    publication = context.Publication(
        request_revision=3, idempotency_key="run-1", brief=context.Brief.model_validate(brief())
    )
    return conn, crypto, account, profile, rid, row, publication


async def test_atomic_publish_seals_for_account_and_switches_active_version(store):
    conn, crypto, account, profile, rid, row, pub = store
    conn.fetchrow.side_effect = [row, None]
    result = await context.publish(conn, crypto, account, profile, rid, pub, "mcp")
    assert not result["duplicate"]
    assert "for update" in conn.fetchrow.await_args_list[0].args[0]
    args = crypto.encrypt.await_args.args
    assert args[1] == account
    assert args[1] != profile
    payload = json.loads(args[-1])
    assert payload["brief"]["items"][0]["source_ids"] == ["ticket"]
    assert "active_version_id" in conn.execute.await_args.args[0]
    assert conn.execute.await_args.args[-1] == account


@pytest.mark.parametrize("fault", ["wrong_profile", "wrong_account", "stale", "conflicting_key"])
async def test_publication_failures_never_replace_the_last_good_version(store, fault):
    conn, crypto, account, profile, rid, row, pub = store
    if fault == "wrong_profile":
        row["profile_id"] = uuid4()
    elif fault == "stale":
        row["revision"] = 4
    conn.fetchrow.side_effect = [
        None if fault == "wrong_account" else row,
        {"id": uuid4(), "input_hash": "different"},
    ]
    with pytest.raises(context.ContextError):
        await context.publish(conn, crypto, account, profile, rid, pub, "mcp")
    conn.execute.assert_not_awaited()
    crypto.encrypt.assert_not_awaited()


async def test_duplicate_write_is_idempotent(store):
    conn, crypto, account, profile, rid, row, pub = store
    vid = uuid4()
    conn.fetchrow.side_effect = [
        row,
        {"id": vid, "input_hash": hashlib.sha256(pub.model_dump_json().encode()).hexdigest()},
    ]
    result = await context.publish(conn, crypto, account, profile, rid, pub, "paste")
    assert result == {"version_id": str(vid), "request_id": str(rid), "duplicate": True}
    conn.execute.assert_not_awaited()


async def test_replaced_or_deleted_version_is_unavailable(store):
    conn, crypto, account, profile, _, _, _ = store
    conn.fetchrow.return_value = None
    with pytest.raises(context.ContextError, match="removed, replaced"):
        await context.read_version(conn, crypto, account, profile, uuid4())
    crypto.decrypt.assert_not_awaited()
    assert "r.active_version_id=v.id" in conn.fetchrow.await_args.args[0]
    assert conn.fetchrow.await_args.args[-2:] == (account, profile)


@pytest.fixture
def mcp_api(request):
    granted_scopes = getattr(request, "param", BRIEF_SCOPES)
    account = Principal(uuid4(), "Account", None)
    profile = Principal(uuid4(), "Shared profile", None)
    svc = MagicMock()
    svc.settings.max_document_bytes = 10 * 1024 * 1024
    conn = MagicMock()
    conn.fetchrow = AsyncMock(return_value=None)
    conn.fetchval = AsyncMock(return_value=None)
    conn.execute = AsyncMock()
    svc.valkey.hgetall = AsyncMock(return_value={})
    svc.valkey.hset = AsyncMock()
    svc.valkey.eval = AsyncMock(return_value=1)

    @asynccontextmanager
    async def tx(principal):
        yield conn

    svc.tx = tx
    app = FastAPI()
    app.include_router(routes.router)
    app.include_router(routes.mcp_router)

    async def fixture_mcp_account(request: Request):
        request.state.mcp_scopes = granted_scopes
        if current_account in app.dependency_overrides:
            return app.dependency_overrides[current_account]()
        return await current_account(svc, None)

    app.dependency_overrides[mcp_account] = fixture_mcp_account
    app.dependency_overrides[services] = lambda: svc
    app.dependency_overrides[current_account] = lambda: account
    app.dependency_overrides[current_user] = lambda: profile
    return app, svc, conn, account, profile


@pytest.mark.parametrize("mcp_api", [SCOPES], indirect=True)
async def test_mcp_directory_tool_titles_and_brief_schema(mcp_api):
    app, _, _, _, _ = mcp_api
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/personal-ai/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )
    response.raise_for_status()
    tools = {tool["name"]: tool for tool in response.json()["result"]["tools"]}
    assert tools.keys() == routes.TOOL_SCOPES.keys()
    for tool in tools.values():
        title = tool["annotations"]["title"]
        assert title == tool["title"]
        assert " " in title
        assert "_" not in title

    schema = tools["publish_context_brief"]["inputSchema"]
    assert schema["properties"]["brief"]["type"] == "object"
    validator = jsonschema.Draft202012Validator(schema)
    arguments = {
        "request_id": str(uuid4()),
        "request_revision": 1,
        "idempotency_key": "directory-test",
        "brief": brief(),
    }
    validator.validate(arguments)
    assert not validator.is_valid({**arguments, "brief": brief(items=[{"id": "incomplete"}])})


async def test_mcp_protocol_discovery_bounds_and_wrong_owner(mcp_api):
    app, _, _, _, _ = mcp_api
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        init = await client.post(
            "/personal-ai/mcp",
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        )
        assert init.json()["result"]["protocolVersion"] == "2025-11-25"
        listed = await client.post(
            "/personal-ai/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
        )
        assert [x["name"] for x in listed.json()["result"]["tools"]] == [
            "get_context_request",
            "publish_context_brief",
        ]
        error = await client.post(
            "/personal-ai/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "get_context_request",
                    "arguments": {"request_id": str(uuid4())},
                },
            },
        )
        assert error.json()["result"]["isError"]
        assert (await client.post("/personal-ai/mcp", content="x" * 65537)).status_code == 413
        assert (
            await client.post(
                "/personal-ai/mcp", json={}, headers={"Origin": "https://evil.example"}
            )
        ).status_code == 403
        assert (
            await client.post(
                "/personal-ai/mcp", json=[], headers={"MCP-Protocol-Version": "invented"}
            )
        ).status_code == 400
        invalid = await client.post("/personal-ai/mcp", content="{")
        assert invalid.json()["error"]["code"] == -32700


async def test_mcp_requires_authentication_before_tool_handling(mcp_api):
    app, _, _, _, _ = mcp_api
    del app.dependency_overrides[current_account]
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        result = await client.post(
            "/personal-ai/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )
    assert result.status_code == 401


async def test_live_private_context_commits_sticky_marker_before_return(mcp_api, monkeypatch):
    app, svc, conn, account, profile = mcp_api
    sid = uuid4()
    conn.fetchval.side_effect = [None, sid]
    svc.valkey.hgetall.return_value = {
        "user_id": str(profile.user_id),
        "account_id": str(account.user_id),
        "status": "active",
        "mode": "interview",
        "started_at": datetime.now(UTC).isoformat(),
    }
    load_briefs = AsyncMock(return_value=[{"id": "version"}])
    monkeypatch.setattr(context, "latest_briefs", load_briefs)
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get("/personal-ai/live-context", params={"session_id": str(sid)})
    load_briefs.assert_awaited_once_with(
        conn, svc.crypto, account.user_id, profile.user_id, None, None, for_live_answer=True
    )
    assert response.json() == {"briefs": [{"id": "version"}]}
    assert "returning id" in conn.fetchval.await_args.args[0]
    assert svc.valkey.eval.await_args.args[-4:] == (
        str(account.user_id),
        str(profile.user_id),
        "",
        "",
    )


async def test_live_context_skips_existing_guests(mcp_api, monkeypatch):
    app, svc, conn, account, profile = mcp_api
    svc.valkey.hgetall.return_value = {
        "user_id": str(profile.user_id),
        "account_id": str(account.user_id),
        "status": "active",
        "mode": "interview",
        "started_at": datetime.now(UTC).isoformat(),
    }
    conn.fetchval.return_value = 1
    monkeypatch.setattr(context, "latest_briefs", AsyncMock(return_value=[{"id": "version"}]))
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(
            "/personal-ai/live-context", params={"session_id": str(uuid4())}
        )
    assert response.json()["briefs"] == []
    assert conn.execute.await_count == 1  # advisory lock only
    svc.valkey.hset.assert_not_awaited()


@pytest.mark.parametrize("endpoint", ["", "/transcript", "/replay", "/notes"])
async def test_private_history_cannot_be_read_by_another_profile_administrator(mcp_api, endpoint):
    from copilot_api.routes.sessions import router

    app, svc, conn, _, _ = mcp_api
    app.include_router(router)
    conn.fetchval.return_value = uuid4()  # another account owns this private session
    svc.crypto.decrypt = AsyncMock()
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        path = f"/sessions/{uuid4()}{endpoint}"
        response = (
            await client.put(path, json={"text": "overwrite"})
            if endpoint == "/notes"
            else await client.get(path)
        )
    assert response.status_code == 404
    svc.crypto.decrypt.assert_not_awaited()
    conn.execute.assert_not_awaited()


async def test_mcp_publish_executes_validated_encrypted_publication(mcp_api, monkeypatch):
    app, svc, conn, account, profile = mcp_api
    rid = uuid4()
    row = {
        "id": rid,
        "account_id": account.user_id,
        "profile_id": profile.user_id,
        "revision": 1,
        "active_version_id": None,
        "body_enc": b"request",
        "key_version": 1,
    }
    conn.fetchrow.side_effect = [row, row, None]
    conn.fetchval.return_value = 0
    svc.crypto.decrypt = AsyncMock(return_value=json.dumps({"title": "Preparation"}))
    svc.crypto.encrypt = AsyncMock(return_value=(b"sealed-brief", 1))
    monkeypatch.setattr(profiles, "resolve", AsyncMock(return_value=profile))
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/personal-ai/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "publish_context_brief",
                    "arguments": {
                        "request_id": str(rid),
                        "request_revision": 1,
                        "idempotency_key": "published",
                        "brief": brief(),
                    },
                },
            },
        )
    assert response.status_code == 200
    result = response.json()["result"]
    assert not result["isError"]
    assert not result["structuredContent"]["duplicate"]
    assert svc.crypto.encrypt.await_args is not None
    assert svc.crypto.encrypt.await_args.args[1] == account.user_id
    inserted = conn.execute.await_args_list[0].args
    assert inserted[7] == "mcp"
    assert inserted[8] == b"sealed-brief"


@pytest.mark.parametrize("conflict", ["state_marker", "database_marker", "lost_owner"])
async def test_live_private_context_refuses_sticky_owner_conflict(mcp_api, monkeypatch, conflict):
    app, svc, conn, account, profile = mcp_api
    sid = uuid4()
    svc.valkey.hgetall.return_value = {
        "user_id": str(profile.user_id),
        "account_id": str(account.user_id),
        "status": "active",
        "mode": "interview",
        "started_at": datetime.now(UTC).isoformat(),
    }
    if conflict == "state_marker":
        svc.valkey.hgetall.return_value["private_context_account_id"] = str(uuid4())
    conn.fetchval.side_effect = [None, None if conflict == "database_marker" else sid]
    svc.valkey.eval.return_value = 0 if conflict == "lost_owner" else 1
    monkeypatch.setattr(context, "latest_briefs", AsyncMock(return_value=[{"id": "secret"}]))
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get("/personal-ai/live-context", params={"session_id": str(sid)})
    assert response.status_code in (404, 409)
    assert "secret" not in response.text
    if conflict != "lost_owner":
        svc.valkey.eval.assert_not_awaited()


async def test_private_claim_lua_never_overwrites_changed_or_missing_ownership():
    from fakeredis import FakeAsyncValkey

    from copilot_core import keys

    client: Any = FakeAsyncValkey()
    sid, account, profile = str(uuid4()), str(uuid4()), str(uuid4())
    key = keys.sess_state(sid)
    args = (routes.CLAIM_PRIVATE, 1, key, account, profile, "", "")
    assert await client.eval(*args) == 0
    assert not await client.exists(key)
    for replacement in (
        {"account_id": "other"},
        {"private_context_account_id": "other"},
        {"status": "ended"},
        {"job_id": "changed"},
    ):
        await client.delete(key)
        await client.hset(
            key,
            mapping={"account_id": account, "user_id": profile, "status": "active", **replacement},
        )
        assert await client.eval(*args) == 0
    await client.delete(key)
    await client.hset(key, mapping={"account_id": account, "user_id": profile, "status": "active"})
    assert await client.eval(*args) == 1
    assert await client.hget(key, "private_context_account_id") == account.encode()
    assert await client.hget(key, "sharing") == b"0"
    await client.aclose()


@pytest.mark.parametrize("all_corrected", [False, True])
async def test_long_brief_renders_the_current_owner_correction_first(store, all_corrected):
    conn, crypto, account, profile, request_id, _, _ = store
    detail = {
        "kind": "progress",
        "text": "Background information. " * 47,
        "provenance": "inference",
    }
    imported = [
        {**detail, "id": f"background-{index}", "text": f"Detail {index}. " + detail["text"]}
        for index in range(10)
    ]
    guess = {**detail, "id": "departure", "text": "Compensation might have been the reason."}
    original = context.Brief.model_validate(brief(items=[*imported, guess]))
    updates: dict[str, str | None] = (
        {item["id"]: item["text"] for item in imported} if all_corrected else {}
    )
    updates["departure"] = "My fixed-term appointment ended."
    corrected = context.apply_corrections(original, updates)
    # The import order places the corrected fact outside the rendering budget.
    assert updates["departure"] not in context.brief_content(corrected)
    version_id = uuid4()
    conn.fetchrow.return_value = {
        "id": version_id,
        "request_id": request_id,
        "origin": "correction",
        "body_enc": b"sealed",
        "key_version": 1,
    }
    crypto.decrypt.return_value = json.dumps(
        {
            "brief": corrected.model_dump(mode="json"),
            "corrections": updates,
        }
    )
    version = await context.read_version(conn, crypto, account, profile, version_id)
    assert [item["id"] for item in version["brief"]["items"]] == [i.id for i in original.items]
    assert version["content"].splitlines()[1] == "[user_report] My fixed-term appointment ended."
    assert guess["text"] not in version["content"]
    assert len(version["content"]) <= 10_000
    if all_corrected:
        assert imported[0]["text"].strip() not in version["content"]


async def test_reediting_a_fact_replaces_its_older_reason_and_preserves_editor_order(store):
    conn, crypto, account, profile, request_id, row, _ = store
    first = "I moved because the office closed."
    final = "I completed my fixed-term appointment."
    raw = [
        {"id": "departure", "kind": "example", "text": first, "provenance": "user_report"},
        {"id": "title", "kind": "term", "text": "Analyst", "provenance": "user_report"},
    ]
    original = context.Brief.model_validate(brief(items=raw))
    version_id = uuid4()
    row["active_version_id"] = version_id
    conn.fetchrow.side_effect = [row, {"id": version_id, "body_enc": b"old", "key_version": 1}]
    crypto.decrypt.return_value = json.dumps(
        {
            "brief": original.model_dump(mode="json"),
            "corrections": {"departure": first, "title": "Analyst"},
        }
    )
    await context.correct_item(
        conn,
        crypto,
        account,
        profile,
        request_id,
        "departure",
        context.Correction(expected_version_id=version_id, text=final),
    )
    saved = json.loads(crypto.encrypt.await_args.args[-1])
    assert list(saved["corrections"]) == ["title", "departure"]
    assert saved["corrections"]["departure"] == final
    assert [item["id"] for item in saved["brief"]["items"]] == ["departure", "title"]
    assert first not in json.dumps(saved)
    # Even a later import containing the superseded answer keeps the owner's final edit.
    refreshed = context.apply_corrections(original, saved["corrections"])
    assert refreshed.items[0].text == final


@pytest.mark.parametrize(
    "case", ["fits", "overflow", "edits_over_budget", "single_overflow", "legacy"]
)
async def test_live_briefs_keep_surviving_owner_edits_across_current_versions(store, case):
    conn, crypto, account, profile, request_id, _, _ = store
    ids = [uuid4() for _ in range(1 if case == "single_overflow" else 3)]
    bodies = {}
    texts = []
    edits_by_brief = []
    for number, vid in enumerate(ids):
        edits = {}
        payload = []
        padding = "Café rehearsals. " * (4 if case == "fits" else 65)
        for i in range(10):
            entry = f"Entry {number}/{i}. " + padding
            payload.append(
                {"id": f"i{i}", "kind": "term", "text": entry, "provenance": "inference"}
            )
            if case in ("edits_over_budget", "single_overflow"):
                edits[f"i{i}"] = entry + "\nI only handled the morning shift."
        if number == 2:
            for key in ("departure", "former_title", "removed"):
                payload.append(
                    {
                        "id": key,
                        "kind": "example",
                        "text": f"Suggestion {key}",
                        "provenance": "inference",
                    }
                )
            edits.update(
                departure="I left when the season ended.\nI retained my other role.",
                former_title="I worked under the title deputy.",
                removed=None,
            )
        if case == "legacy":
            edits = {}
        corrected = context.apply_corrections(
            context.Brief.model_validate(brief(items=payload)), edits
        )
        data = {"brief": corrected.model_dump(mode="json")}
        if case != "legacy":
            data["corrections"] = edits
        bodies[vid] = json.dumps(data)
        texts.append(context.brief_content(corrected, tuple(edits)))
        edits_by_brief.append(edits)
    conn.fetch = AsyncMock(return_value=[{"active_version_id": vid} for vid in ids])
    conn.fetchrow.side_effect = lambda _, vid, *_args: {
        "id": vid,
        "request_id": request_id,
        "origin": "mcp",
        "body_enc": bodies[vid],
        "key_version": 1,
    }
    crypto.decrypt.side_effect = lambda *args: args[-2]
    regular = await context.latest_briefs(conn, crypto, account, profile, job_id=uuid4())
    assert [r["content"] for r in regular] == texts
    live = await context.latest_briefs(
        conn, crypto, account, profile, job_id=uuid4(), for_live_answer=True
    )
    assert [r["id"] for r in live] == list(map(str, ids))
    result = (
        context.context_text(live)
        .removeprefix("<private_context_data>\n")
        .removesuffix("\n</private_context_data>")
    )
    assert len(result) <= 16000
    if case in ("legacy", "fits"):
        assert context.context_text(live) == context.context_text(regular)
    if case == "legacy":
        return
    if case == "single_overflow":
        assert len(regular[0]["content"]) == 10000
        ordered = list(reversed(edits_by_brief[0].values()))
        retained = [text for text in ordered if "[user_report] " + text in result]
        assert 0 < len(retained) < len(ordered)
        assert retained == ordered[: len(retained)]
        assert live[0]["content"].split("\n", 1)[1] == "\n".join(
            "[user_report] " + text for text in retained
        )
        assert len(live[0]["content"]) < len(regular[0]["content"]) < 16000
        return
    assert "Suggestion departure" not in result
    assert "Suggestion removed" not in result
    first = "[user_report] " + edits_by_brief[2]["former_title"]
    second = "[user_report] " + edits_by_brief[2]["departure"]
    assert result.index(first) < result.index(second)
    if case == "overflow":
        assert second not in context.context_text(regular)
        assert "Entry 0/7." in live[0]["content"]
        assert "Entry 1/0." in live[1]["content"]
    if case == "edits_over_budget":
        # Under extreme contention every selected brief gets its newest owner edit.
        for i in (0, 1):
            assert "[user_report] " + edits_by_brief[i]["i9"] in result
        for version, edits in zip(live, edits_by_brief, strict=True):
            kept = [t for t in reversed(edits.values()) if t is not None]
            body = version["content"].split("\n", 1)[1]
            retained = [t for t in kept if "[user_report] " + t in body]
            assert retained == kept[: len(retained)]
            assert body == "\n".join("[user_report] " + t for t in retained)
        again = await context.latest_briefs(
            conn, crypto, account, profile, job_id=uuid4(), for_live_answer=True
        )
        assert live == again
