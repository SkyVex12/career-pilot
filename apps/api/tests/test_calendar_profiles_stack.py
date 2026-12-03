"""Personal provider grants span the login's workspaces; call preparations belong to one."""

import asyncio
import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import httpx2
import pytest

from copilot_api.routes import ask, calendar, calendar_materials
from copilot_api.testing import Api
from copilot_core import ask as core_ask
from copilot_core import profiles
from copilot_core.auth import Principal

pytestmark = pytest.mark.stack
BASE = "/v1/calendars/google"


async def request(api: Api, headers, method: str, path: str, **kwargs) -> Any:
    response = await api.client.request(method, path, headers=headers, **kwargs)
    assert response.status_code == 200, response.text
    return response.json()


async def begin(api: Api, headers):
    grant = await request(api, headers, "POST", BASE + "/connect", params={"add_account": "true"})
    state = parse_qs(urlsplit(grant["authorization_url"]).query)["state"][0]
    return grant["connection_id"], state


async def finish(api: Api, state: str, mailbox: str):
    response = await api.client.get(BASE + "/callback", params={"state": state, "code": mailbox})
    assert response.status_code == 200, response.text


async def select_folders(api: Api, headers, connection: str, *folders: str):
    return await request(
        api,
        headers,
        "PATCH",
        BASE + "/selection",
        params={"connection_id": connection},
        json={"calendar_ids": list(folders)},
    )


@dataclass
class Calendars:
    owner: UUID
    workspace: UUID
    home: dict[str, str]
    work: dict[str, str]
    colleague: dict[str, str]
    primary: str
    secondary: str


@pytest.fixture
async def calendars(api: Api, monkeypatch) -> Calendars:
    owner, home = api.user("Calendar owner")
    colleague, other = api.user("Colleague")
    for h in (home, other):
        await request(api, h, "GET", "/v1/me")
    person = str(uuid4())
    workspace = await profiles.ensure(
        api.svc.pool, Principal(colleague, "Other", None), person, "Work"
    )
    assert (
        await profiles.ensure(api.svc.pool, Principal(owner, "Owner", None), person, "Work")
        == workspace
    )
    work = {**home, "X-Copilot-Profile": str(workspace)}
    shared = {**other, "X-Copilot-Profile": str(workspace)}
    for key, value in {
        "CLIENT_ID": "client",
        "CLIENT_SECRET": "secret",
        "REDIRECT_URI": "https://example.test/v1/calendars/google/callback",
    }.items():
        monkeypatch.setenv("COPILOT_CALENDAR_GOOGLE_" + key, value)
    now = datetime.now(UTC)

    def google(req):
        if req.url.path == "/token":
            name = parse_qs(req.content.decode())["code"][0]
            return httpx2.Response(
                200, json={"access_token": name, "refresh_token": name + "-refresh"}
            )
        if req.url.path == "/revoke":
            return httpx2.Response(200)
        mailbox = req.headers["Authorization"].removeprefix("Bearer ")
        if req.url.path.endswith("/calendarList"):
            return httpx2.Response(
                200,
                json={
                    "items": [
                        {"id": mailbox + "@example.test", "summary": "Home", "primary": True},
                        {"id": "team", "summary": "Team"},
                    ]
                },
            )
        if req.url.path.endswith("/events"):
            return httpx2.Response(
                200,
                json={
                    "items": [
                        {
                            "id": occurrence,
                            "summary": f"{mailbox} review",
                            "recurringEventId": "weekly",
                            "originalStartTime": {"dateTime": (now + delay).isoformat()},
                            "start": {"dateTime": (now + delay).isoformat()},
                            "end": {"dateTime": (now + delay + timedelta(minutes=30)).isoformat()},
                        }
                        for occurrence, delay in (
                            ("now", timedelta(minutes=5)),
                            ("next", timedelta(days=7)),
                        )
                    ]
                },
            )
        assert req.url.path.endswith("/events/now")
        return httpx2.Response(
            200,
            json={
                "id": "now",
                "summary": f"{mailbox} review",
                "recurringEventId": "weekly",
                "location": "Studio",
            },
        )

    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(google)),
    )
    primary, state = await begin(api, work)
    await finish(api, state, "main")
    secondary, state = await begin(api, home)
    await finish(api, state, "extra")
    # Select from a different workspace than the one that initiated each OAuth flow.
    await select_folders(api, home, primary, "team")
    await select_folders(api, work, secondary, "team")
    return Calendars(owner, workspace, home, work, shared, primary, secondary)


