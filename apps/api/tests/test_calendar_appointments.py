"""CoRuby appointments work without a provider grant and follow the owner's login."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import asyncpg
import pytest

from copilot_api.testing import Api
from copilot_core import profiles
from copilot_core.auth import Principal

ROOT = "/v1/calendars"
pytestmark = pytest.mark.stack


async def ok(api, header, method, url, **kwargs):
    response = await api.client.request(method, url, headers=header, **kwargs)
    assert response.status_code == 200, response.text
    return response.json()


def schedule():
    start = datetime.now(UTC).replace(microsecond=0) + timedelta(hours=2)
    return {
        "title": "Practice interview",
        "start": start.isoformat(),
        "end": (start + timedelta(minutes=50)).isoformat(),
    }


async def test_timed_reminder_actions_include_an_ongoing_multiday_appointment(api: Api):
    owner, home = api.user()
    await ok(api, home, "GET", "/v1/me")
    now = datetime.now(UTC).replace(microsecond=0)
    spans = {
        "ongoing": (now - timedelta(days=2), now + timedelta(hours=1)),
        "ended": (now - timedelta(hours=4), now - timedelta(hours=1)),
        "later": (now + timedelta(days=15), now + timedelta(days=16)),
    }
    for title, (start, end) in spans.items():
        await ok(
            api,
            home,
            "PUT",
            f"{ROOT}/appointments/{uuid4()}",
            json={
                "title": title,
                "start": start.isoformat(),
                "end": end.isoformat(),
                "call_context": {"mode": "meeting", "employer_id": None},
            },
        )
    (action,) = (await ok(api, home, "GET", ROOT + "/reminders"))["items"]
    assert action["title"] == "ongoing"
    assert action["setup_profile_id"] == str(owner)
    assert datetime.fromisoformat(action["end"]) == spans["ongoing"][1]
    (legacy,) = (await ok(api, home, "GET", ROOT + "/interview-reminders"))["items"]
    assert datetime.fromisoformat(legacy["start"]) == spans["ended"][0]


async def test_account_appointments_without_connections_atomic_retry_and_concurrency(api: Api):
    owner, home = api.user()
    await ok(api, home, "GET", "/v1/me")
    identity = uuid4()
    url = f"{ROOT}/appointments/{identity}"
    body = {**schedule(), "call_context": {"mode": "interview", "application_id": None}}

    first, retry = await asyncio.gather(*[ok(api, home, "PUT", url, json=body) for _ in range(2)])
    assert first == retry
    assert first["provider"] == "coruby"
    assert first["calendar_id"] == "local"
    assert first["instance_id"] == str(identity)
    assert first["connection_id"] == str(owner)
    assert first["call_context"] == body["call_context"]
    assert (await ok(api, home, "GET", url)) == first
    assert len((await ok(api, home, "GET", ROOT + "/events"))["items"]) == 1
    assert b"Practice" not in await api.admin.fetchval(
        "select title_enc from app.calendar_appointments where account_id=$1", owner
    )
    assert b"interview" not in await api.admin.fetchval(
        "select context_enc from app.calendar_appointment_setups where account_id=$1", owner
    )
    assert (
        await api.client.put(url, headers=home, json={**body, "title": "Collision"})
    ).status_code == 409
    changes = await asyncio.gather(
        *[
            api.client.put(
                url,
                headers=home,
                json={**body, "title": title, "expected_setup_version": first["setup_version"]},
            )
            for title in ("Morning slot", "Afternoon slot")
        ]
    )
    assert sorted(r.status_code for r in changes) == [200, 409]
    current = await ok(api, home, "GET", url)
    assert current["title"] in {"Morning slot", "Afternoon slot"}
    assert (
        await api.client.delete(
            url, headers=home, params={"expected_setup_version": first["setup_version"]}
        )
    ).status_code == 409
    await ok(api, home, "DELETE", url, params={"expected_setup_version": current["setup_version"]})
    assert (await api.client.get(url, headers=home)).status_code == 404
    assert not await api.admin.fetchval(
        "select exists(select 1 from app.calendar_appointment_setups where account_id=$1)", owner
    )


async def test_account_workspaces_have_separate_setup_and_revoke_immediately(api: Api):
    owner, home = api.user()
    other, peer = api.user()
    for header in (home, peer):
        await ok(api, header, "GET", "/v1/me")
    person = str(uuid4())
    workspace = await profiles.ensure(api.svc.pool, Principal(other, "", None), person, "Studio")
    assert (
        await profiles.ensure(api.svc.pool, Principal(owner, "", None), person, "Studio")
        == workspace
    )
    working = {**home, "X-Copilot-Profile": str(workspace)}
    colleague = {**peer, "X-Copilot-Profile": str(workspace)}
    identity = uuid4()
    url = f"{ROOT}/appointments/{identity}"
    body = schedule()
    interview = {"mode": "interview", "application_id": None}
    meeting = {"mode": "meeting", "employer_id": None}
    personal = await ok(api, home, "PUT", url, json={**body, "call_context": meeting})
    profile = await ok(api, working, "GET", url)
    assert profile["call_context"] is None
    assert (await ok(api, working, "GET", ROOT + "/events"))["items"][0]["title"] == body["title"]
    assert (await api.client.get(url, headers=colleague)).status_code == 404
    assert (await ok(api, colleague, "GET", ROOT + "/events"))["items"] == []
    assert (await ok(api, colleague, "GET", ROOT + "/interview-reminders"))["items"] == []
    assert (await ok(api, colleague, "GET", ROOT + "/reminders"))["items"] == []
    await ok(
        api,
        working,
        "PUT",
        url,
        json={
            **body,
            "call_context": interview,
            "expected_setup_version": profile["setup_version"],
        },
    )
    assert (await ok(api, home, "GET", url)) == personal
    for header in (home, working):
        (reminder,) = (await ok(api, header, "GET", ROOT + "/interview-reminders"))["items"]
        assert reminder["setup_mode"] == "interview"
        assert reminder["title"] == ""
        (action,) = (await ok(api, header, "GET", ROOT + "/reminders"))["items"]
        assert action["provider"] == "coruby"
        assert action["instance_id"] == str(identity)
        assert action["setup_mode"] == "work"
        assert action["setup_profile_id"] == str(owner)
        assert action["title"] == body["title"]
        assert datetime.fromisoformat(action["end"]) == datetime.fromisoformat(body["end"])
    await api.admin.execute(
        "update app.workspace_memberships set status='revoked'"
        " where account_id=$1 and workspace_id=$2",
        owner,
        workspace,
    )
    (reminder,) = (await ok(api, home, "GET", ROOT + "/interview-reminders"))["items"]
    assert reminder["setup_mode"] == "work"
    assert (await api.client.get(url, headers=working)).status_code == 404
    await ok(
        api,
        home,
        "PUT",
        url,
        json={**body, "call_context": None, "expected_setup_version": personal["setup_version"]},
    )
    (reminder,) = (await ok(api, home, "GET", ROOT + "/interview-reminders"))["items"]
    assert reminder["setup_mode"] is None
    assert reminder["title"] == body["title"]
    (action,) = (await ok(api, home, "GET", ROOT + "/reminders"))["items"]
    assert action["setup_mode"] is None
    assert action["setup_profile_id"] is None

    # A guessed foreign UUID can never append a setup to another account's appointment.
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await api.admin.execute(
            "insert into app.calendar_appointment_setups"
            "(account_id,appointment_id,profile_id,context_enc,key_version)"
            " values($1,$2,$3,$4,1)",
            other,
            identity,
            workspace,
            b"invalid",
        )
    separate = await ok(api, colleague, "PUT", url, json={**body, "title": "Different owner"})
    assert separate["connection_id"] == str(other)
    assert (await ok(api, home, "GET", url))["title"] == body["title"]


async def test_all_day_appointment_keeps_local_dates_and_invalid_setups_are_atomic(api: Api):
    _, home = api.user()
    await ok(api, home, "GET", "/v1/me")
    url = f"{ROOT}/appointments/{uuid4()}"
    body = {"title": "Conference", "start": "2032-10-30", "end": "2032-11-02", "all_day": True}
    for override in (
        {"start": "2032-11-02"},
        {"title": "  "},
        {"all_day": False},
        {"start": "2032-10-30T16:00:00+01:00"},
        {"title": "x" * 201},
    ):
        assert (
            await api.client.put(url, headers=home, json={**body, **override})
        ).status_code == 422
    missing = {"mode": "interview", "application_id": str(uuid4())}
    assert (
        await api.client.put(url, headers=home, json={**body, "call_context": missing})
    ).status_code == 404
    assert (await api.client.get(url, headers=home)).status_code == 404
    event = await ok(api, home, "PUT", url, json=body)
    assert event["start"] == body["start"]
    assert event["end"] == body["end"]
    assert event["all_day"]
    assert UUID(event["instance_id"])
    assert (await ok(api, home, "GET", ROOT + "/events"))["items"][0]["start"] == body["start"]


async def test_saved_calendar_recovers_without_a_call_only_for_its_actor(api: Api) -> None:
    owner, home = api.user()
    peer, other = api.user()
    for header in (home, other):
        await ok(api, header, "GET", "/v1/me")
    person = str(uuid4())
    profile = await profiles.ensure(api.svc.pool, Principal(owner, "", None), person, "Shared")
    await profiles.ensure(api.svc.pool, Principal(peer, "", None), person, "Shared")
    working = {**home, "X-Copilot-Profile": str(profile)}
    colleague = {**other, "X-Copilot-Profile": str(profile)}
    role = (
        await api.client.post(
            "/v1/applications",
            headers=working,
            json={"company": "Cedar", "role": "Designer", "jd_text": "Design accessible software."},
        )
    ).json()
    key = role["id"]
    slot = uuid4()

    async def eligible(header) -> bool:
        rows = (await ok(api, header, "GET", "/v1/applications"))["applications"]
        return next(item["session_setup_eligible"] for item in rows if item["id"] == key)

    assert not await eligible(working)
    await ok(
        api,
        working,
        "PUT",
        f"{ROOT}/appointments/{slot}",
        json={**schedule(), "call_context": {"mode": "interview", "application_id": key}},
    )
    assert await eligible(working)
    assert not await eligible(colleague)
    await api.admin.execute(
        "delete from app.application_setup_selections where application_id=$1", key
    )
    await api.admin.execute(
        "update app.calendar_appointment_setups set setup_recovery_after='-infinity' where"
        " appointment_id=$1",
        slot,
    )
    assert not await eligible(colleague)
    assert await eligible(working)
    assert await api.admin.fetchval(
        "select setup_recovery_after='infinity' from app.calendar_appointment_setups where"
        " appointment_id=$1",
        slot,
    )
    assert not await eligible(colleague)
    # A damaged old private receipt must never block the ordinary workspace catalog.
    await api.admin.execute(
        "update app.calendar_appointment_setups set context_enc='invalid',"
        "setup_recovery_after='-infinity' where appointment_id=$1",
        slot,
    )
    assert await eligible(working)
    assert await api.admin.fetchval(
        "select setup_recovery_after>now() and setup_recovery_after<'infinity' from"
        " app.calendar_appointment_setups where appointment_id=$1",
        slot,
    )


async def test_historic_provider_occurrence_and_series_recover_their_setup(api: Api) -> None:
    owner, home = api.user()
    await ok(api, home, "GET", "/v1/me")
    provider = uuid4()
    await api.admin.execute(
        "insert into app.calendar_connections(id,user_id,profile_id,provider)"
        " values($1,$2,$2,'google')",
        provider,
        owner,
    )
    selected = []
    for kind in ("occurrence", "series"):
        response = await api.client.post(
            "/v1/applications",
            headers=home,
            json={"company": "Cedar", "role": kind, "jd_text": "Synthetic role"},
        )
        assert response.status_code == 201, response.text
        role = response.json()
        assert not role["session_setup_eligible"]
        selected.append(role["id"])
        identity = uuid4()
        target = {"mode": "interview", "application_id": role["id"]}
        # Earlier occurrences stored the application_id at the top level.
        payload = {"application_id": role["id"]} if kind == "occurrence" else target
        async with api.svc.tx(Principal(owner, "", None)) as conn:
            aad = (
                "calendar_meeting_context"
                if kind == "occurrence"
                else "calendar_meeting_context:series"
            )
            sealed, version = await api.svc.crypto.encrypt(
                conn, owner, aad, str(identity), json.dumps(payload)
            )
            if kind == "occurrence":
                await conn.execute(
                    "insert into app.calendar_meeting_context"
                    "(id,user_id,profile_id,connection_id,calendar_id,instance_id,"
                    "context_enc,key_version,setup_recovery_after)"
                    " values($1,$2,$2,$3,'calendar','event',$4,$5,'-infinity')",
                    identity,
                    owner,
                    provider,
                    sealed,
                    version,
                )
            else:
                await conn.execute(
                    "insert into app.calendar_series_setup"
                    "(id,account_id,profile_id,connection_id,calendar_id,series_id,"
                    "context_enc,key_version,setup_recovery_after)"
                    " values($1,$2,$2,$3,'calendar','series',$4,$5,'-infinity')",
                    identity,
                    owner,
                    provider,
                    sealed,
                    version,
                )
    roles = (await ok(api, home, "GET", "/v1/applications"))["applications"]
    assert sorted(a["id"] for a in roles if a["session_setup_eligible"]) == sorted(selected)
