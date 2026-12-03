"""Personal provider grants span the login's workspaces; call preparations belong to one."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import httpx2
import pytest

from copilot_api.routes import ask, calendar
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