async def test_manual_sync_bypasses_only_local_cooldown_and_warms_selected_profile(
    api: Api, calendars: Calendars, monkeypatch
):
    c = calendars
    warm = AsyncMock()
    monkeypatch.setattr(calendar_materials, "sync_selected_materials", warm)
    params = {"connection_id": c.primary}
    await request(api, c.home, "POST", BASE + "/sync", params=params)
    automatic = await api.client.post(BASE + "/sync", headers=c.home, params=params)
    assert automatic.status_code == 429
    assert int(automatic.headers["Retry-After"]) > 0
    manual = {**params, "manual": "true"}
    refreshed = await request(api, c.work, "POST", BASE + "/sync", params=manual)
    assert refreshed["selection_synced"]
    assert refreshed["event_count"] == 2
    assert warm.await_count == 2
    _, account, workspace, provider, connection, rows = warm.await_args_list[-1].args
    assert (account.user_id, workspace.user_id, provider, str(connection)) == (
        c.owner,
        c.workspace,
        "google",
        c.primary,
    )
    assert {e["instance_id"] for e in rows} == {"now", "next"}
    await select_folders(api, c.work, c.primary, "team", "main@example.test")
    assert {r["calendar_id"] for r in warm.await_args_list[-1].args[-1]} == {"main@example.test"}
    assert (
        await api.client.post(BASE + "/sync", headers=c.colleague, params=manual)
    ).status_code == 404

    upstream_calls = 0

    def limited(req):
        nonlocal upstream_calls
        upstream_calls += 1
        return httpx2.Response(429, headers={"Retry-After": "90"})

    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(limited)),
    )
    for _ in range(2):
        limited_response = await api.client.post(BASE + "/sync", headers=c.home, params=manual)
        assert limited_response.status_code == 429
        assert 1 <= int(limited_response.headers["Retry-After"]) <= 90
        assert "provider" in limited_response.json()["detail"].lower()
    assert upstream_calls == 1
    assert (await request(api, c.work, "GET", "/v1/calendars/events"))["items"]


async def test_overlapping_manual_refresh_reuses_completed_provider_sync(
    api: Api, calendars: Calendars, monkeypatch
):
    entered, release = asyncio.Event(), asyncio.Event()
    original = calendar.refresh_selected
    calls = 0

    async def gated(*args, **kwargs):
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        return await original(*args, **kwargs)

    monkeypatch.setattr(calendar, "refresh_selected", gated)
    params = {"connection_id": calendars.primary, "manual": "true"}

    async def sync():
        return await request(api, calendars.home, "POST", BASE + "/sync", params=params)

    first = asyncio.create_task(sync())
    await asyncio.wait_for(entered.wait(), timeout=3)
    second = asyncio.create_task(sync())
    try:
        await asyncio.sleep(0.25)
    finally:
        release.set()
    results = await asyncio.gather(first, second)
    assert calls == 1
    assert all(
        result["event_count"] == 2 and result["selected_calendars"] == ["team"]
        for result in results
    )


