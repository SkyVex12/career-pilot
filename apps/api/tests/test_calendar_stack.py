"""Real database/RLS/encryption lifecycle; requires the repository's local stack."""

import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx2
import pytest

from copilot_api.routes import ask, calendar
from copilot_api.testing import Api
from copilot_core import ask as core_ask
from copilot_core.calendars import ProviderConfig

pytestmark = pytest.mark.stack


async def test_concurrent_outlook_accounts_keep_independent_ask_sources(api: Api, monkeypatch):
    from copilot_core.auth import Principal

    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda provider: ProviderConfig(
            provider,
            "test-client",
            "test-secret",
            "https://example.test/v1/calendars/outlook/callback",
        ),
    )
    now = datetime.now(UTC)

    def graph(request):
        if request.url.path.endswith("/token"):
            code = parse_qs(request.content.decode())["code"][0]
            return httpx2.Response(
                200, json={"access_token": code, "refresh_token": code + "-refresh"}
            )
        owner = request.headers["Authorization"].removeprefix("Bearer ")
        if request.url.path.endswith("/calendars"):
            return httpx2.Response(
                200,
                json={
                    "value": [
                        {
                            "id": "default",
                            "name": "Calendar",
                            "isDefaultCalendar": True,
                            "owner": {"address": owner + "@example.test"},
                        }
                    ]
                },
            )
        assert request.url.path.endswith("/calendarView")
        return httpx2.Response(
            200,
            json={
                "value": [
                    {
                        "id": "same",
                        "subject": owner,
                        "start": {"dateTime": now.isoformat()},
                        "end": {"dateTime": (now + timedelta(hours=1)).isoformat()},
                    }
                ]
            },
        )

    monkeypatch.setattr(
        calendar, "provider_http", lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(graph))
    )
    uid, headers = api.user()
    assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    started = await asyncio.gather(
        *(
            api.client.post("/v1/calendars/outlook/connect?add_account=true", headers=headers)
            for _ in range(3)
        )
    )
    ids = [response.json()["connection_id"] for response in started]
    assert len(set(ids)) == 3
    for i, response in enumerate(started):
        state = parse_qs(urlsplit(response.json()["authorization_url"]).query)["state"][0]
        label = f"outlook-{i}"
        connected = await api.client.get(
            "/v1/calendars/outlook/callback", params={"state": state, "code": label}
        )
        assert connected.status_code == 200
        assert "Outlook Calendar" in connected.text
        params = {"connection_id": ids[i]}
        selected = await api.client.patch(
            "/v1/calendars/outlook/selection",
            params=params,
            headers=headers,
            json={"calendar_ids": ["default"]},
        )
        assert selected.status_code == 200
        sync = await api.client.post("/v1/calendars/outlook/sync", headers=headers, params=params)
        assert sync.status_code == 200, sync.text
    events = (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
    assert {e["account_label"] for e in events} == {f"outlook-{i}@example.test" for i in range(3)}
    owner = Principal(uid, "Owner", None)
    sources = await ask.calendar_sources(api.svc, owner, owner, core_ask.Scope())
    assert len(sources) == 3
    assert len({item["id"] for item in sources}) == 3


async def test_multiple_calendar_accounts_keep_events_and_settings_separate(api: Api, monkeypatch):
    for key, value in {
        "CLIENT_ID": "client",
        "CLIENT_SECRET": "test-secret",
        "REDIRECT_URI": "https://example.test/v1/calendars/google/callback",
    }.items():
        monkeypatch.setenv("COPILOT_CALENDAR_GOOGLE_" + key, value)
    start = datetime.now(UTC) + timedelta(minutes=5)

    def provider(request):
        if request.url.path == "/token":
            code = parse_qs(request.content.decode())["code"][0]
            return httpx2.Response(
                200, json={"access_token": code, "refresh_token": code + "-refresh"}
            )
        account = request.headers.get("Authorization", "").removeprefix("Bearer ")
        if request.url.path.endswith("calendarList"):
            return httpx2.Response(
                200,
                json={
                    "items": [
                        {"id": account + "@example.test", "summary": "Personal", "primary": True},
                        {"id": "shared", "summary": "Team meetings"},
                    ]
                },
            )
        if request.url.path.endswith("events"):
            return httpx2.Response(
                200,
                json={
                    "items": [
                        {
                            "id": "same",
                            "summary": account,
                            "start": {"dateTime": start.isoformat()},
                            "end": {"dateTime": (start + timedelta(hours=1)).isoformat()},
                        },
                        {
                            "id": "day",
                            "summary": "Offsite",
                            "start": {"date": "2026-12-04"},
                            "end": {"date": "2026-12-06"},
                        },
                    ]
                },
            )
        assert request.url.path == "/revoke"
        return httpx2.Response(200)

    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider)),
    )
    owner, headers = api.user()
    other_id, other_headers = api.user()
    ids = []
    for label in ("first", "second"):
        path = "/v1/calendars/google/connect"
        if ids:
            path += "?add_account=true"
        pending = await api.client.post(path, headers=headers)
        assert pending.status_code == 200, pending.text
        connection_id = pending.json()["connection_id"]
        ids.append(connection_id)
        auth = parse_qs(urlsplit(pending.json()["authorization_url"]).query)
        if label == "second":
            assert "select_account" in auth["prompt"][0]
            assert (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
        callback = await api.client.get(
            "/v1/calendars/google/callback", params={"state": auth["state"][0], "code": label}
        )
        assert callback.status_code == 200, callback.text
        params = {"connection_id": connection_id}
        selection = await api.client.patch(
            "/v1/calendars/google/selection",
            headers=headers,
            params=params,
            json={"calendar_ids": ["shared"]},
        )
        assert selection.status_code == 200, selection.text
        result = await api.client.post("/v1/calendars/google/sync", headers=headers, params=params)
        assert result.status_code == 200, result.text
        assert result.json()["event_count"] == 2
        assert datetime.fromisoformat(result.json()["next_sync_at"]) > datetime.now(UTC)
    assert len(set(ids)) == 2
    rows = (await api.client.get("/v1/calendars?all_accounts=true", headers=headers)).json()[
        "items"
    ]
    assert [r["account_label"] for r in rows if r["provider"] == "google"] == [
        "first@example.test",
        "second@example.test",
    ]
    assert all(r["next_sync_at"] for r in rows if r["provider"] == "google")
    legacy = (await api.client.get("/v1/calendars", headers=headers)).json()["items"]
    assert [r["connection_id"] for r in legacy] == [ids[0], None]
    # Resaving an unchanged selection during cooldown keeps the successful snapshot.
    await api.client.patch(
        "/v1/calendars/google/selection", headers=headers, json={"calendar_ids": ["shared"]}
    )
    events = (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
    assert {(e["connection_id"], e["title"]) for e in events if not e["all_day"]} == set(
        zip(ids, ("first", "second"), strict=True)
    )
    assert all(
        e["start"] == "2026-12-04" and e["end"] == "2026-12-06" for e in events if e["all_day"]
    )
    assert len(events) == 4
    assert all(e["calendar_name"] == "Team meetings" for e in events)
    assert (await api.client.get("/v1/calendars/events", headers=other_headers)).json()[
        "items"
    ] == []
    meetings = (
        await api.client.get("/v1/meeting-preparation?all_accounts=true", headers=headers)
    ).json()["items"]
    assert {item["meeting"]["account_id"] for item in meetings} == set(ids)
    meetings = (await api.client.get("/v1/meeting-preparation", headers=headers)).json()["items"]
    assert {item["meeting"]["account_id"] for item in meetings} == {ids[0]}
    context = {
        "calendar_id": "shared",
        "instance_id": "same",
        "unfinished_actions": ["Check estimates"],
    }
    params = {"connection_id": ids[1]}
    saved = await api.client.put(
        "/v1/calendars/google/context", headers=headers, params=params, json=context
    )
    assert saved.status_code == 200, saved.text
    assert (
        await api.admin.fetchval(
            "select count(*) from app.calendar_meeting_context where connection_id=$1::uuid", ids[1]
        )
        == 1
    )
    assert (
        await api.admin.fetchval(
            "select count(*) from app.calendar_meeting_context where connection_id=$1::uuid", ids[0]
        )
        == 0
    )
    for suffix, method, body in [
        ("/selection", "PATCH", {"calendar_ids": []}),
        ("/connect", "POST", None),
        ("/sync", "POST", None),
        ("/context", "PUT", context),
        ("", "DELETE", None),
    ]:
        result = await api.client.request(
            method, "/v1/calendars/google" + suffix, headers=other_headers, params=params, json=body
        )
        assert result.status_code == 404
    hidden = uuid4()
    await api.admin.execute(
        "insert into app.calendar_connections(id,user_id,profile_id,provider)"
        " values($1,$2,$3,'google')",
        hidden,
        owner,
        other_id,
    )
    assert (
        await api.client.delete(
            "/v1/calendars/google", headers=headers, params={"connection_id": str(hidden)}
        )
    ).status_code == 404
    pending = await api.client.post("/v1/calendars/google/connect", headers=headers, params=params)
    assert pending.json()["connection_id"] == ids[1]
    assert (await api.client.delete("/v1/calendars/google", headers=headers)).status_code == 200
    remaining = (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
    assert {item["connection_id"] for item in remaining} == {ids[1]}
    assert (await api.client.get("/v1/calendars", headers=headers)).json()["items"][0][
        "connection_id"
    ] == ids[1]
    # A temporary outage leaves the last successful calendar available during the cooldown.
    await api.svc.valkey.delete("calendar:sync:" + ids[1])
    provider_status = 503
    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda request: httpx2.Response(provider_status))
        ),
    )
    failed = await api.client.post("/v1/calendars/google/sync", headers=headers, params=params)
    assert failed.status_code == 502
    row = (await api.client.get("/v1/calendars", headers=headers)).json()["items"][0]
    assert row["last_sync_at"]
    assert row["last_error"]
    assert row["next_sync_at"]
    assert (await api.client.get("/v1/calendars/events", headers=headers)).json()[
        "items"
    ] == remaining
    blocked = await api.client.post("/v1/calendars/google/sync", headers=headers, params=params)
    assert blocked.status_code == 429
    assert int(blocked.headers["Retry-After"]) > 0

    # A rejected grant hides the snapshot, even when its ciphertext is still stored.
    provider_status = 403
    await api.svc.valkey.delete("calendar:sync:" + ids[1])
    failed = await api.client.post("/v1/calendars/google/sync", headers=headers, params=params)
    assert failed.status_code == 409
    assert (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"] == []

    # After a selection change a failed attempt has a cooldown and no matching snapshot.
    await api.client.patch(
        "/v1/calendars/google/selection",
        headers=headers,
        params=params,
        json={"calendar_ids": ["second@example.test"]},
    )
    provider_status = 503
    await api.svc.valkey.delete("calendar:sync:" + ids[1])
    failed = await api.client.post("/v1/calendars/google/sync", headers=headers, params=params)
    assert failed.status_code == 502
    row = (await api.client.get("/v1/calendars", headers=headers)).json()["items"][0]
    assert row["last_sync_at"] is None
    assert row["next_sync_at"]
    assert (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"] == []


async def test_calendar_consent_cache_rls_and_disconnect(api: Api, monkeypatch) -> None:
    for key, value in {
        "CLIENT_ID": "client",
        "CLIENT_SECRET": "server-secret",
        "REDIRECT_URI": "https://example.test/v1/calendars/google/callback",
    }.items():
        monkeypatch.setenv("COPILOT_CALENDAR_GOOGLE_" + key, value)
    now = datetime.now(UTC)
    calls = []

    def provider(request):
        calls.append(request)
        if request.url.path == "/token":
            return httpx2.Response(
                200,
                json={
                    "access_token": "private-access",
                    "refresh_token": "private-refresh",
                    "expires_in": 3600,
                },
            )
        if request.url.path.endswith("calendarList"):
            return httpx2.Response(200, json={"items": [{"id": "primary", "summary": "Work"}]})
        if request.url.path.endswith("events"):
            return httpx2.Response(
                200,
                json={
                    "items": [
                        {
                            "id": "meeting",
                            "summary": "Interview with Acme",
                            "start": {"dateTime": (now + timedelta(minutes=5)).isoformat()},
                            "end": {"dateTime": (now + timedelta(minutes=35)).isoformat()},
                        }
                    ]
                },
            )
        if request.url.path == "/revoke":
            return httpx2.Response(503)
        raise AssertionError(str(request.url))

    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider)),
    )
    owner, headers = api.user()
    _, other = api.user()
    response = await api.client.post("/v1/calendars/google/connect", headers=headers)
    assert response.status_code == 200, response.text
    state = parse_qs(urlsplit(response.json()["authorization_url"]).query)["state"][0]
    code = "one-use-test-code-for-the-provider"
    response = await api.client.get(
        "/v1/calendars/google/callback", params={"state": state, "code": code}
    )
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["content-type"].startswith("text/html")
    assert "Google Calendar" in response.text
    assert "CoRuby" in response.text
    assert state not in response.text
    assert code not in response.text
    replay = await api.client.get(
        "/v1/calendars/google/callback", params={"state": state, "code": code}
    )
    assert replay.status_code == 400
    row = await api.admin.fetchrow("select * from app.calendar_connections where user_id=$1", owner)
    assert row is not None
    assert b"private-refresh" not in bytes(row["token_enc"])
    assert b"Work" not in bytes(row["cache_enc"])
    selection = await api.client.patch(
        "/v1/calendars/google/selection", headers=headers, json={"calendar_ids": ["primary"]}
    )
    assert selection.status_code == 200
    result = await api.client.post("/v1/calendars/google/sync", headers=headers)
    assert result.status_code == 200, result.text
    assert result.json()["event_count"] == 1
    preparation = await api.client.get("/v1/meeting-preparation", headers=headers)
    assert preparation.status_code == 200
    assert preparation.json()["items"][0]["meeting"]["title"] == "Interview with Acme"
    # Ask uses only selected account-owned cached events and rechecks on source open.
    model = AsyncMock(return_value="Your Acme interview is upcoming [S1].")
    monkeypatch.setattr(ask, "answer", model)
    convo = await api.client.post("/v1/ask/conversations", headers=headers, json={})
    ask_url = "/v1/ask/conversations/" + convo.json()["id"]
    await api.client.post(
        ask_url + "/messages",
        headers=headers,
        json={"request_id": str(uuid4()), "question": "Acme interview"},
    )
    detail = (await api.client.get(ask_url, headers=headers)).json()
    assert detail["messages"][0]["status"] == "done"
    citation = next(s for s in detail["messages"][0]["sources"] if s["kind"] == "calendar")
    source_url = "/v1/ask/sources/calendar/" + citation["id"]
    opened = await api.client.get(source_url, headers=headers)
    assert opened.status_code == 200
    assert "not proof" in opened.json()["content"]
    assert (await api.client.get(source_url, headers=other)).status_code == 404
    forbidden = await api.client.delete("/v1/calendars/google", headers=other)
    assert forbidden.status_code == 404
    assert (await api.client.get("/v1/meeting-preparation", headers=other)).json()["items"] == []
    # Provider authorization failure cannot leave stale private events usable as evidence.
    await api.admin.execute(
        "update app.calendar_connections set status='reauth_required' where user_id=$1", owner
    )
    assert (await api.client.get("/v1/meeting-preparation", headers=headers)).json()["items"] == []
    from copilot_core.auth import Principal

    principal = Principal(owner, "Owner", None)
    assert await ask.calendar_sources(api.svc, principal, principal, core_ask.Scope()) == []
    throttled = await api.client.post("/v1/calendars/google/sync", headers=headers)
    assert throttled.status_code == 429
    deleted = await api.client.delete("/v1/calendars/google", headers=headers)
    assert deleted.status_code == 200
    assert deleted.json()["provider_consent_removal_required"]
    assert (
        await api.admin.fetchval(
            "select count(*) from app.calendar_connections where user_id=$1", owner
        )
        == 0
    )
    assert (await api.client.get("/v1/meeting-preparation", headers=headers)).json()["items"] == []
    assert (await api.client.get(source_url, headers=headers)).status_code == 404
    assert not api.take("session.create")


