"""Real database/RLS/encryption lifecycle; requires the repository's local stack."""

import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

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
        if request.url.path.endswith("/events/same"):
            return httpx2.Response(
                200,
                json={
                    "id": "same",
                    "subject": owner,
                    "type": "exception" if owner == "outlook-0" else "singleInstance",
                    "body": {"contentType": "text", "content": owner + " original agenda"},
                    "location": {"displayName": "Board room"},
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
                        "seriesMasterId": "series" if owner == "outlook-0" else None,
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
            api.client.post(
                "/v1/calendars/outlook/connect?add_account=true&event_details=true", headers=headers
            )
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
    assert all("description" not in event for event in events)
    assert all(e["is_recurring"] is (e["title"] == "outlook-0") for e in events)
    assert all("series_id" not in e for e in events)
    detail_path = "/v1/calendars/outlook/event-details"
    for i, row_id in enumerate(ids):
        params = {"calendar_id": "default", "instance_id": "same", "connection_id": row_id}
        detail = await api.client.get(detail_path, headers=headers, params=params)
        assert detail.status_code == 200, detail.text
        assert detail.json()["description"] == f"outlook-{i} original agenda"
        assert detail.json()["is_recurring"] is (i == 0)
        assert detail.json()["location"] == "Board room"
        assert "no-store" in detail.headers["cache-control"]
    selected_event = {"calendar_id": "default", "instance_id": "same", "connection_id": ids[0]}
    assert (
        await api.client.get(
            detail_path, headers=headers, params={**selected_event, "instance_id": "unknown"}
        )
    ).status_code == 404
    _, other_headers = api.user()
    assert (
        await api.client.get(detail_path, headers=other_headers, params=selected_event)
    ).status_code == 404
    owner = Principal(uid, "Owner", None)
    sources = await ask.calendar_sources(api.svc, owner, core_ask.Scope())
    assert len(sources) == 3
    assert len({item["id"] for item in sources}) == 3


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("upgrade_type", ["event_details", "shared_calendars", "event_files"])
async def test_explicit_outlook_consent_preserves_original_mailbox(
    api: Api, monkeypatch, legacy: bool, upgrade_type: str
) -> None:
    import json

    from copilot_core.auth import Principal

    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda p: ProviderConfig(
            p, "client", "secret", "https://example.test/v1/calendars/outlook/callback"
        ),
    )
    proofs: list[str] = []
    now = datetime.now(UTC)

    def graph(request):
        if request.url.path.endswith("/token"):
            data = parse_qs(request.content.decode())
            code = data["code"][0]
            if code == "broken":
                return httpx2.Response(400, json={"error": "invalid_grant"})
            scope = "Calendars.ReadBasic" if code in ("original", "limited") else "Calendars.Read"
            if upgrade_type == "shared_calendars" and code != "original":
                scope = (
                    "Calendars.Read"
                    if code == "limited"
                    else "Calendars.Read Calendars.Read.Shared"
                )
            asked = data["scope"][0].split()
            assert any(x.endswith(".Shared") for x in asked) == (
                code != "original" and upgrade_type == "shared_calendars"
            )
            assert any(
                x.endswith("Calendars.ReadBasic" if code == "original" else "Calendars.Read")
                for x in asked
            )
            return httpx2.Response(
                200,
                json={
                    "access_token": code,
                    "refresh_token": code + "-refresh",
                    "scope": scope,
                },
            )
        token = request.headers["Authorization"].removeprefix("Bearer ")
        default = "wrong-mailbox" if token == "other" else "original-mailbox"
        if request.url.path.endswith("/me/calendar"):
            proofs.append(token)
            assert request.url.params["$select"] == "id"
            return httpx2.Response(200, json={"id": default})
        if request.url.path.endswith("/me/calendars"):
            return httpx2.Response(
                200,
                json={
                    "value": [
                        {
                            "id": default,
                            "name": "My calendar",
                            "isDefaultCalendar": True,
                            **(
                                {}
                                if legacy
                                else {"owner": {"address": "same-display@example.test"}}
                            ),
                        },
                        *(
                            [
                                {
                                    "id": "newly-visible",
                                    "name": "Shared team calendar",
                                    "owner": {"address": "team@example.test"},
                                }
                            ]
                            if token == "upgraded" and upgrade_type == "shared_calendars"
                            else []
                        ),
                    ]
                },
            )
        if request.url.path.endswith("/calendarView"):
            return httpx2.Response(
                200,
                json={
                    "value": [
                        {
                            "id": "same",
                            "subject": "Review",
                            "start": {"dateTime": now.isoformat()},
                            "end": {"dateTime": (now + timedelta(hours=1)).isoformat()},
                        }
                    ]
                },
            )
        assert request.url.path.endswith("/events/same")
        has_body = "body" in request.url.params["$select"].split(",")
        return httpx2.Response(
            200,
            json={
                "id": "same",
                "subject": "Review",
                **(
                    {"body": {"content": "Full invitation", "contentType": "text"}}
                    if token == "upgraded" and has_body
                    else {}
                ),
            },
        )

    monkeypatch.setattr(
        calendar, "provider_http", lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(graph))
    )
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    path = "/v1/calendars/outlook"

    async def begin(params: dict):
        response = await api.client.post(path + "/connect", headers=headers, params=params)
        assert response.status_code == 200, response.text
        return response.json()["connection_id"], parse_qs(
            urlsplit(response.json()["authorization_url"]).query
        )

    async def callback(auth, **other):
        return await api.client.get(path + "/callback", params={"state": auth["state"][0], **other})

    row_id, original = await begin({})
    assert (await callback(original, code="original")).status_code == 200
    params = {"connection_id": row_id}
    event = {"calendar_id": "original-mailbox", "instance_id": "same"}
    event_params = {**params, **event}
    account = Principal(uid, "", None)
    if legacy:
        # A pre-upgrade row has neither a remembered grant nor any labeled default calendar.
        async with api.svc.tx(account) as conn:
            row = await conn.fetchrow(
                "select * from app.calendar_connections where id=$1", UUID(row_id)
            )
            tokens = await calendar.token_of(api.svc, conn, uid, row)
            tokens.pop("event_details_granted")
            tokens.pop("shared_calendars_granted")
            tokens.pop("event_files_granted", None)
            cipher, version = await api.svc.crypto.encrypt(
                conn, uid, "calendar_connections:tokens", row_id, json.dumps(tokens)
            )
            await conn.execute(
                "update app.calendar_connections set token_enc=$2,token_key_version=$3 where id=$1",
                UUID(row_id),
                cipher,
                version,
            )
    selected = await api.client.patch(
        path + "/selection",
        headers=headers,
        params=params,
        json={"calendar_ids": ["original-mailbox"]},
    )
    assert selected.status_code == 200
    assert (
        await api.client.post(path + "/sync", headers=headers, params=params)
    ).status_code == 200
    setup = {"mode": "meeting", "employer_id": None, "agenda": "Personal prep"}
    assert (
        await api.client.put(
            path + "/context",
            headers=headers,
            params=params,
            json={
                **event,
                "call_context": setup,
                "unfinished_actions": ["Keep this note"],
            },
        )
    ).status_code == 200

    async def status():
        items = (await api.client.get("/v1/calendars?all_accounts=true", headers=headers)).json()[
            "items"
        ]
        return next(row for row in items if row["connection_id"] == row_id)

    async def snapshot():
        account_row = await api.admin.fetchrow(
            "select token_enc,cache_enc,selected_calendars,last_sync_at"
            " from app.calendar_connections where id=$1",
            UUID(row_id),
        )
        assert account_row is not None
        return account_row

    baseline = await snapshot()
    initial_grant = None if legacy else False
    assert (await status())["event_details_granted"] is initial_grant
    assert (await status())["shared_calendars_granted"] is initial_grant
    original_event = await api.client.get(
        path + "/event-details", headers=headers, params=event_params
    )
    assert original_event.json()["needs_detail_consent"] is True
    prior_status = "active"
    if upgrade_type == "shared_calendars":
        # Older clients could mark the whole mailbox as revoked after one shared calendar failed.
        prior_status = "reauth_required" if legacy else "error"
        await api.admin.execute(
            "update app.calendar_connections set status=$2,last_error='Previous sync failed'"
            " where id=$1",
            UUID(row_id),
            prior_status,
        )
    upgrade = {**params, upgrade_type: "true"}
    for args, expected in [
        ({"error": "access_denied"}, 400),
        ({"code": "broken"}, 409),
        ({"code": "limited"}, 403),
        ({"code": "other"}, 409),
    ]:
        _, auth = await begin(upgrade)
        assert (await status())["authorization_pending"]
        assert auth["prompt"] == ["consent"]
        calendar_scopes = {"Calendars.Read", "offline_access"}
        if upgrade_type == "shared_calendars":
            calendar_scopes.add("Calendars.Read.Shared")
        assert {s.rsplit("/", 1)[-1] for s in auth["scope"][0].split()} == calendar_scopes
        result = await callback(auth, **args)
        assert result.status_code == expected, result.text
        after = await status()
        assert after["status"] == prior_status
        if prior_status != "active":
            assert after["last_error"] == "Previous sync failed"
        assert after["shared_calendars_granted"] is initial_grant
        assert not after["authorization_pending"]
        assert after["event_details_granted"] is initial_grant
        assert await snapshot() == baseline

    _, auth = await begin(upgrade)
    assert (await callback(auth, code="upgraded")).status_code == 200
    after = await status()
    assert after["event_details_granted"] is True
    assert after["event_files_granted"] is True
    assert "mail_threads_granted" not in after
    assert after["shared_calendars_granted"] is (upgrade_type == "shared_calendars")
    assert after["status"] == "active"
    assert not after["authorization_pending"]
    saved = await snapshot()
    assert saved["token_enc"] != baseline["token_enc"]
    assert saved["selected_calendars"] == baseline["selected_calendars"]
    assert saved["last_sync_at"] == baseline["last_sync_at"]
    if upgrade_type == "shared_calendars":
        assert {c["id"] for c in after["calendars"]} == {"original-mailbox", "newly-visible"}
        items = (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
        assert any(e["instance_id"] == "same" and e["call_context"] == setup for e in items)
    else:
        assert saved["cache_enc"] == baseline["cache_enc"]
    exact = await api.client.get(path + "/context", headers=headers, params=event_params)
    assert exact.json()["call_context"] == setup
    assert exact.json()["unfinished_actions"] == ["Keep this note"]
    original_event = await api.client.get(
        path + "/event-details", headers=headers, params=event_params
    )
    assert original_event.json()["needs_detail_consent"] is False
    assert original_event.json()["description"] == "Full invitation"
    assert proofs == (["original", "other", "original", "upgraded"] if legacy else [])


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
                            "recurringEventId": "weekly",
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
    _, headers = api.user()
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
    assert all(e["is_recurring"] is (e["instance_id"] == "same") for e in events)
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
        " values($1,$2,$2,'google')",
        hidden,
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
    assert await ask.calendar_sources(api.svc, principal, core_ask.Scope()) == []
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


async def test_selection_keeps_only_the_overlapping_cached_calendars_during_cooldown(
    api: Api, monkeypatch
) -> None:
    import json

    from copilot_core.auth import Principal

    owner, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    row_id = uuid4()
    before = datetime.now(UTC)
    calendar_ids = ["keep", "remove", "add"]
    cache = {
        "calendars": [{"id": value, "name": value} for value in calendar_ids],
        # An older cached entry from a currently unselected calendar must not reappear.
        "events": [
            {
                "calendar_id": value,
                "instance_id": "same",
                "title": value,
                "start": before.isoformat(),
                "end": (before + timedelta(hours=1)).isoformat(),
                "all_day": False,
                "series_id": None,
            }
            for value in calendar_ids
        ],
    }
    async with api.svc.tx(Principal(owner, "Owner", None)) as conn:
        encrypted, version = await api.svc.crypto.encrypt(
            conn, owner, "calendar_connections:cache", str(row_id), json.dumps(cache)
        )
        await conn.execute(
            "insert into app.calendar_connections(id,user_id,profile_id,provider,status,"
            "selected_calendars,cache_enc,cache_key_version,last_sync_at)"
            " values($1,$2,$2,'google','active',array['keep','remove'],$3,$4,$5)",
            row_id,
            owner,
            encrypted,
            version,
            before,
        )
    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda provider: ProviderConfig(
            provider,
            "test-client",
            "test-secret",
            "https://example.test/v1/calendars/google/callback",
        ),
    )
    cooldown = f"calendar:sync:{row_id}"
    await api.svc.valkey.set(cooldown, "1", ex=210)
    params = {"connection_id": str(row_id)}

    async def events():
        response = await api.client.get("/v1/calendars/events", headers=headers)
        assert response.status_code == 200, response.text
        return [item["calendar_id"] for item in response.json()["items"]]

    assert set(await events()) == {"keep", "remove"}
    selection = await api.client.patch(
        "/v1/calendars/google/selection",
        headers=headers,
        params=params,
        json={"calendar_ids": ["keep", "add"]},
    )
    assert selection.status_code == 200, selection.text
    assert await events() == ["keep"]
    assert (
        await api.admin.fetchval(
            "select last_sync_at from app.calendar_connections where id=$1", row_id
        )
        == before
    )
    sync = await api.client.post("/v1/calendars/google/sync", headers=headers, params=params)
    assert sync.status_code == 429
    assert 0 < int(sync.headers["Retry-After"]) <= 210

    # Selecting a previously removed calendar again cannot restore its discarded events.
    selection = await api.client.patch(
        "/v1/calendars/google/selection",
        headers=headers,
        params=params,
        json={"calendar_ids": ["remove"]},
    )
    assert selection.status_code == 200, selection.text
    assert await events() == []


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
        "update app.calendar_connections set oauth_nonce='new-consent',"
        " updated_at=updated_at+interval '1 second' where id=$1",
        cid,
    )
    await calendar.mark_failed(
        api.svc,
        Principal(owner, "Owner", None),
        cid,
        CalendarError("Expired old consent", reauthorize=True),
        expected_updated_at=old,
    )
    account = Principal(owner, "Owner", None)
    await calendar.mark_failed(
        api.svc,
        account,
        cid,
        CalendarError("Replaced consent", reauthorize=True),
        nonce="old-consent",
    )
    row = await api.admin.fetchrow(
        "select status,oauth_nonce,updated_at from app.calendar_connections where id=$1", cid
    )
    assert row is not None
    assert row["status"] == "active"
    assert row["oauth_nonce"] == "new-consent"
    await calendar.mark_failed(
        api.svc, account, cid, CalendarError("Failed sync"), expected_updated_at=row["updated_at"]
    )
    row = await api.admin.fetchrow(
        "select status,oauth_nonce from app.calendar_connections where id=$1", cid
    )
    assert row is not None
    assert row["status"] == "error"
    assert row["oauth_nonce"] == "new-consent"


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
    event_params = {
        "connection_id": str(connection_id),
        "calendar_id": "primary",
        "instance_id": "first",
    }
    exact = await api.client.get(path, headers=headers, params=event_params)
    assert exact.status_code == 200
    assert exact.json()["session_id"] == str(sid)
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
    # Choosing a launch target on an older occurrence does not reopen completed series actions.
    launch = {"mode": "interview", "application_id": app_id}
    for occurrence in ("first", "third"):
        response = await api.client.put(
            path,
            headers=headers,
            json={
                "calendar_id": "primary",
                "instance_id": occurrence,
                "call_context": launch,
            },
        )
        assert response.status_code == 200, response.text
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
    exact = await api.client.get(path, headers=headers, params=event_params)
    assert exact.json()["session_id"] is None
    assert all(item["linked_session_id"] is None for item in detail["items"])
    assert all(not prior["notes"] for item in detail["items"] for prior in item["previous"])
    assert not api.take("session.create")


