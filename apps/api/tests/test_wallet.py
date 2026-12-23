from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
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


def service(members=("paid-user",), pinned=None, preference=None) -> Services:
    db = SimpleNamespace(
        fetch=AsyncMock(return_value=[{"member": member} for member in members]),
        fetchrow=AsyncMock(
            return_value={"paid_member": pinned, "available_seconds": 162, **(preference or {})}
        ),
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


@pytest.mark.parametrize("sponsored", [True, False])
@pytest.mark.parametrize("renew", [True, False])
async def test_team_seats_only_for_member_wallets(monkeypatch, sponsored, renew):
    grant = uuid4() if sponsored else None
    seats = {
        "planName": "Studio",
        "seatLimit": 10,
        "used": 6,
        "reserved": 1,
        "available": 3,
        "overLimit": False,
        "renewalRequired": renew,
    }
    preference = {
        "member": "paid-user",
        "workspace_id": "studio",
        "actor_kind": "user",
        "sponsorship_id": grant,
    }
    svc = service(preference=preference)
    source = {
        "workspaceId": "studio",
        "name": "Studio",
        "sponsorshipId": str(grant) if grant else None,
        "seats": {**seats, "internal": "private"},
    }

    def receive(request):
        if request.url.path.endswith("/sources"):
            return httpx2.Response(
                200, json={"memberId": "paid-user", "actorKind": "user", "items": [source]}
            )
        return httpx2.Response(
            200, json={**QUOTE, **source, "workspaceName": "Studio", "memberLimited": True}
        )

    monkeypatch.setattr(
        httpx2, "AsyncClient", partial(httpx2.AsyncClient, transport=httpx2.MockTransport(receive))
    )
    [option] = await wallet.available_sources(svc, "paid-user", "user")
    result = await wallet.get_wallet(svc, Principal(uuid4(), "user", None), Response())
    assert result.mode == "paid"
    assert result.workspace_name == "Studio"
    assert (result.workspace_id, result.sponsorship_id) == ("studio", grant)
    assert result.member_limited is (not sponsored)
    assert result.estimated_minutes == (0 if renew and not sponsored else 90)
    assert result.seats == option.seats
    if sponsored:
        assert result.seats is None
    else:
        assert result.seats is not None
        assert result.seats.model_dump() == seats


async def test_expired_selection_is_rejected_before_a_default_can_change(monkeypatch):
    expired = wallet.HubSource(
        workspaceId="studio",
        name="Studio",
        seats=wallet.TeamSeats(used=1, reserved=0, overLimit=False, renewalRequired=True),
    )
    monkeypatch.setattr(wallet, "wallet_identity", AsyncMock(return_value=("user", "user", None)))
    monkeypatch.setattr(wallet, "available_sources", AsyncMock(return_value=[expired]))
    svc = Mock(spec=Services)
    choice = wallet.ChangeSource(workspace_id="studio", previous_workspace_id="original")
    with pytest.raises(HTTPException) as exc:
        await wallet.choose_source(choice, svc, Principal(uuid4(), "user", None), Response())
    assert exc.value.status_code == 409
    svc.tx.assert_not_called()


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
    hub(
        monkeypatch,
        {**QUOTE, "availableUnits": count, "interviewRubiesPerHour": rate, "memberLimited": True},
    )
    response = Response()
    result = await wallet.get_wallet(service(), Principal(uuid4(), "user", None), response)
    assert result.mode == "paid"
    assert result.workspace_id is result.sponsorship_id is None
    assert not result.member_limited
    assert result.available_rubies == int(count) / 3600
    assert result.rubies_per_hour == rate
    assert result.estimated_minutes == expected
    assert response.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize(
    "replacement",
    [
        {"memberId": "other-user"},
        {"hasPaidHistory": 0},
        {"personalRubyBilling": "yes"},
        {"personalRubyBilling": None},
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


@pytest.mark.parametrize("launched", [False, True])
async def test_publication_controls_personal_wallet_even_without_history(monkeypatch, launched):
    hub(
        monkeypatch,
        {
            **QUOTE,
            "hasPaidHistory": not launched,
            "personalRubyBilling": launched,
            "availableUnits": 0,
        },
    )
    person = Principal(uuid4(), "user", None)
    result = await wallet.get_wallet(service(), person, Response())
    assert result.mode == ("paid" if launched else "legacy")
    assert result.estimated_minutes == (0 if launched else 2.7)
    assert result.available_rubies == (0 if launched else None)


@pytest.mark.parametrize(("units", "total"), [(0, 2.7), (3600, 5.7)])
async def test_personal_carry_adds_minutes_without_inflating_rubies(monkeypatch, units, total):
    hub(
        monkeypatch,
        {
            **QUOTE,
            "personalRubyBilling": True,
            "includeAssignedMinutes": True,
            "availableUnits": units,
        },
    )
    person = Principal(uuid4(), "user", None)
    result = await wallet.get_wallet(service(), person, Response())
    assert result.mode == "paid"
    assert result.assigned_minutes == 2.7
    assert result.estimated_minutes == total
    assert result.available_rubies == units / 3600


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


async def test_local_mode_does_not_grant_assigned_time_to_a_pinned_paid_payer():
    svc = service(pinned="paid-user")
    svc.settings.hubruby_billing_origin = ""
    svc.settings.xruby_billing_read_token = None
    with pytest.raises(HTTPException) as exc:
        await wallet.get_wallet(svc, Principal(uuid4(), "user", None), Response())
    assert exc.value.status_code == 503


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

    # Local-only deployments enforce the same remaining seconds, including open reservations.
    monkeypatch.setattr(api.svc.settings, "hubruby_billing_origin", "")
    monkeypatch.setattr(api.svc.settings, "xruby_billing_read_token", None)
    for assigned, expected_minutes in [(10, 8), (2, 0), (1, 0)]:
        await api.admin.execute(
            "update app.account_minute_allocations set assigned_minutes=$2 where account_id=$1",
            other_id,
            assigned,
        )
        local = await api.client.get(url, headers=other)
        assert local.status_code == 200
        assert local.json()["estimated_minutes"] == expected_minutes


@pytest.mark.stack
async def test_local_wallet_deducts_active_interview_seconds_only_once(api: Api, monkeypatch):
    payer, auth = api.user()
    assert (await api.client.get("/v1/me", headers=auth)).status_code == 200
    start = datetime(2026, 1, 1, tzinfo=UTC)
    session, operation = uuid4(), uuid4()
    await api.admin.execute(
        "update app.account_minute_allocations set assigned_minutes=2 where account_id=$1", payer
    )
    await api.admin.execute(
        "insert into app.coruby_ruby_payers(payer,opening_seconds,spent_legacy_seconds)"
        " values($1,0,40)",
        payer,
    )
    await api.admin.execute(
        "insert into app.coruby_ruby_windows"
        " (operation,payer,session_id,seconds,observed,service_period)"
        " values($1,$2,$3,60,30,tstzrange($4,$5,'[)'))",
        operation,
        payer,
        session,
        start,
        start + timedelta(seconds=60),
    )
    await api.admin.execute("insert into app.usage_prices values('hold-test','USD',0)")
    add_usage = (
        "insert into app.live_usage_sessions(session_id,workspace_id,payer_account_id,currency,"
        "rate_minor_per_hour,price_version,covered)"
        " values($1,$2,$2,'USD',0,'hold-test',tstzmultirange(tstzrange($3,$4,'[)')))"
    )
    await api.admin.execute(
        add_usage, session, payer, start - timedelta(seconds=40), start + timedelta(seconds=30)
    )

    async def available():
        quote = await api.client.get("/v1/usage/wallet", headers=auth)
        assert quote.status_code == 200
        return quote.json()["estimated_minutes"] * 60

    # Thirty seconds of the 60-second reservation have already reached the usage ledger.
    assert await available() == pytest.approx(20)
    # Usage from another session still counts, even at exactly the same wall-clock time.
    await api.admin.execute(add_usage, uuid4(), payer, start, start + timedelta(seconds=12))
    assert await available() == pytest.approx(8)
    # A fenced writer retains only its 30 observed seconds, even if later usage arrives.
    await api.admin.execute(
        "update app.coruby_ruby_windows set sealed=true where operation=$1", operation
    )
    await api.admin.execute(
        "update app.live_usage_sessions set covered=tstzmultirange(tstzrange($2,$3,'[)'))"
        " where session_id=$1",
        session,
        start - timedelta(seconds=40),
        start + timedelta(seconds=40),
    )
    assert await available() == pytest.approx(28)

    # Keep a Team session in time history without using the personal assignment.
    team_call = uuid4()
    await api.admin.execute(
        "insert into app.coruby_session_billing"
        " (session_id,payer,member,actor_kind,workspace_id,paid)"
        " values($1,$2,'host','user','studio',true)",
        team_call,
        payer,
    )
    await api.admin.execute(add_usage, team_call, payer, start, start + timedelta(seconds=120))
    assert await available() == pytest.approx(28)
    totals = await api.client.get("/v1/usage/totals", headers=auth)
    assert totals.status_code == 200
    assert totals.json()["total_seconds"] == 212
    assert totals.json()["remaining_minutes"] * 60 == pytest.approx(28)
    monkeypatch.setattr(api.svc.settings, "usage_admin_token", SecretStr("test-admin-only"))
    staff = await api.client.get(
        f"/v1/admin/accounts/{payer}/minutes", headers={"Authorization": "Bearer test-admin-only"}
    )
    assert staff.status_code == 200
    assert staff.json()["remaining_minutes"] == totals.json()["remaining_minutes"]


@pytest.mark.stack
@pytest.mark.parametrize("kind", ["admin", "user"])
async def test_team_and_sponsored_defaults_stay_account_scoped(api: Api, monkeypatch, kind):
    url = "/v1/usage/wallet"
    monkeypatch.setattr(api.svc.settings, "hubruby_billing_origin", "https://hub.example")
    monkeypatch.setattr(api.svc.settings, "xruby_billing_read_token", SecretStr("reader"))
    user_id, auth = api.user()
    _, other = api.user()
    for headers in (auth, other):
        assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    await api.admin.execute(
        "insert into app.account_identities(account_id,provider,subject) "
        "values ($1,'career_os',$2)",
        user_id,
        kind + ":team-fixture",
    )
    grant = str(uuid4()) if kind == "user" else None
    team = {"workspaceId": "studio", "name": "Studio", "sponsorshipId": grant}
    sources = {"memberId": "team-fixture", "actorKind": kind, "items": [team]}
    funds = {
        **QUOTE,
        "memberId": "team-fixture",
        "actorKind": kind,
        "workspaceId": "studio",
        "workspaceName": "Studio",
        "sponsorshipId": grant,
    }

    def receive(request):
        assert request.headers["Authorization"] == "Bearer reader"
        params = {"user_id": "team-fixture", "actor_kind": kind}
        if request.url.path.endswith("/sources"):
            assert dict(request.url.params) == params
            return httpx2.Response(200, json=sources)
        assert request.url.path == "/v1/xruby/billing/wallet"
        params["workspace_id"] = "studio"
        if grant:
            params["sponsorship_id"] = grant
        assert dict(request.url.params) == params
        return httpx2.Response(200, json=funds)

    monkeypatch.setattr(
        httpx2, "AsyncClient", partial(httpx2.AsyncClient, transport=httpx2.MockTransport(receive))
    )
    listing = await api.client.get(url + "/sources", headers=auth)
    assert listing.status_code == 200, listing.text
    assert listing.headers["cache-control"] == "private, no-store"
    assert listing.json()["items"][0]["sponsorshipId"] == grant
    change = {"workspace_id": "studio", "sponsorship_id": grant, "previous_workspace_id": None}

    async def choose(**changes):
        return await api.client.put(url + "/source", json={**change, **changes}, headers=auth)

    assert (await choose(workspace_id="other")).status_code == 403
    assert (await choose(sponsorship_id=str(uuid4()))).status_code == 403
    assert (await choose(actor_kind="admin")).status_code == 422
    saved = await choose()
    assert saved.status_code == 200, saved.text
    assert (await choose()).status_code == 409
    isolated = await api.client.get(url + "/sources", headers=other)
    assert isolated.json() == {"workspace_id": None, "sponsorship_id": None, "items": []}
    result = await api.client.get(url, headers=auth)
    assert result.status_code == 200, result.text
    assert result.json()["workspace_name"] == "Studio"
    assert result.json()["sponsored"] is bool(grant)
    funds["workspaceId"] = "someone-else"
    assert (await api.client.get(url, headers=auth)).status_code == 503
    await api.admin.execute(
        "update app.account_identities set subject=$2 where account_id=$1 and provider='career_os'",
        user_id,
        kind + ":another-account",
    )
    changed = await api.client.get(url + "/sources", headers=auth)
    assert changed.json() == {"workspace_id": "studio", "sponsorship_id": grant, "items": []}
    assert (await api.client.get(url, headers=auth)).status_code == 409
    await api.admin.execute(
        "update app.account_identities set subject=$2 where account_id=$1 and provider='career_os'",
        user_id,
        kind + ":team-fixture",
    )
    sources["items"] = []
    stale = await api.client.get(url + "/sources", headers=auth)
    assert stale.json() == {"workspace_id": "studio", "sponsorship_id": grant, "items": []}
    cleared = await choose(
        workspace_id=None,
        sponsorship_id=None,
        previous_workspace_id="studio",
        previous_sponsorship_id=grant,
    )
    assert cleared.status_code == 200, cleared.text
    assert (await api.client.get(url + "/sources", headers=auth)).json()["workspace_id"] is None
