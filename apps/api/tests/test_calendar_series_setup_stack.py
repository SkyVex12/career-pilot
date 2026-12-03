"""Exercise recurring call setup through the public calendar endpoints and encrypted snapshots."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx2
import pytest

from apps.api.tests.test_calendar_stack import seed_agenda_connections
from copilot_api.routes import calendar
from copilot_api.testing import Api
from copilot_core.auth import Principal
from copilot_core.calendars import ProviderConfig

pytestmark = pytest.mark.stack


@pytest.mark.parametrize("provider", ["google", "outlook"])
async def test_recurring_setup_scopes_follow_the_original_slot_and_preserve_preparation(
    api: Api, provider: str, monkeypatch
) -> None:
    owner, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    first, second = uuid4(), uuid4()
    now = datetime.now(UTC)
    path = f"/v1/calendars/{provider}/context"

    def event(name: str, scheduled: int, displayed: int, folder: str = "team"):
        start = now + timedelta(days=displayed)
        return {
            "calendar_id": folder,
            "instance_id": name,
            "title": "Design review",
            "start": start.isoformat(),
            "end": (start + timedelta(hours=1)).isoformat(),
            "all_day": False,
            "series_id": "weekly",
            "series_start": (now + timedelta(days=scheduled)).isoformat(),
        }

    # Moving a meeting across the anchor must preserve its position in the series.
    earlier = event("earlier", -2, 3)
    anchor = event("anchor", 0, -4)
    # Old snapshots only retained the displayed slot of a moved meeting.
    original = anchor.pop("series_start")
    later = event("later", 1, -3)
    events = [
        earlier,
        anchor,
        later,
        event("anchor", 0, 2, "shared"),
        {**event("one-off", 0, 0), "series_id": None},
        {**event("other-series", 0, 0), "series_id": "other"},
    ]
    reads = []

    def provider_event(request):
        assert request.url.path.endswith("/calendars/team/events/anchor")
        assert request.headers["Authorization"] == "Bearer existing-grant"
        reads.append(request)
        metadata = (
            {"recurringEventId": "weekly", "originalStartTime": {"dateTime": original}}
            if provider == "google"
            else {"seriesMasterId": "weekly", "originalStart": original}
        )
        return httpx2.Response(200, json={"id": "anchor", **metadata})

    monkeypatch.setattr(
        calendar,
        "config_of",
        lambda p: ProviderConfig(p, "client", "secret", "https://example.test/callback"),
    )
    monkeypatch.setattr(
        calendar,
        "provider_http",
        lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(provider_event)),
    )

    async def sync_snapshot():
        cache = {"calendars": [{"id": f, "name": f} for f in ("team", "shared")], "events": events}
        async with api.svc.tx(Principal(owner, "Owner", None)) as conn:
            for number, connection in enumerate((first, second), 1):
                sealed, version = await api.svc.crypto.encrypt(
                    conn, owner, "calendar_connections:cache", str(connection), json.dumps(cache)
                )
                tokens, token_version = await api.svc.crypto.encrypt(
                    conn,
                    owner,
                    "calendar_connections:tokens",
                    str(connection),
                    json.dumps(
                        {"access_token": "existing-grant", "expires_at": now.timestamp() + 3600}
                    ),
                )
                await conn.execute(
                    "insert into app.calendar_connections(id,user_id,profile_id,provider,status,"
                    "account_number,selected_calendars,cache_enc,cache_key_version,"
                    "token_enc,token_key_version) "
                    "values($1,$2,$2,$3,'active',$4,array['team','shared'],$5,$6,$7,$8) "
                    "on conflict (id) do update set cache_enc=excluded.cache_enc,"
                    "cache_key_version=excluded.cache_key_version",
                    connection,
                    owner,
                    provider,
                    number,
                    sealed,
                    version,
                    tokens,
                    token_version,
                )

    async def save(occurrence: str, agenda: str | None, scope: str | None = None):
        setup = {"mode": "meeting", "employer_id": None, "agenda": agenda} if agenda else None
        response = await api.client.put(
            path,
            headers=headers,
            params={"connection_id": str(first)},
            json={
                "calendar_id": "team",
                "instance_id": occurrence,
                "call_context": setup,
                **({"scope": scope} if scope else {}),
            },
        )
        assert response.status_code == 200, response.text

    async def detail(occurrence: str):
        response = await api.client.get(
            path,
            headers=headers,
            params={"connection_id": str(first), "calendar_id": "team", "instance_id": occurrence},
        )
        assert response.status_code == 200, response.text
        return response.json()

    async def agendas():
        response = await api.client.get("/v1/calendars/events", headers=headers)
        assert response.status_code == 200, response.text
        items = response.json()["items"]
        for item in items:
            assert item["supports_series_setup"] is (item["instance_id"] != "one-off")
            if item["connection_id"] == str(second) or item["calendar_id"] == "shared":
                assert item["call_context"] is None
        return {
            e["instance_id"]: (e["call_context"] or {}).get("agenda")
            for e in items
            if e["connection_id"] == str(first) and e["calendar_id"] == "team"
        }

    await sync_snapshot()
    assert (await detail("one-off"))["supports_series_setup"] is False
    session = uuid4()
    await api.admin.execute(
        "insert into app.sessions(id,user_id,mode,store_transcript,started_at,ended_at) "
        "values($1,$2,'meeting',false,$3,$4)",
        session,
        owner,
        now - timedelta(hours=1),
        now,
    )
    notes = await api.client.put(
        path,
        headers=headers,
        params={"connection_id": str(first)},
        json={
            "calendar_id": "team",
            "instance_id": "anchor",
            "session_id": str(session),
            "unfinished_actions": ["Send minutes"],
        },
    )
    assert notes.status_code == 200, notes.text
    assert (await detail("anchor"))["setup_scope"] is None

    # An old client omitting scope still writes exactly one occurrence.
    await save("earlier", "One meeting")
    assert (await detail("earlier"))["setup_scope"] == "occurrence"
    assert (await detail("later"))["call_context"] is None
    await save("anchor", "Whole series", "series")
    assert await agendas() == {
        "earlier": "Whole series",
        "anchor": "Whole series",
        "later": "Whole series",
        "one-off": None,
        "other-series": None,
    }
    assert (await detail("earlier"))["setup_scope"] == "series"

    await save("later", "Old override")
    assert not reads
    await save("anchor", "From here", "following")
    assert len(reads) == 1
    assert (await detail("anchor"))["call_context"]["agenda"] == "From here"
    # Another provider occurrence arrives only after the scoped edit.
    future = event("new", 6, 6)
    del future["series_start"]  # Also exercise older snapshots containing only the displayed start.
    events.append(future)
    anchor["series_start"] = original  # A later ordinary sync returns the provider's original slot.
    await sync_snapshot()
    assert await agendas() == {
        "earlier": "Whole series",
        "anchor": "From here",
        "later": "From here",
        "new": "From here",
        "one-off": None,
        "other-series": None,
    }
    assert (await detail("new"))["setup_scope"] == "following"
    await save("anchor", None, "occurrence")
    assert (await detail("anchor"))["call_context"] is None
    assert (await detail("later"))["call_context"]["agenda"] == "From here"
    await save("earlier", "Replacement", "series")
    assert (await detail("anchor"))["call_context"]["agenda"] == "Replacement"
    await save("anchor", None, "following")
    assert len(reads) == 1
    assert await agendas() == {
        "earlier": "Replacement",
        "anchor": None,
        "later": None,
        "new": None,
        "one-off": None,
        "other-series": None,
    }
    await save("later", "Final override")
    await save("anchor", None, "series")
    assert all(value is None for value in (await agendas()).values())
    saved = await detail("anchor")
    assert saved["session_id"] == str(session)
    assert saved["unfinished_actions"] == ["Send minutes"]
    assert saved["supports_series_setup"] is True
    assert saved["is_recurring"] is True
    invalid = await api.client.put(
        path,
        headers=headers,
        params={"connection_id": str(first)},
        json={
            "calendar_id": "team",
            "instance_id": "one-off",
            "scope": "series",
            "call_context": None,
        },
    )
    assert invalid.status_code == 422, invalid.text


async def test_setup_version_blocks_concurrent_edits_and_changed_series(api: Api) -> None:
    owner, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    connection, _ = await seed_agenda_connections(api, owner)
    params = {"connection_id": str(connection)}
    path = "/v1/calendars/google/context"

    async def listed():
        result = await api.client.get("/v1/calendars/events", headers=headers)
        assert result.status_code == 200, result.text
        return {
            row["instance_id"]: row
            for row in result.json()["items"]
            if row["connection_id"] == str(connection)
        }

    async def save(occurrence, **fields):
        return await api.client.put(
            path,
            headers=headers,
            params=params,
            json={"calendar_id": "team", "instance_id": occurrence, **fields},
        )

    initial = await listed()
    initial_version = initial["future"]["setup_version"]
    assert initial_version != initial["all-day"]["setup_version"]
    # Editing preparation notes does not change the setup the launch editor displayed.
    assert (await save("future", unfinished_actions=["Review the budget"])).status_code == 200
    assert (await listed())["future"]["setup_version"] == initial_version
    setup = {"mode": "meeting", "employer_id": None}
    writes = await asyncio.gather(
        *(
            save(
                "future",
                expected_setup_version=initial_version,
                call_context={**setup, "agenda": agenda},
            )
            for agenda in ("First edit", "Second edit")
        )
    )
    assert sorted(response.status_code for response in writes) == [200, 409]
    loser = next(response for response in writes if response.status_code == 409)
    assert "reopen" in loser.json()["detail"].lower()
    latest = await listed()
    assert latest["future"]["call_context"]["agenda"] == (
        "First edit" if writes[0].status_code == 200 else "Second edit"
    )
    assert latest["future"]["setup_version"] != initial_version
    assert latest["all-day"]["setup_version"] == initial["all-day"]["setup_version"]
    series = {**setup, "agenda": "Whole team"}
    assert (
        await save(
            "all-day",
            scope="series",
            call_context=series,
            expected_setup_version=latest["all-day"]["setup_version"],
        )
    ).status_code == 200
    inherited = await listed()
    assert inherited["future"]["call_context"] == series
    assert inherited["future"]["setup_version"] != latest["future"]["setup_version"]
    stale = await save(
        "future",
        call_context=None,
        scope="series",
        expected_setup_version=latest["future"]["setup_version"],
    )
    assert stale.status_code == 409, stale.text
    current = await api.client.get(
        path, headers=headers, params={**params, "calendar_id": "team", "instance_id": "future"}
    )
    assert current.json()["setup_version"] == inherited["future"]["setup_version"]
    assert current.json()["call_context"] == series
    assert current.json()["unfinished_actions"] == ["Review the budget"]
    assert (
        await save(
            "future", call_context=None, expected_setup_version=current.json()["setup_version"]
        )
    ).status_code == 200
    cleared = (await listed())["future"]
    assert cleared["call_context"] is None
    assert cleared["setup_version"] not in {initial_version, current.json()["setup_version"]}


async def test_legacy_form_can_clear_one_inherited_interview_or_save_only_notes(api: Api) -> None:
    owner, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    connection, _ = await seed_agenda_connections(api, owner)
    params = {"connection_id": str(connection)}
    path = "/v1/calendars/google/context"
    application = await api.client.post(
        "/v1/applications",
        headers=headers,
        json={"company": "Studio", "role": "Engineer", "jd_text": "Build tools"},
    )
    assert application.status_code == 201, application.text
    target = {"mode": "interview", "application_id": application.json()["id"]}

    async def save(instance: str, **fields):
        response = await api.client.put(
            path,
            headers=headers,
            params=params,
            json={"calendar_id": "team", "instance_id": instance, **fields},
        )
        assert response.status_code == 200, response.text

    async def detail(instance: str):
        response = await api.client.get(
            path,
            headers=headers,
            params={**params, "calendar_id": "team", "instance_id": instance},
        )
        assert response.status_code == 200, response.text
        return response.json()

    await save("future", scope="series", call_context=target)
    assert (await detail("all-day"))["call_context"] == target
    assert not await api.admin.fetchval(
        "select count(*) from app.calendar_meeting_context"
        " where connection_id=$1 and instance_id='all-day'",
        connection,
    )
    await save("all-day", application_id=None, unfinished_actions=["Follow up"])
    cleared = await detail("all-day")
    assert cleared["call_context"] is None
    assert cleared["unfinished_actions"] == ["Follow up"]
    await save("future", unfinished_actions=["Review notes"])
    sibling = await detail("future")
    assert sibling["call_context"] == target
    assert sibling["setup_scope"] == "series"
    assert sibling["unfinished_actions"] == ["Review notes"]