async def seed_agenda_connections(api: Api, owner: UUID) -> list[UUID]:
    import json

    from copilot_core.auth import Principal

    connections = [uuid4(), uuid4()]
    start = datetime.now(UTC) + timedelta(days=6)
    cache = {
        "calendars": [{"id": "team", "name": "Team"}],
        "events": [
            {
                "calendar_id": "team",
                "instance_id": occurrence,
                "title": "Interview company review",
                "start": start.isoformat(),
                "end": (start + timedelta(days=1)).isoformat(),
                "all_day": all_day,
                "series_id": "same-series",
            }
            for occurrence, all_day in (("future", False), ("all-day", True))
        ],
    }
    async with api.svc.tx(Principal(owner, "Owner", None)) as conn:
        for index, row_id in enumerate(connections, 1):
            sealed, version = await api.svc.crypto.encrypt(
                conn, owner, "calendar_connections:cache", str(row_id), json.dumps(cache)
            )
            await conn.execute(
                "insert into app.calendar_connections(id,user_id,profile_id,provider,status,"
                "account_number,selected_calendars,cache_enc,cache_key_version)"
                " values($1,$2,$2,'google','active',$3,array['team'],$4,$5)",
                row_id,
                owner,
                index,
                sealed,
                version,
            )
    return connections


