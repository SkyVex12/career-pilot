from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Response
from pydantic import SecretStr

from copilot_api.routes import session_audit as audit
from copilot_core.crypto import DevKeyProvider, seal


async def test_audit_credential_and_pagination_scope():
    token = "test-session-audit-read-token-at-least-32-characters"
    svc = Mock()
    svc.settings.session_audit_token = SecretStr(token)
    for value in (None, "Bearer ordinary-user-token", "Bearer minute-admin-token"):
        with pytest.raises(HTTPException) as denied:
            await audit.require_audit(svc, Response(), value)
        assert denied.value.status_code == 401
    response = Response()
    await audit.require_audit(svc, response, "Bearer " + token)
    assert response.headers["cache-control"] == "private, no-store"
    svc.settings.session_audit_token = None
    with pytest.raises(HTTPException) as disabled:
        await audit.require_audit(svc, Response(), None)
    assert disabled.value.status_code == 503
    session_id, moment = uuid4(), datetime.now(UTC)
    page = audit._cursor("selection", moment, str(session_id))
    assert audit._position(page, "selection", uuid_key=True) == (moment, session_id)
    for cursor, scope in [(page, "other"), ("???", "selection")]:
        with pytest.raises(HTTPException) as invalid:
            audit._position(cursor, scope, uuid_key=True)
        assert invalid.value.status_code == 400


async def test_replay_uses_workspace_key_and_identifies_unreadable_and_opted_out_text():
    workspace, session_id = uuid4(), uuid4()
    provider = DevKeyProvider(bytes(32))
    dek, wrapped = await provider.generate_data_key(workspace)
    svc = Mock()
    svc.crypto.provider = SimpleNamespace(
        decrypt_data_key=AsyncMock(wraps=provider.decrypt_data_key)
    )
    row_id = f"{session_id}:me:12"
    row = dict(
        label="User",
        kind="user",
        metadata="",
        event_id="speech:me:12",
        event_time=datetime.now(UTC),
        source_table="transcript_segments",
        row_id=row_id,
        wrapped_key=wrapped,
        ciphertext=seal(dek, "transcript_segments", row_id, "My response"),
    )
    page_keys = {}
    assert (await audit._event(svc, row, workspace, True, page_keys))["text"] == "My response"
    assert (await audit._event(svc, row, workspace, True, page_keys))["kind"] == "user"
    assert svc.crypto.provider.decrypt_data_key.await_count == 1
    assert (await audit._event(svc, row, workspace, False, {}))[
        "text"
    ] == "Transcript storage was off."
    assert svc.crypto.provider.decrypt_data_key.await_count == 1
    assert (await audit._event(svc, {**row, "wrapped_key": None}, workspace, True, {}))[
        "kind"
    ] == "error"
    assert (await audit._event(svc, {**row, "row_id": "wrong row"}, workspace, True, {}))[
        "kind"
    ] == "error"


def test_legacy_creator_is_unknown_and_storage_flag_is_explicit():
    result = audit._summary(
        dict(
            session_id=uuid4(),
            account_id=None,
            account_name=None,
            account_email=None,
            started_at=datetime.now(UTC),
            ended_at=None,
            status="open",
            has_errors=False,
            store_transcript=False,
        )
    )
    assert result["accountId"] is None
    assert result["historyAvailability"] == "disabled"