async def test_one_login_has_the_same_grants_chooser_and_sources_in_each_workspace(
    api: Api, calendars: Calendars
):
    c = calendars
    personal = await request(api, c.home, "GET", "/v1/calendars?all_accounts=true")
    assert await request(api, c.work, "GET", "/v1/calendars?all_accounts=true") == personal
    google = [row for row in personal["items"] if row["provider"] == "google"]
    assert [(g["connection_id"], g["account_label"], g["selected_calendars"]) for g in google] == [
        (c.primary, "main@example.test", ["team"]),
        (c.secondary, "extra@example.test", ["team"]),
    ]
    grants = await request(api, c.colleague, "GET", "/v1/calendars?all_accounts=true")
    assert all(r["connection_id"] is None for r in grants["items"])
    work_events = await request(api, c.work, "GET", "/v1/calendars/events")
    home_events = await request(api, c.home, "GET", "/v1/calendars/events")
    for home, work in zip(home_events["items"], work_events["items"], strict=True):
        assert home["setup_version"] != work["setup_version"]
        assert {**home, "setup_version": work["setup_version"]} == work
    assert {e["connection_id"] for e in work_events["items"]} == {c.primary, c.secondary}
    assert (await request(api, c.colleague, "GET", "/v1/calendars/events"))["items"] == []
    source = next(
        s
        for s in await ask.calendar_sources(api.svc, Principal(c.owner, "", None), core_ask.Scope())
        if s["id"].startswith(c.primary)
    )
    source_url = "/v1/ask/sources/calendar/" + source["id"]
    assert (await request(api, c.home, "GET", source_url))["content"] == (
        await request(api, c.work, "GET", source_url)
    )["content"]
    assert (await api.client.get(source_url, headers=c.colleague)).status_code == 404
    params = {"connection_id": c.primary, "calendar_id": "team", "instance_id": "now"}
    for h in (c.home, c.work):
        assert (await request(api, h, "GET", BASE + "/event-details", params=params))[
            "location"
        ] == "Studio"
    for method, suffix, body in (
        ("GET", "/event-details", None),
        ("GET", "/context", None),
        ("PATCH", "/selection", {"calendar_ids": []}),
        ("POST", "/connect", None),
        ("POST", "/sync", None),
        ("DELETE", "", None),
    ):
        denied = await api.client.request(
            method, BASE + suffix, params=params, headers=c.colleague, json=body
        )
        assert denied.status_code == 404, denied.text
    await select_folders(api, c.home, c.secondary)
    assert {
        e["connection_id"]
        for e in (await request(api, c.work, "GET", "/v1/calendars/events"))["items"]
    } == {c.primary}
    await request(api, c.work, "DELETE", BASE, params={"connection_id": c.secondary})
    remaining = (await request(api, c.home, "GET", "/v1/calendars?all_accounts=true"))["items"]
    assert [r["connection_id"] for r in remaining if r["connected"]] == [c.primary]

    # OAuth grants belong to the login even when its access to the starting workspace is revoked.
    pending, state = await begin(api, c.work)
    await api.admin.execute(
        "update app.workspace_memberships set status='revoked'"
        " where account_id=$1 and workspace_id=$2",
        c.owner,
        c.workspace,
    )
    await finish(api, state, "new-mailbox")
    for path in ("/v1/calendars", "/v1/calendars/events", "/v1/meeting-preparation", source_url):
        assert (await api.client.get(path, headers=c.work)).status_code == 404
    still_available = (await request(api, c.home, "GET", "/v1/calendars?all_accounts=true"))[
        "items"
    ]
    assert {r["connection_id"] for r in still_available if r["connected"]} == {c.primary, pending}
    assert (await api.client.get(source_url, headers=c.colleague)).status_code == 404


async def test_occurrence_series_notes_and_linked_calls_are_personal_to_each_workspace(
    api: Api, calendars: Calendars
):
    c = calendars
    # A second login authorizes the same external mailbox in the same CoRuby workspace.
    own_grant, state = await begin(api, c.colleague)
    await finish(api, state, "main")
    assert own_grant not in (c.primary, c.secondary)
    await select_folders(api, c.colleague, own_grant, "team")

    async def save(h, connection, instance, **data):
        return await request(
            api,
            h,
            "PUT",
            BASE + "/context",
            params={"connection_id": connection},
            json={"calendar_id": "team", "instance_id": instance, **data},
        )

    async def detail(h, connection, instance):
        return await request(
            api,
            h,
            "GET",
            BASE + "/context",
            params={"connection_id": connection, "calendar_id": "team", "instance_id": instance},
        )

    individual = {"mode": "meeting", "employer_id": None, "agenda": "Only today's workspace call"}
    expected = []
    for h, connection, workspace, note in (
        (c.home, c.primary, c.owner, "Personal"),
        (c.work, c.primary, c.workspace, "Workspace"),
        (c.colleague, own_grant, c.workspace, "Colleague"),
    ):
        target = {"mode": "meeting", "employer_id": None, "agenda": note + " series"}
        assert (await detail(h, connection, "now"))["call_context"] is None
        await save(h, connection, "now", scope="series", call_context=target)
        sid = uuid4()
        await api.admin.execute(
            "insert into app.sessions(id,user_id,mode,store_transcript,started_at,ended_at) "
            "values($1,$2,'meeting',true,now()-interval '1 hour',now())",
            sid,
            workspace,
        )
        await request(api, h, "PUT", f"/v1/sessions/{sid}/notes", json={"text": note + " recap"})
        await save(h, connection, "now", session_id=str(sid), unfinished_actions=[note + " action"])
        expected.append((h, connection, target, note, str(sid)))
    await save(c.work, c.primary, "now", call_context=individual)
    for h, connection, target, note, sid in expected:
        current = await detail(h, connection, "now")
        current_target = individual if h == c.work else target
        assert current["call_context"] == current_target
        assert current["unfinished_actions"] == [note + " action"]
        assert current["session_id"] == sid
        assert (await detail(h, connection, "next"))["call_context"] == target
        events = (await request(api, h, "GET", "/v1/calendars/events"))["items"]
        assert (
            next(
                e for e in events if e["connection_id"] == connection and e["instance_id"] == "now"
            )["call_context"]
            == current_target
        )
        prep = (await request(api, h, "GET", "/v1/meeting-preparation?all_accounts=true"))["items"]
        now = next(e for e in prep if e["meeting"]["account_id"] == connection)
        assert now["linked_session_id"] == sid
        assert now["unfinished_actions"] == [note + " action"]
        assert {past["notes"] for past in now["previous"] if past["notes"]} == {note + " recap"}

    await save(c.home, c.primary, "now", scope="series", call_context=None)
    assert (await detail(c.home, c.primary, "next"))["call_context"] is None
    assert (await detail(c.work, c.primary, "next"))["call_context"] == expected[1][2]
    assert (await detail(c.colleague, own_grant, "next"))["call_context"] == expected[2][2]


