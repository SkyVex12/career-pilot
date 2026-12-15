"""The desktop diagnostic intake accepts only typed, explicitly submitted account data."""

import asyncio
import json
from typing import Any
from uuid import UUID, uuid4

import asyncpg
import pytest
from pydantic import SecretStr, ValidationError

from copilot_api.routes.support_reports import MAX_BODY_BYTES, DiagnosticReport
from copilot_api.testing import Api
from copilot_core.auth import Principal

PATH = "/v1/support/reports"
AUDIO = {
    "component": "audio",
    "code": "stream_start_failed",
    "at": "2026-12-09T01:02:03.123456789Z",
    "native_domain": "screencapturekit",
    "native_code": -3801,
    "mic_authorization": "granted",
    "screen_preflight": False,
}
UI = {
    "component": "ui",
    "code": "render_error",
    "at": "2026-12-09T01:02:04Z",
    "surface": "workspace",
    "line": 7,
    "column": 5,
    "exception_class": "TypeError",
}


def report() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "submission_id": str(uuid4()),
        "platform": "macos",
        "app_version": "0.0.0-ci",
        "os_version": "14.1.2",
        "signing": "ad_hoc",
        "arch": "aarch64",
        "events": [AUDIO, UI],
    }


@pytest.mark.parametrize(
    "overrides",
    [
        {"account_id": str(uuid4())},
        {"report_id": str(uuid4())},
        {"schema_version": True},
        {"app_version": "1.2.3-private-secret"},
        {"os_version": "/Users/private"},
        {"arch": "secret-hostname"},
        {"signing": "ABCDEF1234"},
        {"platform": "windows"},
        {"events": [AUDIO] * 33},
        *(
            {"events": [{**AUDIO, **override}]}
            for override in (
                {"message": "sensitive"},
                {"code": "private_token"},
                {"code": "usage_limit"},
                {"native_domain": "file:///private/path"},
                {"native_code": 2**31},
                {"native_code": True},
                {"at": 12345},
                {"at": "2026-12-09T01:02:04+08:00"},
                {"line": 20},
                {"screen_preflight": 0},
                {"mic_authorization": "private"},
            )
        ),
        *(
            {"events": [{**UI, **override}]}
            for override in (
                {"line": 0},
                {"column": 1000001},
                {"filename": "private/path"},
                {"exception_class": "PrivateClass"},
                {"mic_authorization": "denied"},
            )
        ),
    ],
)
def test_schema_rejects_unstructured_or_misplaced_fields(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        DiagnosticReport.model_validate_json(json.dumps(report() | overrides))


@pytest.mark.parametrize(
    "code",
    [
        "folder_denied",
        "folder_unavailable",
        "no_readable_text",
        "storage_unavailable",
        "scan_interrupted",
    ],
)
def test_project_diagnostics_accept_only_codes_without_a_folder_path(code: str) -> None:
    event = {"component": "project", "code": code, "at": "2026-12-09T01:02:03Z"}
    payload = report() | {"events": [event]}
    assert DiagnosticReport.model_validate_json(json.dumps(payload)).events[0].code == code
    with pytest.raises(ValidationError):
        DiagnosticReport.model_validate_json(
            json.dumps(payload | {"events": [event | {"path": "/private/project"}]})
        )


def test_agent_launch_rejection_accepts_only_the_fixed_code() -> None:
    event = {"component": "agent", "code": "launch_option_rejected", "at": "2026-12-09T01:02:03Z"}
    saved = DiagnosticReport.model_validate_json(json.dumps(report() | {"events": [event]}))
    assert saved.events[0].code == "launch_option_rejected"
    for extra in [{"stderr": "unknown option /private/project"}, {"component": "project"}]:
        with pytest.raises(ValidationError):
            DiagnosticReport.model_validate_json(json.dumps(report() | {"events": [event | extra]}))


def test_work_tool_policy_block_has_no_tool_identifiers_or_arguments() -> None:
    event = {"component": "agent", "code": "work_tool_policy_blocked", "at": "2026-12-09T01:02:03Z"}
    saved = DiagnosticReport.model_validate_json(json.dumps(report() | {"events": [event]}))
    assert saved.events[0].model_dump(exclude_none=True) == event
    for extra in (
        {"tool": "private tool"},
        {"server": "private server"},
        {"arguments": {}},
        {"message": "private question"},
    ):
        with pytest.raises(ValidationError):
            DiagnosticReport.model_validate_json(json.dumps(report() | {"events": [event | extra]}))


@pytest.mark.stack
async def test_authenticated_submission_and_staff_receipt(api: Api, monkeypatch) -> None:
    owner, auth = api.user()
    other, other_auth = api.user()
    body = report()
    assert (await api.client.post(PATH, json=body)).status_code == 401
    # Account settings and diagnostics are available independent of the selected workspace.
    shared = {**auth, "X-Copilot-Profile": str(other)}
    submitted = await api.client.post(PATH, headers=shared, json=body)
    assert submitted.status_code == 201, submitted.text
    [key] = submitted.json()
    assert key == "report_id"
    receipt = UUID(submitted.json()["report_id"])
    assert str(receipt) != body["submission_id"]
    replay = await api.client.post(PATH, headers=auth, json=body)
    assert replay.status_code == 200
    assert replay.json() == submitted.json()
    changed = await api.client.post(PATH, headers=auth, json=body | {"app_version": "2.0.0"})
    assert changed.status_code == 409
    separate = await api.client.post(PATH, headers=other_auth, json=body)
    assert separate.status_code == 201
    assert separate.json() != submitted.json()
    async with api.svc.tx(Principal(other, "", None)) as conn:
        assert (
            await conn.fetchval(
                "select count(*) from app.desktop_support_reports where report_id=$1", receipt
            )
            == 0
        )
        assert await conn.fetchval("select app.staff_desktop_support_report($1)", receipt) is None
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        async with api.svc.tx(Principal(other, "", None)) as conn:
            await conn.execute(
                "insert into app.desktop_support_reports(account_id,submission_id,schema_version,"
                "platform,app_version,events) values($1,$2,1,'macos','1.0.0',$3)",
                owner,
                uuid4(),
                [UI],
            )
    staff_token = "test-report-audit-token-at-least-32-characters"
    monkeypatch.setattr(api.svc.settings, "session_audit_token", SecretStr(staff_token))
    url = f"/v1/admin/session-audit/support-reports/{receipt}"
    assert (await api.client.get(url, headers=other_auth)).status_code == 401
    assert (await api.client.get(url, headers=auth)).status_code == 401
    staff = {"Authorization": f"Bearer {staff_token}"}
    inspected = await api.client.get(url, headers=staff)
    assert inspected.status_code == 200, inspected.text
    assert inspected.headers["cache-control"] == "private, no-store"
    info = inspected.json()
    assert "submission_id" not in info
    assert info["account_id"] == str(owner)
    assert [e["code"] for e in info["events"]] == ["stream_start_failed", "render_error"]
    assert info["events"][0]["at"] == AUDIO["at"]
    assert info["os_version"] == "14.1.2"
    assert info["signing"] == "ad_hoc"
    await api.admin.execute(
        "update app.desktop_support_reports set received_at=now()-interval '30 days' "
        "where report_id=$1",
        receipt,
    )
    assert (await api.client.get(url, headers=staff)).status_code == 404
    async with api.admin.transaction():
        await api.admin.execute("delete from app.workspaces where id=$1", owner)
        await api.admin.execute("delete from app.accounts where id=$1", owner)
    assert not await api.admin.fetchval(
        "select 1 from app.desktop_support_reports where report_id=$1", receipt
    )


@pytest.mark.stack
async def test_explicit_report_after_restart_accepts_a_panic_marker(api: Api) -> None:
    _, auth = api.user()
    panic = {"component": "runtime", "code": "panic", "at": "2026-12-09T00:00:00Z"}
    reply = await api.client.post(PATH, headers=auth, json=report() | {"events": [panic]})
    assert reply.status_code == 201, reply.text


@pytest.mark.stack
async def test_explicit_report_after_upgrade_can_send_an_empty_journal(api: Api) -> None:
    _, auth = api.user()
    reply = await api.client.post(PATH, headers=auth, json=report() | {"events": []})
    assert reply.status_code == 201, reply.text


@pytest.mark.stack
async def test_rolling_limit_allows_replays_and_other_accounts(api: Api) -> None:
    owner, auth = api.user()
    _, other = api.user()
    first = report()
    assert (await api.client.post(PATH, headers=auth, json=first)).status_code == 201
    replays = await asyncio.gather(
        *(api.client.post(PATH, headers=auth, json=first) for _ in range(4))
    )
    assert all(r.status_code == 200 for r in replays)
    assert len({r.json()["report_id"] for r in replays}) == 1
    replies = await asyncio.gather(
        *(api.client.post(PATH, headers=auth, json=report()) for _ in range(6))
    )
    assert sorted(r.status_code for r in replies) == [201] * 4 + [429] * 2
    assert all(1 <= int(r.headers["retry-after"]) <= 3600 for r in replies if r.status_code == 429)
    assert (await api.client.post(PATH, headers=auth, json=first)).status_code == 200
    assert (await api.client.post(PATH, headers=other, json=first)).status_code == 201
    await api.admin.execute(
        "update app.desktop_support_reports set received_at=now()-interval '61 minutes' "
        "where account_id=$1",
        owner,
    )
    assert (await api.client.post(PATH, headers=auth, json=report())).status_code == 201


@pytest.mark.stack
async def test_size_limit_streams_and_discards_private_input(api: Api, caplog) -> None:
    owner, auth = api.user()
    private = "/Users/private-usertest/meeting.txt"
    invalid = await api.client.post(PATH, headers=auth, json=report() | {"raw": private})
    assert invalid.status_code == 422
    assert private not in invalid.text
    assert private not in caplog.text
    panic = {"component": "runtime", "code": "panic", "at": "2026-12-09T00:00:00Z"}
    for extra in ({"message": private}, {"backtrace": [private]}):
        noisy = await api.client.post(
            PATH, headers=auth, json=report() | {"events": [panic | extra]}
        )
        assert noisy.status_code == 422
        assert private not in noisy.text
    assert (
        await api.client.post(PATH, headers=auth, content=b"x" * (MAX_BODY_BYTES + 1))
    ).status_code == 413

    async def chunks():
        yield b" " * (MAX_BODY_BYTES - 1)
        yield b"{}"

    chunked = await api.client.post(PATH, headers=auth, content=chunks())
    assert chunked.status_code == 413
    assert not await api.admin.fetchval(
        "select 1 from app.desktop_support_reports where account_id=$1", owner
    )


@pytest.mark.stack
async def test_staff_report_search_is_scoped_paginated_and_retained(api: Api, monkeypatch) -> None:
    from copilot_api.routes import session_audit

    owner, auth = api.user()
    _, other_auth = api.user()
    url = "/v1/admin/session-audit/support-reports"
    token = "test-diagnostics-search-token-at-least-32-characters"
    monkeypatch.setattr(api.svc.settings, "session_audit_token", SecretStr(token))
    staff = {"Authorization": f"Bearer {token}"}
    for headers in ({}, auth, other_auth):
        assert (await api.client.get(url, headers=headers)).status_code == 401
    async with api.svc.tx(Principal(owner, "", None)) as conn:
        assert not await conn.fetch(
            "select * from app.staff_desktop_support_reports(null,null,null,'',null,null,41)"
        )

    async def submit(headers, **kwargs):
        reply = await api.client.post(PATH, headers=headers, json=report() | kwargs)
        assert reply.status_code == 201, reply.text
        return reply.json()["report_id"]

    first = await submit(auth)
    second = await submit(auth, events=[], app_version="4.5.6-rc.1")
    third = await submit(other_auth, platform="windows", os_version=None, signing=None, events=[UI])
    await api.admin.execute(
        "update app.desktop_support_reports set received_at=now() where account_id=$1", owner
    )

    async def search(**params):
        response = await api.client.get(url, params=params, headers=staff)
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "private, no-store"
        return response.json()

    assert {first, second, third} <= {item["report_id"] for item in (await search())["items"]}
    result = await search(q=first.upper())
    [row] = result["items"]
    assert set(row) == {
        "report_id",
        "account_id",
        "received_at",
        "platform",
        "app_version",
        "event_count",
        "component",
        "code",
    }
    assert (row["account_id"], row["event_count"], row["code"]) == (str(owner), 2, "render_error")
    assert (await search(q=third, platform="windows"))["items"][0]["report_id"] == third
    assert not (await search(q=third, platform="macos"))["items"]
    assert not (await search(q=third, accountId=str(owner)))["items"]
    for text in ("STREAM_START_FAILED", "stream start", "audio"):
        page = await search(q=text, accountId=str(owner), component="audio", platform="macos")
        [match] = page["items"]
        assert (match["report_id"], match["code"]) == (first, AUDIO["code"])
    assert not (await search(q="render error", accountId=str(owner), component="audio"))["items"]
    [empty] = (await search(q="4.5.6-rc", accountId=str(owner)))["items"]
    assert empty["report_id"] == second
    assert empty["event_count"] == 0
    assert empty["code"] is None
    assert empty["component"] is None
    for params in ({"component": "other"}, {"platform": "other"}, {"q": "x" * 121}):
        assert (await api.client.get(url, headers=staff, params=params)).status_code in (400, 422)

    monkeypatch.setattr(session_audit, "LIST_LIMIT", 1)
    page1 = await search(q=str(owner))
    cursor = page1["nextCursor"]
    assert cursor
    for changed in (
        {"q": "else"},
        {"q": str(owner), "platform": "macos"},
        {"accountId": str(owner)},
    ):
        response = await api.client.get(url, headers=staff, params={**changed, "cursor": cursor})
        assert response.status_code == 400
    page2 = await search(q=str(owner), cursor=cursor)
    assert [p["items"][0]["report_id"] for p in (page1, page2)] == sorted(
        [first, second], reverse=True
    )
    assert page2["nextCursor"] is None
    await api.admin.execute(
        "update app.desktop_support_reports set received_at=now()-interval '30 days' "
        "where account_id=$1",
        owner,
    )
    assert (await search(accountId=str(owner))) == {"items": [], "nextCursor": None}