async def test_agenda_event_call_context_is_per_instance_and_rechecks_access(api: Api) -> None:
    owner, headers = api.user()
    other, other_headers = api.user()
    for h in (headers, other_headers):
        await api.client.get("/v1/me", headers=h)
    app_id, employer, foreign_employer = uuid4(), uuid4(), uuid4()
    await api.admin.execute(
        "insert into app.applications(id,user_id,company,role,jd_text)"
        " values($1,$2,'Interview company','Role','JD')",
        app_id,
        owner,
    )
    for company, account in ((employer, owner), (foreign_employer, other)):
        await api.admin.execute(
            "insert into app.employers(id,user_id,name) values($1,$2,'Work company')",
            company,
            account,
        )
    connections = await seed_agenda_connections(api, owner)
    path = "/v1/calendars/google/context"
    event = {"calendar_id": "team", "instance_id": "future"}
    params = {"connection_id": str(connections[0])}
    combined = {**event, **params}

    async def agenda() -> dict[tuple[str, str], dict]:
        result = await api.client.get("/v1/calendars/events", headers=headers)
        assert result.status_code == 200, result.text
        return {(row["connection_id"], row["instance_id"]): row for row in result.json()["items"]}

    async def detail() -> dict:
        result = await api.client.get(path, headers=headers, params=combined)
        assert result.status_code == 200, result.text
        return result.json()

    async def save(data: dict):
        return await api.client.put(path, headers=headers, params=params, json={**event, **data})

    assert not (await api.client.get("/v1/meeting-preparation", headers=headers)).json()["items"]
    initial_agenda = await agenda()
    assert all(row["call_context"] is None for row in initial_agenda.values())
    initial_version = initial_agenda[(str(connections[0]), "future")]["setup_version"]
    assert isinstance(initial_version, str)
    assert initial_version
    assert (await detail()) == {
        **event,
        "application_id": None,
        "session_id": None,
        "unfinished_actions": [],
        "call_context": None,
        "target_label": None,
        "supports_call_materials": True,
        "calendar_material_id": None,
        "auto_import_materials": True,
        "material_labels": [],
        "is_recurring": True,
        "supports_series_setup": True,
        "setup_version": initial_version,
        "setup_scope": None,
    }
    assert not await api.admin.fetchval(
        "select count(*) from app.calendar_meeting_context where user_id=$1", owner
    )
    assert (await api.client.get(path, headers=other_headers, params=combined)).status_code == 404
    assert (
        await api.client.get(path, headers=headers, params={**combined, "calendar_id": "hidden"})
    ).status_code == 404
    assert (
        await api.client.get(path.replace("google", "outlook"), headers=headers, params=combined)
    ).status_code == 404
    assert not api.take("session.create")

    # A legacy confirmed application is actionable, but title matches and other accounts are not.
    assert (
        await save({"application_id": str(app_id), "unfinished_actions": ["Bring notes"]})
    ).status_code == 200
    interview = {"mode": "interview", "application_id": str(app_id)}
    assert (await detail())["call_context"] == interview
    assert (await detail())["target_label"] == "Interview company · Role"
    items = await agenda()
    assert items[(str(connections[0]), "future")]["call_context"] == interview
    assert items[(str(connections[0]), "all-day")]["call_context"] is None
    assert items[(str(connections[1]), "future")]["call_context"] is None
    assert (
        await save({"call_context": {"mode": "meeting", "employer_id": str(foreign_employer)}})
    ).status_code == 404
    assert (await save({"call_context": {"mode": "meeting"}})).status_code == 422
    assert (await detail())["call_context"] == interview

    for mode in ("meeting", "standup"):
        target = {"mode": mode, "employer_id": str(employer)}
        assert (await save({"call_context": target})).status_code == 200
        listed = (await agenda())[(str(connections[0]), "future")]
        assert (await detail()) == {
            **event,
            "application_id": str(app_id),
            "session_id": None,
            "unfinished_actions": ["Bring notes"],
            "call_context": target,
            "target_label": "Work company",
            "supports_call_materials": True,
            "calendar_material_id": None,
            "auto_import_materials": True,
            "material_labels": [],
            "is_recurring": True,
            "supports_series_setup": True,
            "setup_version": listed["setup_version"],
            "setup_scope": "occurrence",
        }
        assert listed["call_context"] == target
        assert listed["setup_version"] != initial_version
    # An old preparation form can edit the note without discarding a newer work-call choice.
    assert (
        await save({"application_id": str(app_id), "unfinished_actions": ["Revised"]})
    ).status_code == 200
    assert (await detail())["call_context"]["mode"] == "standup"
    assert (
        await api.client.put(
            path,
            headers=headers,
            params=params,
            json={"calendar_id": "team", "instance_id": "all-day", "call_context": interview},
        )
    ).status_code == 200
    assert (await agenda())[(str(connections[0]), "all-day")]["call_context"] == interview
    assert (await save({"call_context": None})).status_code == 200
    assert (await detail())["call_context"] is None
    assert (await detail())["unfinished_actions"] == ["Revised"]
    assert (
        await save({"call_context": {"mode": "meeting", "employer_id": str(employer)}})
    ).status_code == 200
    await api.admin.execute("update app.employers set status='archived' where id=$1", employer)
    assert (await detail())["call_context"] is None
    archived = await agenda()
    assert archived[(str(connections[0]), "future")]["call_context"] is None
    assert archived[(str(connections[0]), "all-day")]["call_context"] == interview
    await api.admin.execute("delete from app.employers where id=$1", employer)
    await api.admin.execute("delete from app.applications where id=$1", app_id)
    assert (await detail())["application_id"] is None
    assert (await detail())["call_context"] is None
    assert all(row["call_context"] is None for row in (await agenda()).values())

    await api.admin.execute(
        "update app.calendar_connections set status='reauth_required' where id=$1", connections[0]
    )
    assert (await api.client.get(path, headers=headers, params=combined)).status_code == 404
    assert (await save({"call_context": None})).status_code == 404
    assert all(connection == str(connections[1]) for connection, _ in await agenda())
    assert not api.take("session.create")


