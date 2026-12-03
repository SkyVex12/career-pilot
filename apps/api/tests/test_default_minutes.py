"""The external admin service controls the one-time minute assignment on signup."""

import pytest
from pydantic import SecretStr

from copilot_api.testing import Api

pytestmark = pytest.mark.stack

DEFAULT_URL = "/v1/admin/defaults/minutes"
ADMIN_HEADERS = {"Authorization": "Bearer minute-default-admin"}


async def test_minute_default_requires_the_service_token(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, user_headers = api.user("Ordinary user")
    payload = {"assigned_minutes": 25}
    monkeypatch.setattr(api.svc.settings, "usage_admin_token", None)
    assert (await api.client.get(DEFAULT_URL, headers=ADMIN_HEADERS)).status_code == 503
    assert (
        await api.client.put(DEFAULT_URL, headers=ADMIN_HEADERS, json=payload)
    ).status_code == 503

    monkeypatch.setattr(api.svc.settings, "usage_admin_token", SecretStr("minute-default-admin"))
    for headers in ({}, user_headers):
        assert (await api.client.get(DEFAULT_URL, headers=headers)).status_code == 401
        assert (await api.client.put(DEFAULT_URL, headers=headers, json=payload)).status_code == 401
    for invalid in (
        {"assigned_minutes": -1},
        {"assigned_minutes": True},
        {"assigned_minutes": 1.5},
        {"assigned_minutes": 2**31},
        {"assigned_minutes": "10"},
        {"minutes": 30},
    ):
        assert (
            await api.client.put(DEFAULT_URL, headers=ADMIN_HEADERS, json=invalid)
        ).status_code == 422
    read = await api.client.get(DEFAULT_URL, headers=ADMIN_HEADERS)
    assert read.status_code == 200, read.text
    assert read.json() == {"assigned_minutes": 0}
    assert read.headers["cache-control"] == "private, no-store"
    assert read.headers["vary"] == "Authorization"


async def test_new_accounts_keep_the_default_assigned_at_signup(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api.svc.settings, "usage_admin_token", SecretStr("minute-default-admin"))

    async def set_default(minutes: int) -> None:
        body = {"assigned_minutes": minutes}
        saved = await api.client.put(DEFAULT_URL, headers=ADMIN_HEADERS, json=body)
        assert saved.status_code == 200, saved.text
        assert saved.headers["cache-control"] == "private, no-store"
        assert saved.json() == body
        assert (await api.client.get(DEFAULT_URL, headers=ADMIN_HEADERS)).json() == body

    async def check_account(headers: dict[str, str], expected: int) -> None:
        response = await api.client.get("/v1/usage/totals", headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["assigned_minutes"] == expected
        assert response.json()["remaining_minutes"] == expected

    _, existing = api.user("First account")
    await check_account(existing, 0)
    await set_default(60)
    starter_id, starter = api.user("Second account")
    await check_account(starter, 60)
    await set_default(60)
    await set_default(120)
    await check_account(existing, 0)
    await check_account(starter, 60)
    _, next_user = api.user("Third account")
    await check_account(next_user, 120)

    override = await api.client.put(
        f"/v1/admin/accounts/{starter_id}/minutes",
        headers=ADMIN_HEADERS,
        json={"assigned_minutes": 45},
    )
    assert override.status_code == 200, override.text
    await set_default(0)
    _, last = api.user("Last account")
    await check_account(existing, 0)
    await check_account(starter, 45)
    await check_account(next_user, 120)
    await check_account(last, 0)
    for headers, deltas in (
        (existing, []),
        (starter, [-900, 3600]),
        (next_user, [7200]),
        (last, []),
    ):
        entries = (await api.client.get("/v1/usage/history", headers=headers)).json()["items"]
        assert [entry["delta_seconds"] for entry in entries] == deltas
        assert all(entry["kind"] == "allocation" for entry in entries)
