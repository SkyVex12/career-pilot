"""Calendar materials stay with one login, workspace, event and private call."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import httpx2
import pytest

from copilot_api.routes import calendar, calendar_materials
from copilot_api.testing import Api
from copilot_core import calendars, keys, profiles
from copilot_core.auth import Principal
from copilot_core.calendar_materials import CalendarMaterialsClient

pytestmark = pytest.mark.stack
BASE = "/v1/calendars/google"
PREFS = "/v1/calendars/preferences"


def test_long_meeting_link_keeps_the_invitation_intact():
    body = "a" * 4900
    text = calendar_materials.invitation_text(
        {
            "organizer": "Ada",
            "attendees": ["Jules", "Zara"],
            "description": body,
            "meeting_url": "https://example.test/" + "x" * 3900,
        }
    )
    assert text == f"Organizer: Ada\nAttendees: Jules, Zara\nInvitation: {body}"


async def test_calendar_invitation_and_attachments_private_import_live_call_and_clear(
    api: Api, monkeypatch
):
    owner, headers = api.user()
    guest, other_headers = api.user()
    for h in (headers, other_headers):
        assert (await api.client.get("/v1/me", headers=h)).status_code == 200
    project = await profiles.ensure(api.svc.pool, Principal(owner, "", None), str(uuid4()), "Work")
    workspace = {**headers, "X-Copilot-Profile": str(project)}
    for name in ("CLIENT_ID", "CLIENT_SECRET"):
        monkeypatch.setenv("COPILOT_CALENDAR_GOOGLE_" + name, "configured")
    monkeypatch.setenv(
        "COPILOT_CALENDAR_GOOGLE_REDIRECT_URI", "https://example.test/v1/calendars/google/callback"
    )
    connection = uuid4()
    params = {"connection_id": str(connection), "calendar_id": "work", "instance_id": "first"}
    tokens = {
        "access_token": "a",
        "refresh_token": "r",
        "expires_at": 8e10,
        "event_files_granted": True,
    }
    cache = {
        "calendars": [{"id": "work", "name": "Work"}],
        "events": [
            {
                "instance_id": item,
                "calendar_id": "work",
                "title": "Meeting",
                "series_id": "series",
                "start": "2026-06-01T12:00:00Z",
                "end": "2026-06-01T13:00:00Z",
                "all_day": False,
            }
            for item in ("first", "second")
        ],
    }
    async with api.svc.tx(Principal(owner, "", None)) as conn:
        protected_cache, cv = await api.svc.crypto.encrypt(
            conn, owner, "calendar_connections:cache", str(connection), json.dumps(cache)
        )
        protected_tokens, tv = await api.svc.crypto.encrypt(
            conn, owner, "calendar_connections:tokens", str(connection), json.dumps(tokens)
        )
        await conn.execute(
            "insert into app.calendar_connections(id,user_id,provider,status,"
            "selected_calendars,cache_enc,cache_key_version,token_enc,token_key_version)"
            " values($1,$2,'google','active',array['work'],$3,$4,$5,$6)",
            connection,
            owner,
            protected_cache,
            cv,
            protected_tokens,
            tv,
        )
    meeting_link = "https://teams.microsoft.com/meet/" + "a" * 800
    event = AsyncMock(
        return_value={
            "title": "Launch",
            "start": "2026-06-01T12:00:00Z",
            "end": "2026-06-01T13:00:00Z",
            "all_day": False,
            "is_recurring": True,
            "meeting_url": meeting_link,
            "location": "Room 4",
            "description": "Review the launch calendar.",
            "organizer": "Ada",
            "attendees": ["Jules", "Zara"],
        }
    )
    listings = AsyncMock(
        return_value=[
            {"id": "photo", "name": "logo.png", "mime_type": "image/png", "size": 16},
            {"id": "fees", "name": "pricing.csv", "mime_type": "text/csv", "size": 23},
            {
                "id": "large",
                "name": "large.pdf",
                "mime_type": "application/pdf",
                "size": 100_000_000,
            },
        ]
    )
    content = AsyncMock(return_value=b"Client,Cost\nAcme,42")
    for method, mock in (
        ("event_details", event),
        ("event_attachments", listings),
        ("attachment_bytes", content),
    ):
        monkeypatch.setattr(CalendarMaterialsClient, method, mock)
    path = BASE + "/materials"

    async def request(method, path=path, h=workspace, p=params, **kwargs):
        return await api.client.request(method, path, headers=h, params=p, **kwargs)

    initial = await request("GET")
    assert initial.status_code == 200
    assert initial.json()["auto_import_materials"]
    assert (await request("GET", h=other_headers)).status_code == 404
    assert (
        await request("POST", p={**params, "calendar_id": "unselected"}, json={})
    ).status_code == 404
    for body in (
        {"thread_id": "unrelated"},
        {"thread_id": None},
        {"automatic": True, "thread_id": "id"},
    ):
        assert (await request("POST", json=body)).status_code == 422
    assert (await request("POST", p={**params, "thread_id": "id"}, json={})).status_code == 422
    assert (
        await request("POST", BASE + "/mail-threads/search", json={"query": "topic"})
    ).status_code == 404
    event.assert_not_awaited()
    imported = await request("POST", json={"automatic": True})
    assert imported.status_code == 200, imported.text
    result = imported.json()
    mid = result["calendar_material_id"]
    assert mid
    assert result["imported"]
    assert result["invitation_included"]
    assert [(a["name"], a["status"]) for a in result["attachments"]] == [
        ("logo.png", "unsupported"),
        ("pricing.csv", "imported"),
        ("large.pdf", "unavailable"),
    ]
    assert "42" not in json.dumps(result["attachments"])
    assert content.await_count == 1
    assert {"thread", "thread_warning", "mail_threads_granted"}.isdisjoint(result)
    event.assert_awaited_once_with("a", "work", "first", event_details_granted=None)
    listings.assert_awaited_once_with("a", "work", "first")
    assert (await request("POST", json={"automatic": True})).json()["calendar_material_id"] == mid
    assert event.await_count == 1
    assert (await request("GET", BASE + "/context")).json()["calendar_material_id"] == mid
    assert (await request("GET", h=headers)).json()["calendar_material_id"] is None
    assert (await request("GET", p={**params, "instance_id": "second"})).json()[
        "calendar_material_id"
    ] is None
    cipher = await api.admin.fetchval(
        "select content_enc from app.calendar_event_materials where id=$1", UUID(mid)
    )
    assert b"Review the launch calendar" not in cipher
    assert b"pricing.csv" not in cipher

    sid = uuid4()
    session_state = keys.sess_state(sid)
    live = f"/v1/calendars/materials/{mid}/call-context"
    live_params = {"session_id": str(sid)}
    await api.svc.valkey.hset(
        session_state,
        mapping={
            "user_id": str(project),
            "account_id": str(owner),
            "status": "active",
            "calendar_material_id": mid,
        },
    )
    assert (await request("GET", live, p=live_params)).status_code == 404
    await api.admin.execute(
        "insert into app.sessions(id,user_id,payer_account_id,created_by_account_id,"
        "admission_state,mode,store_transcript,started_at) "
        "values($1,$2,$3,$3,'active','meeting',false,now())",
        sid,
        project,
        owner,
    )
    await api.admin.execute(
        "insert into app.session_seats(id,user_id,session_id,host_account_id,guest_id,"
        "host_name,guest_name,guest_email,mode,status,expires_at) values "
        "($1,$2,$3,$4,$5,'Host','Guest','guest@example.test','meeting','admitted',$6)",
        uuid4(),
        project,
        sid,
        owner,
        guest,
        datetime.now(UTC) + timedelta(minutes=2),
    )
    assert (await request("GET", live, p=live_params)).status_code == 409
    await api.admin.execute(
        "update app.session_seats set status='invited' where session_id=$1", sid
    )
    assert (await request("GET", live, h=headers, p=live_params)).status_code == 404
    assert (await request("GET", live, h=other_headers, p=live_params)).status_code == 404
    no_id = live.replace(mid, str(uuid4()))
    assert (await request("GET", no_id, p=live_params)).status_code == 404
    await api.admin.execute(
        "update app.sessions set private_context_account_id=$2 where id=$1", sid, guest
    )
    assert (await request("GET", live, p=live_params)).status_code == 404
    await api.admin.execute(
        "update app.sessions set private_context_account_id=null where id=$1", sid
    )
    # The preference belongs to the login, including imports created in a shared workspace.
    assert (await request("GET", PREFS, p={})).json() == {
        "sync_invitation_materials": True,
        "excluded_event_count": 0,
    }
    switched_off = await request(
        "PUT", PREFS, p={}, h=headers, json={"sync_invitation_materials": False}
    )
    assert switched_off.status_code == 200
    assert (await request("GET", PREFS, p={})).json()["sync_invitation_materials"] is False
    assert (await request("GET", PREFS, p={}, h=other_headers)).json()[
        "sync_invitation_materials"
    ] is True
    assert (
        await request("PATCH", "/v1/me/settings", p={}, json={"timezone": "UTC"})
    ).status_code == 200
    assert (await request("GET", live, p=live_params)).status_code == 404
    context = (await request("GET", BASE + "/context")).json()
    assert context["calendar_material_id"] is None
    assert not context["auto_import_materials"]
    before = event.await_count
    for method, body in (("GET", None), ("POST", {}), ("POST", {"automatic": True})):
        masked = await request(method, **({"json": body} if body is not None else {}))
        assert masked.status_code == 200
        assert not masked.json()["sync_invitation_materials"]
        assert not masked.json()["auto_import_materials"]
        assert not masked.json()["imported"]
        assert masked.json()["calendar_material_id"] is None
        assert masked.json()["attachments"] == []
    assert event.await_count == before
    assert (
        await request("PUT", PREFS, p={}, json={"sync_invitation_materials": True})
    ).status_code == 200
    assert (await request("GET", "/v1/me", p={})).json()["settings"]["timezone"] == "UTC"
    released = await request("GET", live, p=live_params)
    assert released.status_code == 200, released.text
    assert "no-store" in released.headers["cache-control"]
    answer = released.json()["text"]
    for part in (
        "Meeting: Launch",
        "Starts: 2026-06-01T12:00:00Z",
        "Ends: 2026-06-01T13:00:00Z",
        "All day: No",
        "Recurring: Yes",
        "Meeting link: " + meeting_link,
        "Organizer: Ada",
        "Attendees: Jules, Zara",
        "Location: Room 4",
        "Invitation: Review the launch calendar.",
        "pricing.csv",
        "42",
    ):
        assert part in answer
    assert "logo.png" not in answer
    assert (
        await api.admin.fetchval(
            "select private_context_account_id from app.sessions where id=$1", sid
        )
        == owner
    )
    assert (
        await api.admin.fetchval("select status from app.session_seats where session_id=$1", sid)
        == "removed"
    )
    assert await api.svc.valkey.hget(session_state, "sharing") in (b"0", "0")
    listings.side_effect = calendars.CalendarError(
        "Provider unavailable", status=503, temporary=True
    )
    partial = await request("POST", json={})
    assert partial.status_code == 503
    assert "last import was kept" in partial.text
    assert answer == (await request("GET", live, p=live_params)).json()["text"]
    listings.side_effect = None
    content.side_effect = calendars.CalendarError(
        "Download unavailable", status=503, temporary=True
    )
    partial = await request("POST", json={})
    assert partial.status_code == 200
    assert "last imported" in partial.json()["attachments"][1]["reason"]
    assert "42" in (await request("GET", live, p=live_params)).json()["text"]
    content.side_effect = None
    # A token refresh can narrow optional grants without disconnecting this calendar.
    async with api.svc.tx(Principal(owner, "", None)) as conn:
        sealed, version = await api.svc.crypto.encrypt(
            conn,
            owner,
            "calendar_connections:tokens",
            str(connection),
            json.dumps({**tokens, "event_files_granted": False}),
        )
        await conn.execute(
            "update app.calendar_connections set token_enc=$2,token_key_version=$3 where id=$1",
            connection,
            sealed,
            version,
        )
    narrowed = await request("GET", live, p=live_params)
    assert narrowed.status_code == 200
    assert "Review the launch calendar" in narrowed.json()["text"]
    assert "pricing.csv" not in narrowed.json()["text"]
    before_files = listings.await_count
    refreshed = (await request("POST", json={})).json()
    assert refreshed["attachment_warning"]
    assert listings.await_count == before_files
    await api.admin.execute("update app.sessions set ended_at=now() where id=$1", sid)
    assert (await request("GET", live, p=live_params)).status_code == 404
    before = event.await_count
    cleared = await request("DELETE")
    assert not cleared.json()["imported"]
    assert not cleared.json()["auto_import_materials"]
    assert (await request("POST", json={"automatic": True})).json()["calendar_material_id"] is None
    assert event.await_count == before
    assert (await request("GET", BASE + "/context")).json()["auto_import_materials"] is False
    assert (await request("POST", json={})).json()["imported"]
    # A delayed first import for another occurrence cannot undo a concurrent opt-out.
    entered, resume = asyncio.Event(), asyncio.Event()

    async def delayed(*args, **kwargs):
        entered.set()
        await resume.wait()
        return {"title": "Second meeting"}

    event.side_effect = delayed
    second = {**params, "instance_id": "second"}
    pending = asyncio.create_task(request("POST", p=second, json={"automatic": True}))
    await asyncio.wait_for(entered.wait(), 5)
    try:
        assert (await request("DELETE", p=second)).status_code == 200
    finally:
        resume.set()
    late = await pending
    assert late.status_code == 200
    assert not late.json()["imported"]
    assert not late.json()["auto_import_materials"]
    # Calendar sync alone imports a newly attached HTML document and honors the
    # explicit opt-out on the other occurrence, even when that event also has files.
    async with api.svc.tx(Principal(owner, "", None)) as conn:
        restored, tv = await api.svc.crypto.encrypt(
            conn, owner, "calendar_connections:tokens", str(connection), json.dumps(tokens)
        )
        await conn.execute(
            "update app.calendar_connections set token_enc=$2,token_key_version=$3 where id=$1",
            connection,
            restored,
            tv,
        )
    incoming = [
        {**row, "has_attachments": True, "source_version": "etag-2"} for row in cache["events"]
    ]
    incoming.append({**incoming[0], "instance_id": "new-event"})
    monkeypatch.setattr(
        calendars.CalendarClient, "calendars", AsyncMock(return_value=cache["calendars"])
    )
    monkeypatch.setattr(calendars.CalendarClient, "events", AsyncMock(return_value=incoming))
    event.side_effect = None
    listings.return_value = [
        {"id": "html", "name": "Interview.html", "mime_type": "text/html", "size": 37}
    ]
    content.return_value = b"<h1>Interview brief</h1><p>React</p>"
    before_downloads = content.await_count
    sync = await request(
        "POST", BASE + "/sync", p={"connection_id": str(connection), "manual": "true"}
    )
    assert sync.status_code == 200, sync.text
    assert content.await_count == before_downloads + 2
    new_params = {**params, "instance_id": "new-event"}
    for p in (params, new_params):
        assert (await request("GET", p=p)).json()["attachments"] == [
            {"name": "Interview.html", "status": "imported"}
        ]
        assert (await request("POST", p=p, json={"automatic": True})).json()["imported"]
    assert content.await_count == before_downloads + 2
    assert not (await request("GET", p=second)).json()["imported"]
    assert not (await request("GET", p=new_params, h=headers)).json()["imported"]
    # Excluding the same occurrence in two profiles still represents one event in Settings.
    assert (await request("DELETE", p=second, h=headers)).status_code == 200
    assert (await request("GET", PREFS, p={}, h=headers)).json()["excluded_event_count"] == 1
    for enabled in (False, True):
        changed = await request("PUT", PREFS, p={}, json={"sync_invitation_materials": enabled})
        assert changed.json()["excluded_event_count"] == 1
    assert (await request("DELETE", PREFS + "/exclusions", h=other_headers, p={})).json()[
        "excluded_event_count"
    ] == 0
    assert not (await request("GET", p=second)).json()["auto_import_materials"]
    restored_prefs = await request("DELETE", PREFS + "/exclusions", h=headers, p={})
    assert restored_prefs.json() == {"sync_invitation_materials": True, "excluded_event_count": 0}
    assert (await request("GET", p=second)).json()["auto_import_materials"]
    assert (await request("GET", p=second, h=headers)).json()["auto_import_materials"]
    assert (await request("GET", p=new_params)).json()["imported"]
    # Switching off in Settings while the provider is responding must prevent storage.
    entered.clear()
    resume.clear()
    event.side_effect = delayed
    pending = asyncio.create_task(request("POST", p=second, json={"automatic": True}))
    await asyncio.wait_for(entered.wait(), 5)
    try:
        assert (
            await request("PUT", PREFS, p={}, json={"sync_invitation_materials": False})
        ).status_code == 200
    finally:
        resume.set()
    late = await pending
    assert late.status_code == 200
    assert not late.json()["imported"]
    assert not late.json()["sync_invitation_materials"]
    before = event.await_count
    assert (
        await request(
            "POST", BASE + "/sync", p={"connection_id": str(connection), "manual": "true"}
        )
    ).status_code == 200
    assert event.await_count == before
    await request("PUT", PREFS, p={}, json={"sync_invitation_materials": True})
    assert (await request("GET", p=second)).json()["calendar_material_id"] is None
    await api.svc.valkey.delete(session_state)


async def test_google_file_consent_is_scoped_to_original_account_and_rejects_mailbox_access(
    api: Api, monkeypatch
):
    owner, h = api.user()
    assert (await api.client.get("/v1/me", headers=h)).status_code == 200
    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda provider: calendars.ProviderConfig(
            provider, "client", "secret", "https://example.test/v1/calendars/google/callback"
        ),
    )

    redeemed = []

    def google(request):
        if request.url.path == "/token":
            code = parse_qs(request.content.decode())["code"][0]
            scopes: list[str] = list(calendars.GOOGLE_SCOPES)
            redeemed.append(code)
            if code in {"grant-files", "wrong"}:
                scopes.append(calendars.GOOGLE_FILES_SCOPE)
            return httpx2.Response(
                200,
                json={"access_token": code, "refresh_token": "refresh", "scope": " ".join(scopes)},
            )
        assert request.url.path.endswith("/calendarList")
        address = (
            "other@example.test"
            if request.headers["authorization"] == "Bearer wrong"
            else "me@example.test"
        )
        return httpx2.Response(
            200, json={"items": [{"id": address, "summary": "Mine", "primary": True}]}
        )

    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(google)),
    )

    async def begin(args):
        response = await api.client.post(BASE + "/connect", headers=h, params=args)
        assert response.status_code == 200, response.text
        grant = response.json()
        return grant["connection_id"], parse_qs(urlsplit(grant["authorization_url"]).query)

    async def finish(auth, code):
        return await api.client.get(
            BASE + "/callback", params={"state": auth["state"][0], "code": code}
        )

    connection, auth = await begin({})
    assert set(auth["scope"][0].split()) == set(calendars.GOOGLE_SCOPES)
    assert (await finish(auth, "basic")).status_code == 200
    await api.admin.execute(
        "update app.calendar_connections set selected_calendars=array['me@example.test']"
        " where id=$1",
        UUID(connection),
    )
    row_id = uuid4()
    await api.admin.execute(
        "insert into app.calendar_event_materials(id,connection_id,profile_id,account_id,"
        "calendar_id,instance_id) values($1,$2,$3,$3,'me@example.test','meeting')",
        row_id,
        UUID(connection),
        owner,
    )
    ref = {"connection_id": connection}
    for unsupported in ({"mail_threads": True}, {"scope": "Mail.Read"}):
        response = await api.client.post(
            BASE + "/connect", headers=h, params={**ref, **unsupported}
        )
        assert response.status_code == 422
    assert (
        await api.admin.fetchval(
            "select oauth_nonce from app.calendar_connections where id=$1", UUID(connection)
        )
        is None
    )
    # An earlier unfinished consent cannot exchange a code with mailbox permissions.
    _, auth = await begin({**ref, "event_files": True})
    key = calendars.state_key(auth["state"][0])
    state = json.loads(await api.svc.valkey.get(key))
    await api.svc.valkey.set(key, json.dumps({**state, "mail_threads": True}), ex=60)
    assert (await finish(auth, "obsolete")).status_code == 400
    assert "obsolete" not in redeemed
    _, auth = await begin({**ref, "event_files": True})
    assert set(auth["scope"][0].split()) == {*calendars.GOOGLE_SCOPES, calendars.GOOGLE_FILES_SCOPE}
    assert (await finish(auth, "basic")).status_code == 403
    _, auth = await begin({**ref, "event_files": True})
    assert (await finish(auth, "grant-files")).status_code == 200
    _, auth = await begin({**ref, "event_files": True})
    assert (await finish(auth, "wrong")).status_code == 409
    item = next(
        i
        for i in (await api.client.get("/v1/calendars", headers=h)).json()["items"]
        if i["connection_id"] == connection
    )
    assert "mail_threads_granted" not in item
    assert item["event_files_granted"]
    assert item["selected_calendars"] == ["me@example.test"]
    assert (
        await api.admin.fetchval("select id from app.calendar_event_materials where id=$1", row_id)
        == row_id
    )
    _, auth = await begin(ref)
    assert (await finish(auth, "wrong")).status_code == 200
    assert (
        await api.admin.fetchval("select id from app.calendar_event_materials where id=$1", row_id)
        is None
    )