async def test_full_event_call_setup_round_trips_and_filters_stale_document_focus(api: Api):
    import json

    owner, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    connections = await seed_agenda_connections(api, owner)
    path = "/v1/calendars/google/context"
    params = {"connection_id": str(connections[0])}
    event = {"calendar_id": "team", "instance_id": "future"}

    async def save(body: dict):
        return await api.client.put(path, headers=headers, params=params, json={**event, **body})

    async def detail() -> dict:
        result = await api.client.get(path, headers=headers, params={**params, **event})
        assert result.status_code == 200, result.text
        return result.json()

    async def agenda_target() -> dict | None:
        items = (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
        return next(
            item["call_context"]
            for item in items
            if item["connection_id"] == str(connections[0]) and item["instance_id"] == "future"
        )

    async def company_document(name: str) -> tuple[str, str]:
        company = await api.client.post("/v1/employers", headers=headers, json={"name": name})
        employer = company.json()["id"]
        upload = await api.client.post(
            f"/v1/employers/{employer}/documents",
            headers={**headers, "content-type": "text/markdown", "x-file-name": "brief.md"},
            content=b"# Meeting brief",
        )
        assert upload.status_code == 201, upload.text
        doc = upload.json()["id"]
        await api.admin.execute(
            "update app.company_documents set status='ingested' where id=$1", UUID(doc)
        )
        await api.admin.execute(
            "insert into app.memory_nodes(id,user_id,employer_id,kind,domain,title,summary,"
            "body,source) values($1,$2,$3,'system','workplace','Fact','Fact','{}',$4)",
            uuid4(),
            owner,
            UUID(employer),
            json.dumps({"type": "company_document", "ref": doc}),
        )
        return employer, doc

    employer, doc = await company_document("Event company")
    other_employer, other_doc = await company_document("Other company")
    minimal = {"mode": "standup", "employer_id": employer}
    guest = {"email": "helper@example.test", "screen": True, "control": True}
    options = {
        "answer_style": "paragraph",
        "response_length": "concise",
        "spoken_language": "en",
        "store_transcript": False,
        "guests": [guest],
    }
    complete = {**minimal, **options, "agenda": "Review sign-off", "material_ids": [doc]}
    assert (await save({"unfinished_actions": ["Prior note"]})).status_code == 200
    response = await save({"call_context": complete})
    assert response.status_code == 200, response.text
    assert (await detail())["call_context"] == await agenda_target() == complete
    assert (await detail())["unfinished_actions"] == ["Prior note"]
    assert (await detail())["target_label"] == "Event company"
    assert (await detail())["material_labels"] == ["brief.md"]
    sealed = await api.admin.fetchval(
        "select context_enc from app.calendar_meeting_context where connection_id=$1",
        connections[0],
    )
    assert b"helper@example.test" not in bytes(sealed)
    assert not api.take("session.create")
    # Old clients may resave just a target or edit preparation notes on the same event.
    assert (await save({"call_context": minimal})).status_code == 200
    assert (await save({"unfinished_actions": ["Edited note"]})).status_code == 200
    assert (await detail())["call_context"] == complete
    # A target-only editor may change the company; its old document scope cannot carry over.
    assert (
        await save({"call_context": {**minimal, "employer_id": other_employer}})
    ).status_code == 200
    switched = (await detail())["call_context"]
    assert "material_ids" not in switched
    assert switched["employer_id"] == other_employer
    assert switched["guests"] == [guest]
    assert (await save({"call_context": complete})).status_code == 200
    for extra, status in (
        ({"material_ids": [other_doc]}, 404),
        ({"material_ids": [str(uuid4())]}, 404),
        ({"material_ids": [doc, doc]}, 422),
        ({"employer_id": None, "material_ids": [doc]}, 422),
        ({"agenda": "x" * 2001}, 422),
        ({"guests": [guest, guest]}, 422),
        ({"guests": [{**guest, "screen": False}]}, 422),
        ({"spoken_language": "unavailable"}, 422),
    ):
        assert (await save({"call_context": {**complete, **extra}})).status_code == status
    assert (await detail())["call_context"] == complete
    await api.admin.execute(
        "update app.memory_nodes set status='archived' where employer_id=$1 and source->>'ref'=$2",
        UUID(employer),
        doc,
    )
    filtered = {**complete, "material_ids": []}
    assert (await detail())["call_context"] == await agenda_target() == filtered
    assert (await detail())["material_labels"] == []
    # An explicit clear must survive a later reappearance of the document.
    edited = {**filtered, "agenda": None, "guests": []}
    assert (await save({"call_context": edited})).status_code == 200
    await api.admin.execute(
        "update app.memory_nodes set status='active' where employer_id=$1 and source->>'ref'=$2",
        UUID(employer),
        doc,
    )
    assert (await detail())["call_context"] == edited
    general = {"mode": "interview", "application_id": None}
    assert (await save({"call_context": general})).status_code == 200
    assert (await save({"unfinished_actions": ["Only notes changed"]})).status_code == 200
    assert (
        (await detail())["call_context"]
        == await agenda_target()
        == {
            **general,
            **options,
            "guests": [],
        }
    )
    assert (await detail())["application_id"] is None
    assert (await save({"call_context": None})).status_code == 200
    assert (await detail())["call_context"] is None
    no_company = {"mode": "meeting", "employer_id": None, "material_ids": [], "agenda": ""}
    assert (await save({"call_context": no_company})).status_code == 200
    assert (await detail())["call_context"] == await agenda_target() == no_company
    assert (await detail())["target_label"] is None
    assert (await detail())["unfinished_actions"] == ["Only notes changed"]
    assert not api.take("session.create")


async def test_outlook_read_consent_retry_is_bound_to_its_connection(api: Api, monkeypatch) -> None:
    import asyncio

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

    exchanging, finish_exchange = asyncio.Event(), asyncio.Event()

    async def graph(request):
        if request.url.path.endswith("/token"):
            fields = parse_qs(request.content.decode())
            code = fields["code"][0]
            exchanges.append((code, fields["scope"][0]))
            return httpx2.Response(200, json={"access_token": code, "refresh_token": "refresh"})
        assert request.url.path == "/v1.0/me/calendars"
        assert "Prefer" not in request.headers
        assert request.url.params["$select"] == "id,name,isDefaultCalendar,owner"
        if request.headers["Authorization"] == "Bearer basic-denial":
            exchanging.set()
            await finish_exchange.wait()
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
        assert (await connection_rows())[body["connection_id"]]["authorization_pending"]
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

    assert not (await connection_rows())[None]["authorization_pending"]
    affected, auth = await connect({})
    assert auth["scope"] == [basic]
    completion = asyncio.create_task(callback(auth, "basic-denial", "text/html"))
    try:
        await asyncio.wait_for(exchanging.wait(), timeout=10)
        # The callback consumed the one-use state, but the provider has yet to finish.
        assert (await connection_rows())[affected]["authorization_pending"]
    finally:
        finish_exchange.set()
    response = await completion
    assert response.status_code == 409
    assert response.headers["content-type"].startswith("text/html")
    assert "CoRuby" in response.text
    assert "basic-denial" not in response.text
    assert auth["state"][0] not in response.text
    failed_row = (await connection_rows())[affected]
    assert not failed_row["authorization_pending"]
    assert failed_row["outlook_read_consent_required"]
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
    declined_row = (await connection_rows())[affected]
    assert not declined_row["authorization_pending"]
    assert declined_row["outlook_read_consent_required"]
    _, auth = await connect(retry)
    assert auth["scope"] == [read]
    response = await callback(auth, "read-denial", "application/json")
    assert response.status_code == 403
    assert "Open Outlook on the web" in response.json()["detail"]
    rows = await connection_rows()
    assert not rows[affected]["authorization_pending"]
    assert not rows[affected]["outlook_read_consent_required"]
    assert rows[other]["authorization_pending"]
    target, auth = await connect(retry)
    assert auth["scope"] == [read]
    assert (await callback(auth, "working-read", "text/html")).status_code == 200
    assert exchanges == [("basic-denial", basic), ("read-denial", read), ("working-read", read)]
    completed = (await connection_rows())[affected]
    assert completed["connected"]
    assert not completed["authorization_pending"]

    # An abandoned add-account window expires and its empty tile disappears.
    await api.admin.execute(
        "update app.calendar_connections set oauth_expires_at=now()-interval '1 second'"
        " where id=$1",
        other,
    )
    assert other not in await connection_rows()

    # Unconnected failed sign-ins stored by older servers opt into the same recovery.
    await api.admin.execute(
        "update app.calendar_connections set status='reauth_required',last_error=$2 where id=$1",
        other,
        "Calendar permission expired or was revoked; reconnect",
    )
    _, auth = await connect({"connection_id": other})
    assert auth["scope"] == [read]


@pytest.mark.parametrize("provider", ["google", "outlook"])
async def test_shared_calendar_selection_fetches_only_missing_folders(
    api: Api, monkeypatch, provider: str
):
    import hashlib
    import json

    from copilot_core import calendars
    from copilot_core.auth import Principal
    from copilot_core.calendars import CalendarClient, CalendarError

    owner, headers = api.user()
    _, foreign = api.user()
    await api.client.get("/v1/me", headers=headers)
    principal = Principal(owner, "", None)
    cid = uuid4()
    params = {"connection_id": str(cid)}
    path = f"/v1/calendars/{provider}"
    now = datetime.now(UTC)
    reads = []
    calendars_list = [
        {"id": "own", "name": "Personal", "account_label": "me@example.test"},
        {"id": "shared", "name": "Team", "is_shared": True},
    ]

    def event(folder):
        return {
            "calendar_id": folder,
            "instance_id": "same",
            "title": folder,
            "start": now.isoformat(),
            "end": (now + timedelta(hours=1)).isoformat(),
            "all_day": False,
            "series_id": None,
        }

    async def set_token(grant):
        async with api.svc.tx(principal) as conn:
            values = {
                "access_token": "shared" if grant else "basic",
                "refresh_token": "refresh",
                "expires_at": now.timestamp() + 3600,
                "shared_calendars_granted": grant,
            }
            cipher, version = await api.svc.crypto.encrypt(
                conn, owner, "calendar_connections:tokens", str(cid), json.dumps(values)
            )
            await conn.execute(
                "update app.calendar_connections set token_enc=$2,token_key_version=$3 where id=$1",
                cid,
                cipher,
                version,
            )

    # The old release could save both selections with only the first folder's events.
    selected = ["own", "shared"] if provider == "google" else ["own"]
    cache = {"calendars": calendars_list, "events": [event("own")]}
    async with api.svc.tx(principal) as conn:
        cipher, version = await api.svc.crypto.encrypt(
            conn, owner, "calendar_connections:cache", str(cid), json.dumps(cache)
        )
        await conn.execute(
            "insert into app.calendar_connections(id,user_id,profile_id,provider,status,"
            "selected_calendars,cache_enc,cache_key_version,last_sync_at)"
            " values ($1,$2,$2,$3,'active',$4,$5,$6,$7)",
            cid,
            owner,
            provider,
            selected,
            cipher,
            version,
            now,
        )
    await set_token(False)
    await api.svc.valkey.set("calendar:sync:" + str(cid), "1", ex=300)
    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda p: ProviderConfig(p, "id", "secret", "https://example.test/callback"),
    )
    list_calendars = AsyncMock(return_value=calendars_list)
    monkeypatch.setattr(CalendarClient, "calendars", list_calendars)

    folder_outage = False

    async def fetch(self, token, calendar_id, start, end):
        reads.append(calendar_id)
        if folder_outage and calendar_id == "own":
            raise CalendarError("Temporary outage", temporary=True)
        if calendar_id == "shared" and (
            folder_outage or (provider == "outlook" and token == "basic")
        ):
            raise CalendarError(
                "Microsoft denied access", event_access_denied=True, reauthorize=True, status=403
            )
        return [event(calendar_id)]

    monkeypatch.setattr(CalendarClient, "events", fetch)

    async def select(ids, retry=False):
        if retry:
            response = await api.client.post(
                path + "/selection/retry", headers=headers, params=params
            )
        else:
            response = await api.client.patch(
                path + "/selection", headers=headers, params=params, json={"calendar_ids": ids}
            )
        assert response.status_code == 200, response.text
        assert response.json()["selection_synced"]
        return response.json()

    async def visible():
        events = (await api.client.get("/v1/calendars/events", headers=headers)).json()["items"]
        return {e["calendar_id"] for e in events}

    if provider == "google":
        with monkeypatch.context() as scoped:
            scoped.setattr(calendars, "MAX_EVENTS", 1)
            limited = await select([], retry=True)
            assert "limit" in limited["sync_warning"]
            assert await visible() == {"own"}
        digest = hashlib.sha256(b"shared").hexdigest()
        await api.svc.valkey.delete(f"calendar:fill:{cid}:False:{digest}")
        reads.clear()
    response = (
        await select([], retry=True) if provider == "google" else await select(["own", "shared"])
    )
    assert response["selected_calendars"] == ["own", "shared"]
    assert reads == ["shared"]
    assert list_calendars.await_count == 0
    assert (
        await api.client.post(path + "/sync", headers=headers, params=params)
    ).status_code == 429
    assert (
        await api.client.post(path + "/selection/retry", headers=foreign, params=params)
    ).status_code == 404
    if provider == "outlook":
        assert response["sync_warning"]
        assert response["outlook_shared_consent_required"]
        assert await visible() == {"own"}
        # Existing clients use ordinary full refresh. A denied folder must not hide their mailbox.
        await api.svc.valkey.delete("calendar:sync:" + str(cid))
        refresh = await api.client.post(path + "/sync", headers=headers, params=params)
        assert refresh.status_code == 200, refresh.text
        assert refresh.json()["outlook_shared_consent_required"]
        assert await visible() == {"own"}
        rows = (await api.client.get("/v1/calendars", headers=headers)).json()["items"]
        row = next(r for r in rows if r["connection_id"] == str(cid))
        assert row["status"] == "active"
        assert row["last_error"]
        assert row["outlook_shared_consent_required"]
        # A newly granted scope can fill immediately, even within the original folder's cooldown.
        await set_token(True)
        reads.clear()
        assert "sync_warning" not in await select([], retry=True)
        assert reads == ["shared"]
    assert await visible() == {"own", "shared"}
    assert (await api.client.get("/v1/calendars/events", headers=foreign)).json()["items"] == []
    # A confirmed loss of folder access must survive another folder's transient failure.
    folder_outage = True
    await api.svc.valkey.delete("calendar:sync:" + str(cid))
    partial = await api.client.post(path + "/sync", headers=headers, params=params)
    assert partial.status_code == 200, partial.text
    assert partial.json()["synced_at"]
    assert "outlook_shared_consent_required" not in partial.json()
    assert await visible() == {"own"}
    folder_outage = False
    await api.svc.valkey.delete("calendar:sync:" + str(cid))
    recovered = await api.client.post(path + "/sync", headers=headers, params=params)
    assert recovered.status_code == 200, recovered.text
    assert await visible() == {"own", "shared"}
    reads.clear()
    await select(["shared", "own"])
    assert not reads
    await select(["own"])
    assert (await select([], retry=True))["selected_calendars"] == ["own"]
    rapid = await select(["own", "shared"])
    assert rapid["sync_warning"]
    assert not reads
    assert await visible() == {"own"}

    # Lost provider access removes the events but keeps the selected folder removable.
    list_calendars.return_value = calendars_list[:1]
    await api.svc.valkey.delete("calendar:sync:" + str(cid))
    refresh = await api.client.post(path + "/sync", headers=headers, params=params)
    assert refresh.status_code == 200
    assert refresh.json()["sync_warning"]
    assert await visible() == {"own"}
    rows = (await api.client.get("/v1/calendars", headers=headers)).json()["items"]
    row = next(r for r in rows if r["connection_id"] == str(cid))
    assert any(item["id"] == "shared" for item in row["calendars"])
    await select(["own"])
    rows = (await api.client.get("/v1/calendars", headers=headers)).json()["items"]
    row = next(r for r in rows if r["connection_id"] == str(cid))
    assert [item["id"] for item in row["calendars"]] == ["own"]
