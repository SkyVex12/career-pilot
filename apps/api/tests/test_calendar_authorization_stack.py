"""Calendar consent cancellation and expiry across the API, Postgres and Valkey."""

import asyncio
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

import httpx2
import pytest

from copilot_api.routes import calendar
from copilot_api.testing import Api
from copilot_core.calendars import CalendarClient, state_key

pytestmark = pytest.mark.stack
BASE = "/v1/calendars/outlook"


@pytest.fixture
def exchanges(monkeypatch) -> list[str]:
    for name, value in {
        "CLIENT_ID": "calendar-test",
        "CLIENT_SECRET": "test-credential",
        "REDIRECT_URI": "https://example.test/v1/calendars/outlook/callback",
    }.items():
        monkeypatch.setenv("COPILOT_CALENDAR_OUTLOOK_" + name, value)
    codes: list[str] = []

    def graph(request: httpx2.Request):
        if request.url.path.endswith("/token"):
            code = parse_qs(request.content.decode())["code"][0]
            codes.append(code)
            return httpx2.Response(
                200,
                json={
                    "access_token": code,
                    "refresh_token": "refresh-test",
                    "scope": "Calendars.ReadBasic",
                },
            )
        if request.url.path.endswith("/me/calendars"):
            return httpx2.Response(
                200,
                json={"value": [{"id": "personal", "name": "Personal", "isDefaultCalendar": True}]},
            )
        assert request.url.path.endswith("/calendarView")
        return httpx2.Response(200, json={"value": []})

    monkeypatch.setattr(
        calendar, "provider_http", lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(graph))
    )
    return codes


async def begin(api: Api, headers, **params) -> dict[str, str]:
    response = await api.client.post(BASE + "/connect", headers=headers, params=params)
    assert response.status_code == 200, response.text
    return response.json()


async def rows(api: Api, headers, *, all_accounts: bool = True):
    response = await api.client.get(
        "/v1/calendars", headers=headers, params={"all_accounts": all_accounts}
    )
    assert response.status_code == 200, response.text
    return {r["connection_id"]: r for r in response.json()["items"] if r["connection_id"]}


def state(grant: dict[str, str]) -> str:
    return parse_qs(urlsplit(grant["authorization_url"]).query)["state"][0]


async def finish(api: Api, grant: dict[str, str], code: str):
    return await api.client.get(BASE + "/callback", params={"code": code, "state": state(grant)})


async def cancel(api: Api, headers, grant: dict[str, str], provider: str = "outlook"):
    response = await api.client.post(
        f"/v1/calendars/{provider}/authorization/cancel",
        headers=headers,
        params={"connection_id": grant["connection_id"]},
        json={"authorization_attempt_id": grant["authorization_attempt_id"]},
    )
    assert response.status_code == 200, response.text
    return response.json()["cancelled"]


async def test_cancelling_a_shared_calendar_upgrade_preserves_connected_account(
    api: Api, exchanges: list[str]
):
    _, headers = api.user()
    _, other = api.user()
    for user in (headers, other):
        assert (await api.client.get("/v1/me", headers=user)).status_code == 200
    original = await begin(api, headers)
    cid = original["connection_id"]
    assert (await finish(api, original, "connected")).status_code == 200
    selected = await api.client.patch(
        BASE + "/selection",
        headers=headers,
        params={"connection_id": cid},
        json={"calendar_ids": ["personal"]},
    )
    assert selected.status_code == 200, selected.text

    async def snapshot():
        return await api.admin.fetchrow(
            "select token_enc,cache_enc,selected_calendars,last_sync_at,status"
            " from app.calendar_connections where id=$1",
            UUID(cid),
        )

    baseline = await snapshot()
    older = await begin(api, headers, connection_id=cid, shared_calendars=True)
    current = await begin(api, headers, connection_id=cid, shared_calendars=True)
    assert older["authorization_attempt_id"] != current["authorization_attempt_id"]
    assert not await cancel(api, headers, older)
    assert not await cancel(api, other, current)
    assert not await cancel(api, headers, current, provider="google")
    pending = (await rows(api, headers))[cid]
    assert pending["authorization_pending"]
    assert pending["authorization_attempt_id"] == current["authorization_attempt_id"]
    assert (await finish(api, older, "replaced")).status_code == 400
    assert await cancel(api, headers, current)
    assert not await cancel(api, headers, current)
    assert (await finish(api, current, "cancelled")).status_code == 400
    assert exchanges == ["connected"]
    cleared = (await rows(api, headers))[cid]
    assert cleared["connected"]
    assert not cleared["authorization_pending"]
    assert cleared["authorization_attempt_id"] is None
    assert cleared["authorization_expires_at"] is None
    assert cleared["selected_calendars"] == ["personal"]
    assert await snapshot() == baseline

    # Expiry of a subsequent permission upgrade likewise leaves the original grant available.
    expired = await begin(api, headers, connection_id=cid, shared_calendars=True)
    await api.admin.execute(
        "update app.calendar_connections set oauth_expires_at=now()-interval '1 second'"
        " where id=$1",
        UUID(cid),
    )
    assert not (await rows(api, headers))[cid]["authorization_pending"]
    assert (await finish(api, expired, "expired")).status_code == 400
    assert exchanges == ["connected"]
    assert await snapshot() == baseline


