"""Prepaid interview admission, disconnection and outage recovery at the gateway boundary."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import UUID, uuid4

import asyncpg
import httpx2
import pytest

from copilot_core.db import create_pool, user_tx
from copilot_core.teststack import as_role, temp_database
from copilot_gateway import ruby_usage
from copilot_gateway.ruby_usage import Billing, UsageDenied, UsageUnavailable
from copilot_gateway.testing import GatewayServer, ProtocolClient

pytestmark = pytest.mark.stack
MEMBER = "hub-member-of-paying-account"


class Hub:
    def __init__(self):
        self.paid = True
        self.policy = {}
        self.available = 3600
        self.offline = False
        self.lose_commit_ack = False
        self.operations = {}
        self.calls = []
        self.funding = []
        self.revoked = False
        self.wrong_workspace = False

    def __call__(self, request):
        assert request.headers["Authorization"] == "Bearer fixture"
        action = request.url.path.rsplit("/", 1)[-1]
        if self.offline:
            return httpx2.Response(503)
        if action == "balance":
            assert request.url.params["user_id"] == MEMBER
            return httpx2.Response(
                200,
                json={"active": bool(self.available), "hasPaidHistory": self.paid, **self.policy},
            )
        body = json.loads(request.content)
        assert body["user_id"] == MEMBER
        if action == "interview-rate":
            assert body["interview_id"]
            return httpx2.Response(200, json={"interviewRubiesPerHour": 60, "priceRevision": 9})
        op = body["operation_id"]
        receipt = {
            "operationId": op,
            "workspaceId": "different" if self.wrong_workspace else body.get("workspace_id"),
        }
        self.calls.append((action, op, body.get("seconds")))
        self.funding.append(
            (action, body.get("workspace_id"), body.get("actor_kind"), body.get("sponsorship_id"))
        )
        if self.revoked and action == "reserve" and body.get("workspace_id"):
            return httpx2.Response(403)
        if action == "reserve":
            assert body["action"] == "interview_time"
            assert body["interview_id"]
            seconds = min(body["seconds"], self.available)
            if seconds <= 0:
                return httpx2.Response(402)
            self.available -= seconds
            self.operations[op] = (seconds, None)
            receipt["authorizedSeconds"] = seconds
            expiry = datetime.now(UTC) + timedelta(minutes=30)
            return httpx2.Response(
                200, json={**receipt, "state": "reserved", "expiresAt": expiry.isoformat()}
            )
        reserved, committed = self.operations[op]
        seconds = body.get("seconds", 0)
        if committed is None:
            self.available += reserved - seconds
            self.operations[op] = (reserved, seconds)
        else:
            assert committed == seconds
        if self.lose_commit_ack:
            self.lose_commit_ack = False
            raise httpx2.ReadError("lost acknowledgement")
        return httpx2.Response(
            200, json={**receipt, "state": "committed" if seconds else "released"}
        )


@pytest.fixture
async def funds_db(env):
    async with temp_database("interview_funds") as url:
        db = await asyncpg.connect(url)
        pool = await create_pool(as_role(url, "app_gateway"), 1, 5)
        try:
            await db.execute(
                "insert into app.users(id,email,display_name) "
                "values($1,'payer@fixture.invalid','Payer')",
                env.user_a,
            )
            yield db, pool
        finally:
            await pool.close()
            await db.close()


@pytest.fixture
async def account(env, funds_db):
    db, pool = funds_db
    await db.execute(
        "insert into app.account_identities(account_id,provider,subject) "
        "values($1,'career_os','user:' || $2::text)",
        env.user_a,
        MEMBER,
    )
    hub = Hub()
    billing = Billing(pool, "https://hub.invalid", "fixture")
    assert billing.http is not None
    await billing.http.aclose()
    async with httpx2.AsyncClient(
        base_url="https://hub.invalid/v1/xruby/billing/usage/",
        headers={"Authorization": "Bearer fixture"},
        transport=httpx2.MockTransport(hub),
    ) as client:
        billing.http = client
        yield db, billing, hub


async def test_payer_isolation_and_bounded_restart_claim(env, account):
    db, billing, _ = account
    payer, other = env.user_a, env.user_b
    await db.execute(
        "insert into app.accounts(id,email,display_name) "
        "values($1,'other@fixture.invalid','Other')",
        other,
    )
    window = await billing.open(payer, uuid4(), None)
    second = await billing.open(payer, uuid4(), None)

    flags = await db.fetch(
        "select relrowsecurity,relforcerowsecurity from pg_class where oid in "
        "('app.coruby_ruby_payers'::regclass,'app.coruby_ruby_windows'::regclass)"
    )
    assert [tuple(row) for row in flags] == [(True, True)] * 2
    for role in ("app_api", "app_worker", "app_gateway"):
        permitted = await db.fetchrow(
            "select has_function_privilege($1,'app.coruby_claim_window(uuid)','execute'),"
            "has_function_privilege($1,'app.coruby_remove_window(uuid,integer)','execute')",
            role,
        )
        assert permitted is not None
        assert tuple(permitted) == (role == "app_gateway",) * 2

    select = "select operation from app.coruby_ruby_windows"
    assert not await billing.pool.fetch(select)
    assert not await billing.pool.fetch("select payer from app.coruby_ruby_payers")
    assert not await billing.pool.fetch("select * from app.coruby_claim_window(null)")
    await db.execute("update app.coruby_ruby_windows set retry_at=now()")
    async with user_tx(billing.pool, other, actor_account_id=other) as scoped:
        assert not await scoped.fetch(select)
        assert not await scoped.fetch("select * from app.coruby_claim_window(null)")
        assert not await scoped.fetch("select payer from app.coruby_ruby_payers")
        assert await scoped.execute("update app.coruby_ruby_windows set observed=1") == "UPDATE 0"
        assert not await scoped.fetch("select * from app.coruby_claim_window($1)", window.operation)
        assert (
            await scoped.fetchval("select app.coruby_remove_window($1,0)", window.operation) is None
        )
    insert = (
        "insert into app.coruby_ruby_windows(operation,payer,session_id,seconds) values($1,$2,$3,1)"
    )
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        async with user_tx(billing.pool, other, actor_account_id=other) as scoped:
            await scoped.execute(insert, uuid4(), payer, uuid4())
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await billing.pool.execute(insert, uuid4(), payer, uuid4())
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        async with user_tx(billing.pool, payer, actor_account_id=payer) as scoped:
            await scoped.execute("update app.coruby_ruby_windows set sealed=true")
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        async with user_tx(billing.pool, payer, actor_account_id=payer) as scoped:
            await scoped.execute(
                "insert into app.coruby_ruby_windows"
                "(operation,payer,session_id,seconds,observed)"
                " values($1,$2,$3,2,2)",
                uuid4(),
                payer,
                uuid4(),
            )
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await billing.pool.execute("delete from app.coruby_ruby_windows")

    receipt = await billing.pool.fetch("select * from app.coruby_claim_window(null)")
    assert len(receipt) == 1
    assert set(receipt[0].keys()) == {"operation", "payer", "member", "observed"}
    assert receipt[0]["operation"] in {window.operation, second.operation}
    assert receipt[0]["payer"] == payer
    assert (
        await billing.pool.fetchval(
            "select app.coruby_remove_window($1,0)", receipt[0]["operation"]
        )
        is None
    )
    async with user_tx(billing.pool, payer, actor_account_id=payer) as scoped:
        assert (
            await scoped.fetchval("select app.coruby_remove_window($1,1)", receipt[0]["operation"])
            is None
        )
        assert (
            await scoped.fetchval("select app.coruby_remove_window($1,0)", receipt[0]["operation"])
            == 0
        )


async def test_team_pin_survives_new_default_lost_ack_and_revocation(env, account):
    db, billing, hub = account
    payer, session, grant = env.user_a, uuid4(), uuid4()
    await db.execute("update app.account_minute_allocations set assigned_minutes=40")
    await db.execute(
        "insert into app.coruby_billing_preferences(payer,member,actor_kind,workspace_id,"
        "workspace_name,sponsorship_id) values($1,$2,'user','north','North',$3)",
        payer,
        MEMBER,
        grant,
    )
    first = await billing.open(payer, session, None)
    assert hub.funding == [("reserve", "north", "user", str(grant))]
    await db.execute("delete from app.coruby_billing_preferences where payer=$1", payer)
    hub.lose_commit_ack = True
    with pytest.raises(UsageUnavailable):
        await billing.finish(payer, first.operation, 13)
    hub.lose_commit_ack = False
    await db.execute("update app.coruby_ruby_windows set retry_at=now()")
    assert await billing.drain()
    assert hub.funding[-2:] == [("commit", "north", "user", None)] * 2
    assert hub.available == 3600 - 13
    again = await billing.open(payer, session, None)
    assert hub.funding[-1] == ("reserve", "north", "user", str(grant))
    await billing.finish(payer, again.operation, 0)
    assert hub.funding[-1] == ("release", "north", "user", None)
    hub.revoked = True
    with pytest.raises(UsageDenied, match="access ended"):
        await billing.open(payer, session, None)
    assert all(item[1] == "north" for item in hub.funding)
    assert not await db.fetchval(
        "select paid_member from app.coruby_ruby_payers where payer=$1", payer
    )
    personal = await billing.open(payer, uuid4(), None)
    assert hub.funding[-1] == ("reserve", None, None, None)
    await billing.finish(payer, personal.operation, 0)


async def test_wrong_team_receipt_rejects_admission_and_recovers_original_hold(env, account):
    db, billing, hub = account
    await db.execute(
        "insert into app.coruby_billing_preferences(payer,member,actor_kind,workspace_id,"
        "workspace_name) values($1,$2,'user','north','North')",
        env.user_a,
        MEMBER,
    )
    hub.wrong_workspace = True
    with pytest.raises(UsageUnavailable, match="original source"):
        await billing.open(env.user_a, uuid4(), None)
    hub.wrong_workspace = False
    await db.execute("update app.coruby_ruby_windows set retry_at=now()")
    assert await billing.drain()
    assert hub.available == 3600
    assert hub.funding == [("reserve", "north", "user", None), ("release", "north", "user", None)]


async def test_team_outage_and_zero_balance_do_not_spend_personal_minutes(env, account):
    db, billing, hub = account
    await db.execute("update app.account_minute_allocations set assigned_minutes=40")
    await db.execute(
        "insert into app.coruby_billing_preferences(payer,member,actor_kind,workspace_id,"
        "workspace_name) values($1,$2,'user','north','North')",
        env.user_a,
        MEMBER,
    )
    hub.paid = False
    hub.available = 0
    with pytest.raises(UsageDenied, match="team interview time"):
        await billing.open(env.user_a, uuid4(), None)
    offline = Billing(billing.pool)
    with pytest.raises(UsageUnavailable):
        await offline.open(env.user_a, uuid4(), None)
    assert all(row[1] == "north" for row in hub.funding)
    assert not await db.fetchval("select count(*) from app.coruby_ruby_windows")


async def test_paid_member_never_falls_back_to_native_minutes(env, account):
    db, billing, hub = account
    await db.execute("update app.account_minute_allocations set assigned_minutes=40")
    hub.available = 0
    with pytest.raises(UsageDenied, match="Ruby balance"):
        await billing.open(env.user_a, uuid4(), None)
    hub.offline = True
    with pytest.raises(UsageUnavailable, match="temporarily"):
        await billing.open(env.user_a, uuid4(), None)
    hub.offline = False
    hub.paid = False  # Even an inconsistent upstream read cannot reset paid history.
    with pytest.raises(UsageDenied, match="Ruby balance"):
        await billing.open(env.user_a, uuid4(), None)
    with pytest.raises(UsageUnavailable):
        await Billing(billing.pool).open(env.user_a, uuid4(), None)
    await db.execute("delete from app.account_identities")
    with pytest.raises(UsageDenied, match="Reconnect"):
        await billing.open(env.user_a, uuid4(), None)


async def test_admission_controls_are_versioned_and_do_not_interrupt_active_hosts(env, account):
    db, billing, hub = account
    user = env.user_a
    other = uuid4()
    await db.execute(
        "insert into app.users(id,email,display_name) values($1,'other@fixture.invalid','Other')",
        other,
    )

    async def save(target, revision, pause, operation):
        async with db.transaction():
            await db.execute("set local role app_api")
            row = await db.fetchval(
                "select app.set_interview_admission($1,$2,$3,'staff','Test pause',$4)::text",
                target,
                revision,
                pause,
                operation,
            )
            return json.loads(row) if row else None

    live = uuid4()
    first = await billing.open(user, live, None)
    await billing.finish(user, first.operation, 5)
    key = uuid4()
    state = await save(user, 0, True, key)
    assert state is not None
    assert state == await save(user, 0, True, key)
    assert state["version"] == 1
    assert state["paused"]
    assert not state["globalPaused"]
    assert await save(user, 0, True, uuid4()) is None
    assert await save(other, 0, True, key) is None
    calls = len(hub.calls)
    with pytest.raises(UsageDenied, match="paused"):
        await billing.open(user, uuid4(), None)
    assert len(hub.calls) == calls
    resumed = await billing.open(user, live, None)
    await billing.finish(user, resumed.operation, 4)
    async with user_tx(billing.pool, other, actor_account_id=other) as gateway:
        assert not await gateway.fetchval("select app.new_interview_paused()")
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            async with gateway.transaction():
                await gateway.fetch("select * from app.interview_admission_changes")
    await save(None, 0, True, uuid4())
    state = await save(user, 1, False, uuid4())
    assert state is not None
    assert state["globalPaused"]
    assert not state["paused"]
    with pytest.raises(UsageDenied, match="paused"):
        await billing.open(user, uuid4(), None)
    await save(None, 1, False, uuid4())
    fresh = await billing.open(user, uuid4(), None)
    await billing.finish(user, fresh.operation, 3)
    await billing.drain()
    assert hub.available == 3600 - 12


async def test_service_pause_also_applies_to_assigned_minutes(env, funds_db):
    db, pool = funds_db
    await db.execute("update app.account_minute_allocations set assigned_minutes=5")
    await db.fetchval(
        "select app.set_interview_admission(null,0,true,'staff','Pause all',gen_random_uuid())"
    )
    with pytest.raises(UsageDenied, match="paused"):
        await Billing(pool).open(env.user_a, uuid4(), None)
    assert not await db.fetchval("select count(*) from app.coruby_ruby_windows")


async def test_publication_changes_new_personal_interviews_only(env, account):
    db, billing, hub = account
    await db.execute("update app.account_minute_allocations set assigned_minutes=5")
    hub.policy = {"personalRubyBilling": False}
    original = uuid4()
    first = await billing.open(env.user_a, original, None)
    assert first.local
    await billing.finish(env.user_a, first.operation, 12)
    hub.paid = False
    hub.policy = {"personalRubyBilling": True}
    resumed = await billing.open(env.user_a, original, None)
    assert resumed.local
    await billing.finish(env.user_a, resumed.operation, 4)
    assert hub.calls == []
    paid = await billing.open(env.user_a, uuid4(), None)
    assert not paid.local
    await billing.finish(env.user_a, paid.operation, 17)
    await billing.drain()
    assert hub.available == 3600 - 17
    assert (
        await db.fetchval(
            "select spent_legacy_seconds from app.coruby_ruby_payers where payer=$1", env.user_a
        )
        == 16
    )


async def test_assignment_survives_activation_and_crosses_into_personal_time(env, account):
    db, billing, hub = account
    payer, session = env.user_a, uuid4()
    hub.policy = {"personalRubyBilling": True, "includeAssignedMinutes": True}
    await db.execute("update app.account_minute_allocations set assigned_minutes=1")
    first = await billing.open(payer, session, None)
    assert first.local
    assert first.seconds == 60
    assert hub.calls == []
    await billing.finish(payer, first.operation, 21)
    await billing.drain()
    # Recreate the gateway to rule out an in-memory decision.
    reopened = Billing(billing.pool)
    reopened.http = billing.http
    last = await reopened.open(payer, session, None)
    assert last.local
    assert last.seconds == 39
    await reopened.finish(payer, last.operation, 39)
    await reopened.drain()
    assert not hub.calls
    paid = await reopened.open(payer, session, None)
    assert not paid.local
    assert paid.seconds == 60
    await reopened.finish(payer, paid.operation, 30)
    await reopened.drain()
    assert hub.available == 3570
    assert (
        await db.fetchval(
            "select spent_legacy_seconds from app.coruby_ruby_payers where payer=$1", payer
        )
        == 60
    )


async def test_assignment_without_any_rubies_is_still_usable(env, account):
    db, billing, hub = account
    await db.execute("update app.account_minute_allocations set assigned_minutes=25")
    hub.policy = {"personalRubyBilling": True, "includeAssignedMinutes": True}
    hub.available = 0
    hub.paid = False
    win = await billing.open(env.user_a, uuid4(), None)
    assert win.local
    await billing.finish(env.user_a, win.operation, 30)
    await billing.drain()
    async with user_tx(billing.pool, env.user_a, actor_account_id=env.user_a) as tx:
        assert await tx.fetchval("select available_seconds from app.coruby_wallet_state()") == 1470
    assert not hub.calls


async def test_partial_authorization_needs_one_hold_and_one_commit(env, account):
    _, billing, hub = account
    hub.available = 39
    win = await billing.open(env.user_a, uuid4(), None)
    assert win.seconds == 39
    await billing.finish(env.user_a, win.operation, 39)
    await billing.drain()
    assert hub.available == 0
    assert [action for action, *_ in hub.calls] == ["reserve", "commit"]


async def test_explicit_native_minutes_cannot_be_spent_twice(env, account):
    db, billing, hub = account
    hub.paid = False
    with pytest.raises(UsageDenied, match="No interview time"):
        await billing.open(env.user_a, uuid4(), None)
    await db.execute("update app.account_minute_allocations set assigned_minutes=1")
    first = await billing.open(env.user_a, uuid4(), None)
    assert first.seconds == 60
    with pytest.raises(UsageDenied, match="No interview time"):
        await billing.open(env.user_a, uuid4(), None)
    await billing.finish(env.user_a, first.operation, 11)
    second = await billing.open(env.user_a, uuid4(), None)
    assert second.seconds == 49
    await billing.finish(env.user_a, second.operation, 0)
    assert hub.calls == []


async def test_settled_native_time_and_late_checkpoints_charge_each_second_once(env, funds_db):
    db, pool = funds_db
    payer, interview = env.user_a, uuid4()
    billing = Billing(pool)
    assign = "update app.account_minute_allocations set assigned_minutes=$2 where account_id=$1"
    await db.execute(assign, payer, 1)
    window = await billing.open(payer, interview, None)
    assert window.seconds == 60
    end = datetime.now(UTC)
    start = end - timedelta(seconds=30)
    await billing.finish(payer, window.operation, 30, service_period=(start, end))

    await db.execute("insert into app.usage_prices values('settled-time-test','USD',0)")
    checkpoint = (
        "insert into app.live_usage_sessions(session_id,workspace_id,payer_account_id,currency,"
        "rate_minor_per_hour,price_version,covered) values($1,$2,$2,'USD',0,'settled-time-test',"
        "tstzmultirange(tstzrange($3,$4,'[)')))"
    )
    # A different session's 30 seconds reach the usage ledger before this interview's.
    await db.execute(checkpoint, uuid4(), payer, start - timedelta(seconds=30), start)
    with pytest.raises(UsageDenied, match="No interview time"):
        await billing.open(payer, uuid4(), None)
    await db.execute(checkpoint, interview, payer, start, end)
    with pytest.raises(UsageDenied, match="No interview time"):
        await billing.open(payer, uuid4(), None)

    # Raising the assignment by one minute makes exactly that minute available.
    await db.execute(assign, payer, 2)
    next_window = await billing.open(payer, uuid4(), None)
    assert next_window.seconds == 60
    await billing.finish(payer, next_window.operation, 0)


async def test_lost_commit_response_and_restart_charge_same_operation_once(env, account):
    db, billing, hub = account
    win = await billing.open(env.user_a, uuid4(), None)
    await billing.observed(env.user_a, win.operation, 7)
    hub.lose_commit_ack = True
    with pytest.raises(UsageUnavailable):
        await billing.finish(env.user_a, win.operation, 11)
    assert await db.fetchval("select observed from app.coruby_ruby_windows") == 11
    # The background worker also recovers unfinished windows after a gateway restart.
    await db.execute("update app.coruby_ruby_windows set retry_at=now()")
    assert await billing.drain()
    assert not await billing.drain()
    assert hub.available == 3600 - 11
    assert [op for action, op, _ in hub.calls if action == "commit"] == [str(win.operation)] * 2


async def test_fenced_gateway_cannot_charge_after_another_writer_takes_over(env, account):
    db, billing, hub = account
    # The selected profile's workspace and the authenticated payer have different IDs.
    session, workspace = uuid4(), uuid4()
    await db.execute(
        "insert into app.workspaces(id,email,display_name) "
        "values($1,'workspace@fixture.invalid','Interview Profile')",
        workspace,
    )
    await db.execute(
        "insert into app.sessions(id,user_id,payer_account_id,writer_generation,"
        "mode,store_transcript,started_at,admission_state) "
        "values($1,$2,$3,1,'interview',false,now(),'active')",
        session,
        workspace,
        env.user_a,
    )
    old = await billing.open(env.user_a, session, 1, workspace)
    await billing.observed(env.user_a, old.operation, 4)
    await db.execute("update app.sessions set writer_generation=2 where id=$1", session)
    new = await billing.open(env.user_a, session, 2, workspace)
    await billing.finish(env.user_a, old.operation, 12)
    await billing.finish(env.user_a, new.operation, 2)
    assert hub.available == 3600 - 6
    with pytest.raises(UsageUnavailable):
        await billing.open(env.user_a, session, 1, workspace)


async def assert_interview_refused(url: str, *, code: str = "no_minutes", close_code: int = 4403):
    client = ProtocolClient(url)
    await client.connect()
    await client.send(
        {
            "type": "session.start",
            "mode": "interview",
            "platform": "zoom",
            "client_version": "test",
            "consent": {"store_transcript": True},
            "audio": {"sample_rate": 16000, "encoding": "pcm16"},
        }
    )
    error = await client.wait_type("error")
    assert error["code"] == code
    assert error["fatal"]
    assert await client.closed() == close_code
    assert not client.of_type("session.ready")
    return error["message"]


async def test_native_interview_stops_at_last_second_without_hubruby(env, funds_db):
    db, pool = funds_db
    services = env.services(
        env.settings(hubruby_billing_origin="", coruby_usage_token=None), pool=pool
    )
    async with GatewayServer(services) as gw:
        assert "No interview time" in await assert_interview_refused(gw.url)
        meeting = ProtocolClient(gw.url)
        await meeting.start(mode="meeting")
        await meeting.send({"type": "mode.set", "mode": "interview"})
        assert (await meeting.wait_type("error"))["code"] == "no_minutes"
        await meeting.send({"type": "session.end"})
        assert await meeting.closed() == 1000

        await db.execute(
            "update app.account_minute_allocations set assigned_minutes=1 where account_id=$1",
            env.user_a,
        )
        await db.execute(
            "insert into app.coruby_ruby_payers(payer,opening_seconds,spent_legacy_seconds)"
            " values($1,0,59) on conflict (payer) do update set spent_legacy_seconds=59",
            env.user_a,
        )
        host = ProtocolClient(gw.url)
        await host.start()
        error = await host.wait_type("error")
        assert error["fatal"]
        assert error["code"] == "no_minutes"
        assert "No interview time" in error["message"]
        assert await host.closed() == 4403
        assert (
            await db.fetchval(
                "select spent_legacy_seconds from app.coruby_ruby_payers where payer=$1", env.user_a
            )
            == 60
        )
        assert "No interview time" in await assert_interview_refused(gw.url)


@pytest.mark.parametrize("starting_mode", ["interview", "meeting"])
async def test_native_window_records_connected_service_period(env, funds_db, starting_mode):
    db, pool = funds_db
    await db.execute(
        "update app.account_minute_allocations set assigned_minutes=2 where account_id=$1",
        env.user_a,
    )
    settings = env.settings(hubruby_billing_origin="", coruby_usage_token=None)
    async with GatewayServer(env.services(settings, pool=pool)) as gw:
        host = ProtocolClient(gw.url)
        await host.start(mode=starting_mode)
        try:
            if starting_mode == "meeting":
                await host.send({"type": "mode.set", "mode": "interview"})
            query = (
                "select upper(service_period) - lower(service_period)"
                " from app.coruby_ruby_windows where payer=$1 and session_id=$2 and member is null"
            )
            sid = UUID(host.session_id)
            async with asyncio.timeout(5):
                while True:
                    period = await db.fetchval(query, env.user_a, sid)
                    if period is not None:
                        break
                    await asyncio.sleep(0.05)
            assert period == timedelta(minutes=1)
        finally:
            await host.send({"type": "session.end"})
            assert await host.closed() == 1000


async def test_native_reconnect_rechecks_assignment_without_hubruby(env, funds_db):
    db, pool = funds_db
    assign = "update app.account_minute_allocations set assigned_minutes=$2 where account_id=$1"
    await db.execute(assign, env.user_a, 1)
    await db.execute(
        "insert into app.coruby_ruby_payers(payer,opening_seconds,spent_legacy_seconds)"
        " values($1,0,1)",
        env.user_a,
    )
    services = env.services(
        env.settings(hubruby_billing_origin="", coruby_usage_token=None), pool=pool
    )
    async with GatewayServer(services) as gw:
        host = ProtocolClient(gw.url)
        await host.start()
        await host.wait_type("session.language")
        clock = next(iter(gw.manager.sessions.values())).ruby_clock
        assert clock is not None
        await host.drop()
        await asyncio.wait_for(clock.task, 3)
        await db.execute(assign, env.user_a, 0)
        assert (
            await db.fetchval(
                "select spent_legacy_seconds from app.coruby_ruby_payers where payer=$1", env.user_a
            )
            > 0
        )
        await host.resume()
        error = await host.wait_type("error")
        assert error["fatal"]
        assert error["code"] == "no_minutes"
        assert await host.closed() == 4403


async def test_hosted_gateway_without_account_storage_refuses_interviews(env):
    settings = env.settings(env="staging", hubruby_billing_origin="", coruby_usage_token=None)
    async with GatewayServer(env.services(settings)) as gw:
        await assert_interview_refused(gw.url, code="unavailable", close_code=4500)


async def test_real_websocket_exhaustion_displays_reason_and_rejects_new_admission(env, account):
    _, billing, hub = account
    hub.available = 1
    services = env.services(env.settings())
    services.ruby_billing = billing
    async with GatewayServer(services) as gw:
        host = ProtocolClient(gw.url)
        await host.start()
        message = await host.wait_type("error")
        assert message["fatal"]
        assert message["code"] == "no_minutes"
        assert "Ruby balance" in message["message"]
        assert await host.closed() == 4403
        assert "Ruby balance" in await assert_interview_refused(gw.url)
    assert hub.available == 0


async def test_reconnect_only_charges_distinct_connected_windows(env, account, monkeypatch):
    now = 1000.0
    monkeypatch.setattr(ruby_usage, "time", SimpleNamespace(monotonic=lambda: now))
    _, billing, hub = account
    services = env.services(env.settings())
    services.ruby_billing = billing
    async with GatewayServer(services) as gw:
        host = ProtocolClient(gw.url)
        await host.start()
        await host.wait_type("session.language")
        first_clock = next(iter(gw.manager.sessions.values())).ruby_clock
        assert first_clock is not None
        now += 0.35
        await host.drop()
        await asyncio.wait_for(first_clock.task, 3)
        last = host.last_seq
        now += 120
        await host.resume()
        await host.wait(lambda m: m["type"] == "session.language" and m["seq"] > last)
        now += 0.7
        await host.send({"type": "session.end"})
        assert await host.closed() == 1000
    committed = [seconds for _, seconds in hub.operations.values()]
    assert committed == [1, 1]
    assert hub.available == 3598


async def test_no_call_cannot_submit_live_audio_and_other_modes_keep_their_behavior(env, account):
    _, billing, hub = account
    hub.available = 0
    services = env.services(env.settings())
    services.ruby_billing = billing
    async with GatewayServer(services) as gw:
        assessment = ProtocolClient(gw.url)
        await assessment.start(no_call=True)
        await assessment.say("fixture")
        assert (await assessment.wait_type("error"))["code"] == "bad_frame"
        await assessment.send({"type": "session.end"})
        assert await assessment.closed() == 1000
        meeting = ProtocolClient(gw.url)
        await meeting.start(mode="meeting")
        await meeting.send({"type": "mode.set", "mode": "interview"})
        assert (await meeting.wait_type("error"))["code"] == "no_minutes"
        await meeting.send({"type": "session.end"})
        assert await meeting.closed() == 1000
    assert not hub.operations