async def test_stale_calendar_failure_cannot_poison_new_authorization(api: Api):
    from copilot_core.auth import Principal
    from copilot_core.calendars import CalendarError

    owner, headers = api.user()
    assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    cid = uuid4()
    old = await api.admin.fetchval(
        "insert into app.calendar_connections(id,user_id,profile_id,provider,status)"
        " values($1,$2,$2,'google','active') returning updated_at",
        cid,
        owner,
    )
    await api.admin.execute(
        "update app.calendar_connections set updated_at=updated_at+interval '1 second' where id=$1",
        cid,
    )
    await calendar.mark_failed(
        api.svc,
        Principal(owner, "Owner", None),
        cid,
        CalendarError("Expired old consent", reauthorize=True),
        expected_updated_at=old,
    )
    assert (
        await api.admin.fetchval("select status from app.calendar_connections where id=$1", cid)
        == "active"
    )


async def test_preparation_correction_saved_notes_and_completed_recurring_actions(api: Api):
    import json

    from copilot_core.auth import Principal

    owner, headers = api.user()
    other, other_headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    await api.client.get("/v1/me", headers=other_headers)
    app = await api.client.post(
        "/v1/applications",
        headers=headers,
        json={"company": "Unmatched company", "role": "Engineer", "jd_text": "Build systems"},
    )
    assert app.status_code == 201, app.text
    app_id = app.json()["id"]
    foreign_app = await api.client.post(
        "/v1/applications",
        headers=other_headers,
        json={"company": "Private other company", "role": "Engineer", "jd_text": "Other work"},
    )
    now = datetime.now(UTC)
    sid, private_sid, live_sid = uuid4(), uuid4(), uuid4()
    for session_id, ended, private in (
        (sid, True, None),
        (private_sid, True, other),
        (live_sid, False, None),
    ):
        await api.admin.execute(
            "insert into app.sessions(id,user_id,mode,store_transcript,started_at,ended_at,"
            "title,private_context_account_id) values($1,$2,'meeting',false,$3,$4,$5,$6)",
            session_id,
            owner,
            now - timedelta(hours=1),
            now if ended else None,
            "Design review" if session_id == sid else "Unavailable call",
            private,
        )
    notes = await api.client.put(
        f"/v1/sessions/{sid}/notes", headers=headers, json={"text": "Use the reviewed design."}
    )
    assert notes.status_code == 200, notes.text
    connection_id = uuid4()
    events = [
        {
            "calendar_id": "primary",
            "instance_id": event,
            "title": "Weekly check-in",
            "start": (now + timedelta(minutes=5)).isoformat(),
            "end": (now + timedelta(minutes=25)).isoformat(),
            "all_day": False,
            "series_id": "other-series" if event == "other" else "weekly",
        }
        for event in ("first", "second", "third", "other")
    ]
    async with api.svc.tx(Principal(owner, "Owner", None)) as conn:
        sealed, version = await api.svc.crypto.encrypt(
            conn,
            owner,
            "calendar_connections:cache",
            str(connection_id),
            json.dumps({"calendars": [{"id": "primary", "name": "Work"}], "events": events}),
        )
        await conn.execute(
            "insert into app.calendar_connections(id,user_id,profile_id,provider,status,"
            "selected_calendars,cache_enc,cache_key_version) "
            "values($1,$2,$2,'google','active',array['primary'],$3,$4)",
            connection_id,
            owner,
            sealed,
            version,
        )
    path = "/v1/calendars/google/context"
    original = {
        "calendar_id": "primary",
        "instance_id": "first",
        "application_id": app_id,
        "session_id": str(sid),
        "unfinished_actions": ["Send the reviewed design"],
    }
    saved = await api.client.put(path, headers=headers, json=original)
    assert saved.status_code == 200, saved.text
    detail = (await api.client.get("/v1/meeting-preparation", headers=headers)).json()
    assert [item["application_id"] for item in detail["applications"]] == [app_id]
    assert [item["id"] for item in detail["saved_sessions"]] == [str(sid)]
    first = next(item for item in detail["items"] if item["meeting"]["instance_id"] == "first")
    assert first["selected_application_id"] == app_id
    assert first["linked_session_id"] == str(sid)
    assert any(item["notes"] == "Use the reviewed design." for item in first["previous"])
    assert first["unfinished_actions"] == ["Send the reviewed design"]
    # The latest explicit empty list closes actions, instead of merging old occurrences forever.
    completed = {**original, "instance_id": "second", "session_id": None, "unfinished_actions": []}
    assert (await api.client.put(path, headers=headers, json=completed)).status_code == 200
    separate = {**completed, "instance_id": "other", "unfinished_actions": ["Separate action"]}
    assert (await api.client.put(path, headers=headers, json=separate)).status_code == 200
    detail = (await api.client.get("/v1/meeting-preparation", headers=headers)).json()
    third = next(item for item in detail["items"] if item["meeting"]["instance_id"] == "third")
    assert third["unfinished_actions"] == []
    assert all(not item["unfinished_actions"] for item in third["previous"])
    assert any(item["notes"] == "Use the reviewed design." for item in third["previous"])
    for forbidden in (
        {**original, "application_id": foreign_app.json()["id"]},
        {**original, "session_id": str(private_sid)},
        {**original, "session_id": str(live_sid)},
    ):
        assert (await api.client.put(path, headers=headers, json=forbidden)).status_code == 404
    assert (await api.client.put(path, headers=other_headers, json=original)).status_code == 404
    assert (await api.client.delete(f"/v1/sessions/{sid}", headers=headers)).status_code == 204
    detail = (await api.client.get("/v1/meeting-preparation", headers=headers)).json()
    assert detail["saved_sessions"] == []
    assert all(item["linked_session_id"] is None for item in detail["items"])
    assert all(not prior["notes"] for item in detail["items"] for prior in item["previous"])
    assert not api.take("session.create")