@pytest.mark.stack
async def test_staff_replay_uses_real_storage_and_filters(api, monkeypatch):
    token = "new-test-session-audit-read-token-at-least-32"
    monkeypatch.setattr(api.svc.settings, "session_audit_token", SecretStr(token))
    headers = {"Authorization": "Bearer " + token}
    creator, user_headers = api.user("Audit fixture creator")
    payer, payer_headers = api.user("Audit fixture payer")
    for ordinary in (user_headers, payer_headers):
        assert (await api.client.get("/v1/usage/totals", headers=ordinary)).status_code == 200
        assert (
            await api.client.get("/v1/admin/session-audit", headers=ordinary)
        ).status_code == 401

    retained, disabled, private, expired, legacy = [uuid4() for _ in range(5)]
    for sid in (retained, disabled, private, expired, legacy):
        await api.admin.execute(
            "insert into app.sessions(id,user_id,created_by_account_id,payer_account_id,mode,"
            "store_transcript,started_at,private_context_account_id,admission_state)"
            " values($1,$2,$3,$4,'interview',$5,now(),$6,'ended')",
            sid,
            creator,
            None if sid == legacy else creator,
            payer,
            sid != disabled,
            creator if sid == private else None,
        )
    await api.admin.execute(
        "update app.sessions set expires_at=now()-interval '1 hour' where id=$1", expired
    )
    for sid in (retained, disabled, private, expired):
        for n in range(35 if sid == retained else 1):
            row = f"{sid}:me:{n}"
            ciphertext, version = await api.svc.crypto.encrypt(
                api.admin, creator, "transcript_segments", row, f"Response {n}"
            )
            await api.admin.execute(
                "insert into app.transcript_segments(session_id,"
                "user_id,channel,seg_id,start_ms,end_ms,"
                "text_enc,key_version) values($1,$2,'me',$3,$4,$4+10,$5,$6)",
                sid,
                creator,
                n,
                n * 100,
                ciphertext,
                version,
            )
    for sid in (retained, disabled, private, expired):
        for kind, body in (
            ("feedback", "Saved coaching feedback"),
            ("follow_up_email", "Old draft"),
        ):
            output_id = uuid4()
            encrypted, version = await api.svc.crypto.encrypt(
                api.admin, creator, "session_outputs", str(output_id), body
            )
            await api.admin.execute(
                "insert into app.session_outputs(id,session_id,"
                "user_id,kind,created_at,content_enc,key_version)"
                " values($1,$2,$3,$4,now()+interval '1 minute',$5,$6)",
                output_id, sid, creator, kind, encrypted, version,
            )  # fmt: skip
    live_private = uuid4()
    await api.admin.execute(
        "insert into app.sessions(id,user_id,created_by_account_id,"
        "mode,store_transcript,started_at)"
        " values($1,$2,$2,'meeting',true,now())",
        live_private,
        creator,
    )
    from copilot_core import keys

    await api.svc.valkey.hset(
        keys.sess_state(live_private), "private_context_account_id", str(creator)
    )
    path = "/v1/admin/session-audit"
    listing = await api.client.get(path, params={"accountId": str(creator)}, headers=headers)
    assert listing.status_code == 200, listing.text
    assert {s["sessionId"] for s in listing.json()["sessions"]} == {str(retained), str(disabled)}
    for hidden, actor in (
        (private, creator),
        (live_private, creator),
        (expired, creator),
        (retained, payer),
    ):
        result = await api.client.get(
            f"{path}/{hidden}", params={"accountId": str(actor)}, headers=headers
        )
        assert result.status_code == 404
    older = await api.client.get(f"{path}/{legacy}", headers=headers)
    assert older.status_code == 200
    assert older.json()["session"]["accountId"] is None
    opted_out = await api.client.get(
        f"{path}/{disabled}", params={"accountId": str(creator)}, headers=headers
    )
    assert opted_out.json()["session"]["historyAvailability"] == "disabled"
    assert not opted_out.json()["events"]

    events = []
    params = {"accountId": str(creator)}
    while True:
        page = await api.client.get(f"{path}/{retained}", params=params, headers=headers)
        assert page.status_code == 200, page.text
        data = page.json()
        events.extend(data["events"])
        if not data["nextCursor"]:
            break
        params["cursor"] = data["nextCursor"]
    assert [(e["kind"], e["text"]) for e in events[:-1]] == [
        ("user", f"Response {n}") for n in range(35)
    ]
    assert events[-1]["label"] == "Coaching feedback"
    assert events[-1]["text"] == "Saved coaching feedback"