async def test_reminders_combine_only_accessible_personal_setups_across_profiles(
    api: Api, calendars: Calendars
):
    c = calendars
    path = "/v1/calendars/interview-reminders"

    async def snapshot(headers):
        return (await request(api, headers, "GET", path))["items"]

    async def save(headers, instance, scope, target):
        await request(
            api,
            headers,
            "PUT",
            BASE + "/context",
            params={"connection_id": c.primary},
            json={
                "calendar_id": "team",
                "instance_id": instance,
                "scope": scope,
                "call_context": target,
            },
        )

    work_setup = {"mode": "standup", "employer_id": None, "agenda": "Private setup notes"}
    interview = {"mode": "interview", "application_id": None}
    action_path = "/v1/calendars/reminders"

    async def actions(headers):
        return (await request(api, headers, "GET", action_path))["items"]

    assert (await api.client.get(action_path)).status_code == 401
    assert await actions(c.colleague) == []
    assert (await api.client.get(path)).status_code == 401
    assert await snapshot(c.colleague) == []
    initial = await snapshot(c.home)
    assert len(initial) == 4
    initial_actions = await actions(c.home)
    assert len(initial_actions) == len(initial)
    for row in initial_actions:
        assert row["title"]
        assert not row["all_day"]
        assert row["setup_mode"] is None
        assert row["setup_profile_id"] is None
        assert datetime.fromisoformat(row["end"]) > datetime.fromisoformat(row["start"])
    assert all(
        set(item)
        == {
            "provider",
            "connection_id",
            "calendar_id",
            "instance_id",
            "start",
            "all_day",
            "title",
            "setup_mode",
        }
        and item["setup_mode"] is None
        and item["title"]
        for item in initial
    )
    # The selected profile does not affect reminder eligibility. A series Interview
    # beats Work on another profile, and one occurrence can opt out of the series.
    await save(c.work, "now", "series", interview)
    assert {
        (row["setup_mode"], row["setup_profile_id"])
        for row in await actions(c.home)
        if row["connection_id"] == c.primary
    } == {("interview", str(c.workspace))}
    await save(c.home, "now", "series", work_setup)
    await save(c.work, "now", "occurrence", None)
    resolved = await snapshot(c.home)
    assert await snapshot(c.work) == resolved
    actionable = await actions(c.work)
    assert actionable == await actions(c.home)
    assert [row["title"] for row in actionable] == [row["title"] for row in initial_actions]
    assert {
        (row["setup_mode"], row["setup_profile_id"])
        for row in actionable
        if row["connection_id"] == c.primary
    } == {("work", str(c.owner))}
    assert all((row["title"] == "") == (row["setup_mode"] is not None) for row in resolved)
    assert {(row["connection_id"], row["instance_id"]): row["setup_mode"] for row in resolved} == {
        (c.primary, "now"): "work",
        (c.primary, "next"): "interview",
        (c.secondary, "now"): None,
        (c.secondary, "next"): None,
    }
    # A colleague sharing the very same workspace and provider account cannot see our setups.
    own_grant, state = await begin(api, c.colleague)
    await finish(api, state, "main")
    await select_folders(api, c.colleague, own_grant, "team")
    separate = await snapshot(c.colleague)
    assert all(row["setup_profile_id"] is None for row in await actions(c.colleague))
    assert len(separate) == 2
    assert all(row["connection_id"] == own_grant and row["setup_mode"] is None for row in separate)

    await api.admin.execute(
        "update app.workspace_memberships set status='revoked'"
        " where account_id=$1 and workspace_id=$2",
        c.owner,
        c.workspace,
    )
    remaining = await snapshot(c.home)
    assert {row["setup_mode"] for row in remaining if row["connection_id"] == c.primary} == {"work"}