async def test_outlook_read_consent_retry_is_bound_to_its_connection(api: Api, monkeypatch) -> None:
    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda provider: ProviderConfig(
            provider, "client", "secret", "https://example.test/v1/calendars/outlook/callback"
        ),
    )
    basic = "https://graph.microsoft.com/Calendars.ReadBasic offline_access"
    read = "https://graph.microsoft.com/Calendars.Read offline_access"
    exchanges = []

    def graph(request):
        if request.url.path.endswith("/token"):
            fields = parse_qs(request.content.decode())
            code = fields["code"][0]
            exchanges.append((code, fields["scope"][0]))
            return httpx2.Response(200, json={"access_token": code, "refresh_token": "refresh"})
        assert request.url.path == "/v1.0/me/calendars"
        assert "Prefer" not in request.headers
        assert request.url.params["$select"] == "id,name,isDefaultCalendar,owner"
        if request.headers["Authorization"] == "Bearer basic-denial":
            return httpx2.Response(401)
        if request.headers["Authorization"] == "Bearer read-denial":
            return httpx2.Response(403, json={"error": {"code": "ErrorAccessDenied"}})
        return httpx2.Response(200, json={"value": []})

    monkeypatch.setattr(
        calendar, "provider_http", lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(graph))
    )
    _, headers = api.user()
    path = "/v1/calendars/outlook"

    async def connect(params):
        response = await api.client.post(path + "/connect", headers=headers, params=params)
        assert response.status_code == 200, response.text
        body = response.json()
        return body["connection_id"], parse_qs(urlsplit(body["authorization_url"]).query)

    async def callback(auth, code, accept):
        return await api.client.get(
            path + "/callback",
            params={"state": auth["state"][0], "code": code},
            headers={"Accept": accept},
        )

    async def connection_rows():
        response = await api.client.get("/v1/calendars?all_accounts=true", headers=headers)
        return {item["connection_id"]: item for item in response.json()["items"]}

    affected, auth = await connect({})
    assert auth["scope"] == [basic]
    response = await callback(auth, "basic-denial", "text/html")
    assert response.status_code == 409
    assert response.headers["content-type"].startswith("text/html")
    assert "CoRuby" in response.text
    assert "basic-denial" not in response.text
    assert auth["state"][0] not in response.text
    assert (await connection_rows())[affected]["outlook_read_consent_required"]
    other, other_auth = await connect({"add_account": "true"})
    assert other_auth["scope"] == [basic]
    assert not (await connection_rows())[other]["outlook_read_consent_required"]

    retry = {"connection_id": affected}
    target, auth = await connect(retry)
    assert target == affected
    assert auth["scope"] == [read]
    assert auth["prompt"] == ["consent"]
    declined = await api.client.get(
        path + "/callback", params={"state": auth["state"][0], "error": "access_denied"}
    )
    assert declined.status_code == 400
    _, auth = await connect(retry)
    assert auth["scope"] == [read]
    response = await callback(auth, "read-denial", "application/json")
    assert response.status_code == 403
    assert "Open Outlook on the web" in response.json()["detail"]
    assert not (await connection_rows())[affected]["outlook_read_consent_required"]
    target, auth = await connect(retry)
    assert auth["scope"] == [read]
    assert (await callback(auth, "working-read", "text/html")).status_code == 200
    assert exchanges == [("basic-denial", basic), ("read-denial", read), ("working-read", read)]
    assert (await connection_rows())[affected]["connected"]

    # Unconnected failed sign-ins stored by older servers opt into the same recovery.
    await api.admin.execute(
        "update app.calendar_connections set status='reauth_required',last_error=$2 where id=$1",
        other,
        "Calendar permission expired or was revoked; reconnect",
    )
    _, auth = await connect({"connection_id": other})
    assert auth["scope"] == [read]