async def test_pending_account_has_stable_expiry_and_cancellation_removes_its_card(
    api: Api, exchanges: list[str]
):
    _, headers = api.user()
    assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    first = await begin(api, headers)
    first_id = first["connection_id"]
    expiry = datetime.fromisoformat(first["authorization_expires_at"])
    assert expiry > datetime.now(UTC)
    await api.admin.execute(
        "update app.calendar_connections set updated_at=now()-interval '1 day' where id=$1",
        UUID(first_id),
    )
    first_card = (await rows(api, headers))[first_id]
    assert first_card["authorization_pending"]
    assert datetime.fromisoformat(first_card["authorization_expires_at"]) == expiry

    active = await begin(api, headers, add_account=True)
    assert (await finish(api, active, "second-account")).status_code == 200
    await api.admin.execute(
        "update app.calendar_connections set oauth_expires_at=now()-interval '1 second',"
        " updated_at=now() where id=$1",
        UUID(first_id),
    )
    assert set(await rows(api, headers)) == {active["connection_id"]}
    assert set(await rows(api, headers, all_accounts=False)) == {active["connection_id"]}
    assert (await finish(api, first, "expired-new")).status_code == 400
    third = await begin(api, headers, add_account=True)
    assert third["connection_id"] in await rows(api, headers)
    assert await cancel(api, headers, third)
    assert third["connection_id"] not in await rows(api, headers)
    assert not await api.admin.fetchval(
        "select exists(select 1 from app.calendar_connections where id=$1)",
        UUID(third["connection_id"]),
    )
    assert (await finish(api, third, "cancelled-new")).status_code == 400
    assert exchanges == ["second-account"]


async def test_pre_upgrade_authorization_uses_remaining_one_use_state_lifetime(
    api: Api, exchanges: list[str]
):
    _, headers = api.user()
    assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    legacy = await begin(api, headers)
    cid = legacy["connection_id"]
    key = state_key(state(legacy))
    await api.admin.execute(
        "update app.calendar_connections set oauth_expires_at=null,"
        " updated_at=now()-interval '1 day' where id=$1",
        UUID(cid),
    )
    assert await api.svc.valkey.pexpire(key, 45_000)
    before = datetime.now(UTC)
    card = (await rows(api, headers))[cid]
    assert card["authorization_pending"]
    assert card["authorization_attempt_id"] == legacy["authorization_attempt_id"]
    expiry = datetime.fromisoformat(card["authorization_expires_at"])
    assert before + timedelta(seconds=40) < expiry < before + timedelta(seconds=50)
    await api.admin.execute(
        "update app.calendar_connections set updated_at=now() where id=$1", UUID(cid)
    )
    await api.svc.valkey.delete(key)
    assert cid not in await rows(api, headers)
    assert (await finish(api, legacy, "expired-legacy")).status_code == 400
    assert not exchanges


@pytest.mark.parametrize("retire", ["cancel", "expire"])
async def test_in_flight_callback_cannot_restore_retired_consent(
    api: Api, exchanges: list[str], monkeypatch, retire: str
):
    _, headers = api.user()
    assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    grant = await begin(api, headers)
    entered, resume = asyncio.Event(), asyncio.Event()
    exchange = CalendarClient.tokens

    async def delayed(client, **parameters):
        entered.set()
        await resume.wait()
        return await exchange(client, **parameters)

    monkeypatch.setattr(CalendarClient, "tokens", delayed)
    callback = asyncio.create_task(finish(api, grant, "already-in-flight"))
    try:
        await asyncio.wait_for(entered.wait(), 10)
        if retire == "cancel":
            assert await cancel(api, headers, grant)
        else:
            await api.admin.execute(
                "update app.calendar_connections set oauth_expires_at=now()-interval '1 second'"
                " where id=$1",
                UUID(grant["connection_id"]),
            )
    finally:
        resume.set()
    response = await callback
    assert response.status_code == 409, response.text
    assert exchanges == ["already-in-flight"]
    assert grant["connection_id"] not in await rows(api, headers)