async def test_reminders_drop_stale_targets_and_inaccessible_calendars(
    api: Api, calendars: Calendars
):
    c = calendars
    path = "/v1/calendars/interview-reminders"
    application = uuid4()
    await api.admin.execute(
        "insert into app.applications(id,user_id,company,role,jd_text)"
        " values($1,$2,'Interview company','Role','JD')",
        application,
        c.workspace,
    )
    await request(
        api,
        c.work,
        "PUT",
        BASE + "/context",
        params={"connection_id": c.primary},
        json={
            "calendar_id": "team",
            "instance_id": "now",
            "call_context": {"mode": "interview", "application_id": str(application)},
        },
    )
    first = (await request(api, c.home, "GET", path))["items"]
    assert [r["setup_mode"] for r in first if r["setup_mode"]] == ["interview"]
    await api.admin.execute("delete from app.applications where id=$1", application)
    assert all(r["setup_mode"] is None for r in (await request(api, c.home, "GET", path))["items"])
    actions = (await request(api, c.home, "GET", "/v1/calendars/reminders"))["items"]
    assert all(row["setup_profile_id"] is None for row in actions)
    # Deselected calendars and revoked connections may have a previous sync on disk.
    await select_folders(api, c.home, c.primary)
    assert {r["connection_id"] for r in (await request(api, c.work, "GET", path))["items"]} == {
        c.secondary
    }
    await api.admin.execute(
        "update app.calendar_connections set status='reauth_required' where id=$1",
        UUID(c.secondary),
    )
    assert await request(api, c.work, "GET", path) == {"items": []}
    assert await request(api, c.work, "GET", "/v1/calendars/reminders") == {"items": []}


async def test_reminders_only_read_synced_available_sources_and_keep_all_day_dates(
    api: Api, calendars: Calendars, monkeypatch
):
    c = calendars
    local_date = (datetime.now(UTC) + timedelta(days=1)).date().isoformat()
    async with api.svc.tx(Principal(c.owner, "Owner", None)) as conn:
        row = await calendar.connection(conn, "google", c.owner, UUID(c.primary))
        cache = await calendar.cache_of(api.svc, conn, c.owner, row)
        event = {**cache["events"][0], "all_day": True, "start_date": local_date}
        folders = ["team", "removed", "unavailable", "needs-consent", "never-synced"]
        cache.update(
            calendars=[
                {"id": folder, "name": folder, "unavailable": folder == "unavailable"}
                for folder in folders
                if folder != "removed"
            ],
            events=[{**event, "calendar_id": folder} for folder in folders],
            synced_calendars=folders[:-1],
            shared_consent_calendars=["needs-consent"],
        )
        sealed, version = await api.svc.crypto.encrypt(
            conn, c.owner, "calendar_connections:cache", c.primary, json.dumps(cache)
        )
        await conn.execute(
            "update app.calendar_connections set selected_calendars=$2,cache_enc=$3,"
            " cache_key_version=$4 where id=$1",
            row["id"],
            folders,
            sealed,
            version,
        )

    def unexpected_request():
        pytest.fail("Reading reminders must use the existing sync snapshot")

    monkeypatch.setattr(calendar, "provider_http", unexpected_request)
    timed = await api.client.get("/v1/calendars/reminders", headers=c.home)
    assert timed.status_code == 200, timed.text
    assert timed.headers["cache-control"] == "private, no-store"
    assert all(e["connection_id"] != c.primary and not e["all_day"] for e in timed.json()["items"])
    response = await api.client.get("/v1/calendars/interview-reminders", headers=c.home)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    events = [e for e in response.json()["items"] if e["connection_id"] == c.primary]
    assert len(events) == 1
    assert (events[0]["calendar_id"], events[0]["all_day"], events[0]["start"]) == (
        "team",
        True,
        local_date,
    )
