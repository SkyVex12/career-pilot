from contextlib import asynccontextmanager
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx2
import pytest
from fastapi import HTTPException, Response
from pydantic import SecretStr

from copilot_api.deps import Services
from copilot_api.routes import wallet
from copilot_api.testing import Api
from copilot_core.auth import Principal

QUOTE = {
    "memberId": "paid-user",
    "unitsPerRuby": 3600,
    "availableUnits": "108000",
    "hasPaidHistory": True,
    "interviewRubiesPerHour": 20,
}


def service(members=("paid-user",), pinned=None) -> Services:
    db = SimpleNamespace(
        fetch=AsyncMock(return_value=[{"member": member} for member in members]),
        fetchrow=AsyncMock(return_value={"paid_member": pinned, "available_seconds": 162}),
    )

    @asynccontextmanager
    async def tx(*_, **__):
        yield db

    return Mock(
        spec=Services,
        tx=tx,
        settings=SimpleNamespace(
            hubruby_billing_origin="https://hub.example",
            xruby_billing_read_token=SecretStr("reader"),
        ),
    )


def hub(monkeypatch, payload, status=200):
    def receive(request):
        assert request.url.path == "/v1/xruby/billing/wallet"
        assert dict(request.url.params) == {"user_id": "paid-user"}
        assert request.headers["Authorization"] == "Bearer reader"
        return httpx2.Response(status, json=payload)

    monkeypatch.setattr(
        httpx2, "AsyncClient", partial(httpx2.AsyncClient, transport=httpx2.MockTransport(receive))
    )


@pytest.mark.parametrize(
    ("count", "rate", "expected"),
    [
        ("108000", 20, 90),
        (str(2**53), 20, (2**53 // 20) / 60),
        (72000, 20, 60),
        (0, 20, 0),
        (400, 20, 1 / 3),
        (108000, None, None),
    ],
)
async def test_published_rate_and_unreserved_units(monkeypatch, count, rate, expected):
    hub(monkeypatch, {**QUOTE, "availableUnits": count, "interviewRubiesPerHour": rate})
    response = Response()
    result = await wallet.get_wallet(service(), Principal(uuid4(), "user", None), response)
    assert result.mode == "paid"
    assert result.available_rubies == int(count) / 3600
    assert result.rubies_per_hour == rate
    assert result.estimated_minutes == expected
    assert response.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize(
    "replacement",
    [
        {"memberId": "other-user"},
        {"hasPaidHistory": 0},
        {"availableUnits": True},
        {"availableUnits": 2**53},
        {"unitsPerRuby": 0},
        {"availableUnits": -1},
        {"interviewRubiesPerHour": 0},
    ],
)
async def test_unusable_response_is_not_an_empty_wallet(monkeypatch, replacement):
    hub(monkeypatch, {**QUOTE, **replacement})
    with pytest.raises(HTTPException) as exc:
        await wallet.get_wallet(service(), Principal(uuid4(), "user", None), Response())
    assert exc.value.status_code == 503


@pytest.mark.parametrize(
    ("members", "pinned", "status"),
    [
        (("a", "b"), None, 409),
        ((), "prior", 409),
        (("different",), "prior", 409),
    ],
)
async def test_identity_change_requires_reconnection(members, pinned, status):
    with pytest.raises(HTTPException) as exc:
        await wallet.get_wallet(
            service(members, pinned), Principal(uuid4(), "user", None), Response()
        )
    assert exc.value.status_code == status


async def test_unpaid_falls_back_and_paid_stays_pinned(monkeypatch):
    hub(monkeypatch, {**QUOTE, "hasPaidHistory": False, "availableUnits": 0})
    person = Principal(uuid4(), "user", None)
    free = await wallet.get_wallet(service(), person, Response())
    assert free.mode == "legacy"
    assert free.estimated_minutes == 2.7
    assert free.available_rubies is None
    paid = await wallet.get_wallet(service(pinned="paid-user"), person, Response())
    assert paid.mode == "paid"
    assert paid.available_rubies == 0


@pytest.mark.stack
async def test_wallet_is_scoped_to_the_signed_in_payer(api: Api, monkeypatch):
    url = "/v1/usage/wallet"
    monkeypatch.setattr(api.svc.settings, "hubruby_billing_origin", "https://hub.example")
    monkeypatch.setattr(api.svc.settings, "xruby_billing_read_token", SecretStr("reader"))
    assert (await api.client.get(url)).status_code == 401
    uid, auth = api.user()
    other_id, other = api.user()
    assert (await api.client.get("/v1/me", headers=auth)).status_code == 200
    assert (await api.client.get("/v1/me", headers=other)).status_code == 200
    await api.admin.execute(
        "insert into app.account_identities(account_id,provider,subject)"
        " values ($1,'career_os','user:paid-user')",
        uid,
    )
    hub(monkeypatch, QUOTE)
    paid = await api.client.get(url, headers=auth)
    assert paid.status_code == 200, paid.text
    assert paid.json()["estimated_minutes"] == 90
    await api.admin.execute(
        "update app.account_minute_allocations set assigned_minutes=10 where account_id=$1",
        other_id,
    )
    await api.admin.execute(
        "insert into app.coruby_ruby_payers(payer,opening_seconds,spent_legacy_seconds)"
        " values ($1,30,60)",
        other_id,
    )
    await api.admin.execute(
        "insert into app.coruby_ruby_windows(operation,payer,session_id,seconds)"
        " values ($1,$2,$3,30)",
        uuid4(),
        other_id,
        uuid4(),
    )
    free = await api.client.get(url + "?user_id=paid-user", headers=other)
    assert free.status_code == 200
    assert free.json()["mode"] == "legacy"
    # 600 assigned seconds, minus 90 already used and 30 reserved by this payer.
    assert free.json()["estimated_minutes"] == 8
    owner = await api.client.get(url, headers=auth)
    assert owner.json()["available_rubies"] == 30
