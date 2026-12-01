"""CoRuby change capture and real asyncpg delivery on a disposable PostgreSQL database."""

import asyncio
import json
from uuid import uuid4

import asyncpg
import httpx2
import pytest

from copilot_core.devroles import role_url
from copilot_core.teststack import temp_database
from copilot_worker import hubruby_bootstrap as bootstrap
from copilot_worker import hubruby_registry as registry

pytestmark = pytest.mark.stack


def accepted(request):
    revision = json.loads(request.content)["revision"]
    return httpx2.Response(204, headers={"X-HubRuby-Payer-Revision": str(revision)})


async def claim_required(conn: asyncpg.Connection) -> registry.Delivery:
    item = await registry.claim(conn)
    assert item is not None, "expected a pending CoRuby registry delivery"
    return item


@pytest.fixture
async def database():
    # Use the real migration runner and production table/view/RLS structure.
    async with temp_database("registry_test_coruby") as dsn:
        conn = await asyncpg.connect(dsn)
        try:
            yield conn, dsn
        finally:
            await conn.close()


async def record(conn, payer):
    await conn.execute(
        "insert into app.accounts(id,email,display_name) "
        "values ($1,'product@career-os.invalid','Fixture')",
        payer,
    )
    await conn.execute(
        "insert into app.account_identities(account_id,provider,realm,subject,email) "
        "values ($1,'career_os','default','user:typed-id',null)",
        payer,
    )
    await conn.execute(
        "insert into app.integrations(user_id,provider,status,external_id,external_kind,"
        "hub_link_id,token_enc,key_version,scopes) values "
        "($1,'career_os','active','typed-id','super_admin','cpl_123456789abcdef0',$2,1,'{}')",
        payer,
        b"synthetic-ciphertext",
    )


async def test_production_roles_can_capture_and_deliver_only_as_authorized(database):
    owner, dsn = database
    actor, system = (
        await asyncpg.connect(role_url(dsn, "app_api")),
        await asyncpg.connect(role_url(dsn, "app_system")),
    )
    uid = uuid4()
    try:
        async with actor.transaction():
            await actor.execute(
                "select set_config('app.user_id',$1,true),set_config('app.account_id',$1,true)",
                str(uid),
            )
            await record(actor, uid)
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            await actor.fetch("select * from app.hubruby_account_delivery")
        assert await system.fetchval("select rolbypassrls from pg_roles where rolname=current_user")
        item = await claim_required(system)
        assert item.revision == 3
        assert len(item.rows) == 2
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(accepted)) as client:
            await registry.deliver(system, client, "https://fixture.test/", item)
        assert await owner.fetchval("select available_at is null from app.hubruby_account_delivery")
    finally:
        await actor.close()
        await system.close()


async def test_revision_and_payload_follow_real_mutation_commit_and_deletion(database):
    conn, _ = database
    payer = uuid4()
    tx = conn.transaction()
    await tx.start()
    await record(conn, payer)
    await tx.rollback()
    assert await registry.claim(conn) is None
    async with conn.transaction():
        await record(conn, payer)
    first = await claim_required(conn)
    assert first.revision == 3
    assert [r["via"] for r in first.rows] == ["integration", "sign_in"]
    assert [r["principal_kind"] for r in first.rows] == ["admin", "user"]
    assert first.rows[0]["hub_link_id"] == "cpl_123456789abcdef0"
    assert "hub_link_id" not in first.rows[1]
    assert all(r["email"] is None for r in first.rows)
    await conn.execute("update app.integrations set last_sync_at=now()")
    assert (
        await conn.fetchval("select revision from app.hubruby_account_delivery") == first.revision
    )
    await conn.execute("update app.accounts set email='current@example.test'")
    await conn.execute("update app.integrations set status='revoked'")
    second = await claim_required(conn)
    assert second.revision == first.revision + 2
    assert [r["via"] for r in second.rows] == ["sign_in"]
    assert second.rows[0]["email"] == "current@example.test"
    # Match the product deletion workflow: retire the personal workspace and its payer.
    async with conn.transaction():
        await conn.execute(
            "update app.workspaces set status='deleting' where id in "
            "(select workspace_id from app.workspace_memberships where account_id=$1)",
            payer,
        )
        await conn.execute("update app.accounts set status='deleting' where id=$1", payer)
    marked = await claim_required(conn)
    assert marked.rows[0]["status"] == "deleting"
    await conn.execute("delete from app.accounts where id=$1", payer)
    deletion = await claim_required(conn)
    assert deletion.revision > second.revision
    assert deletion.rows == []
    arrivals = []

    async def receive(request):
        arrivals.append(json.loads(request.content))
        return accepted(request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(receive)) as client:
        # Lost network response on an old revision cannot acknowledge the newer tombstone.
        await registry.deliver(conn, client, "https://fixture.test/", first)
        assert (
            await conn.fetchval("select lease_id from app.hubruby_account_delivery")
            == deletion.lease
        )
        await registry.deliver(conn, client, "https://fixture.test/", deletion)
        await registry.deliver(conn, client, "https://fixture.test/", second)
    assert arrivals[1] == {"revision": deletion.revision, "deleted": True, "rows": []}
    assert await registry.claim(conn) is None
    assert (
        await conn.fetchval("select revision from app.hubruby_account_delivery")
        == deletion.revision
    )


@pytest.mark.parametrize("response_status", [200, 503])
async def test_pending_retry_conflict_and_recovery_on_new_change(database, response_status):
    conn, _ = database
    uid = uuid4()
    await record(conn, uid)
    first = await claim_required(conn)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(response_status, text="not accepted")
        )
    ) as client:
        await registry.deliver(conn, client, "https://fixture.test/", first)
    assert await conn.fetchval(
        "select available_at > now() and lease_id is null from app.hubruby_account_delivery"
    )
    await conn.execute("update app.hubruby_account_delivery set available_at=now()")
    retry = await claim_required(conn)
    assert retry.revision == first.revision
    assert retry.lease != first.lease
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(409))
    ) as client:
        await registry.deliver(conn, client, "https://fixture.test/", retry)
    assert await conn.fetchval(
        "select conflict and available_at is null from app.hubruby_account_delivery"
    )
    assert await registry.claim(conn) is None
    async with conn.transaction():
        await conn.execute(
            "update app.workspaces set status='deleting' where id in "
            "(select workspace_id from app.workspace_memberships where account_id=$1)",
            uid,
        )
        await conn.execute("update app.accounts set status='disabled' where id=$1", uid)
    changed = await claim_required(conn)
    assert changed.revision > retry.revision
    assert changed.rows[0]["status"] == "disabled"
    # A legacy link can acquire a public ID before its user/admin type is verified.
    await conn.execute("update app.integrations set external_kind=null")
    legacy = await claim_required(conn)
    delegated = next(row for row in legacy.rows if row["via"] == "integration")
    assert delegated["principal_kind"] is None
    assert "hub_link_id" not in delegated


async def test_listener_drains_on_startup_then_wakes_for_new_commits(database):
    writer, dsn = database
    uid = uuid4()
    await record(writer, uid)
    sent = asyncio.Queue()

    async def endpoint(request):
        sent.put_nowait(json.loads(request.content))
        return accepted(request)

    consumer = await asyncpg.connect(dsn)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(endpoint)) as client:
        task = asyncio.create_task(registry.listen(consumer, client, "http://localhost/"))
        try:
            assert (await asyncio.wait_for(sent.get(), 3))["revision"] == 3
            await writer.execute("delete from app.account_identities")
            event = await asyncio.wait_for(sent.get(), 3)
            assert event["revision"] == 4
            assert [r["via"] for r in event["rows"]] == ["integration"]
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await consumer.close()


async def test_only_exact_current_revision_acknowledges_and_ahead_on_current_lease_blocks(
    database, caplog
):
    conn, _ = database
    uid = uuid4()
    await record(conn, uid)
    old = await claim_required(conn)
    await conn.execute("update app.accounts set display_name='Changed' where id=$1", uid)
    current = await claim_required(conn)
    for ack in ("", "oops", "-1", "0", str(2**63), str(current.revision - 1)):
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(
                lambda _, ack=ack: httpx2.Response(204, headers={"X-HubRuby-Payer-Revision": ack})
            )
        ) as client:
            await registry.deliver(conn, client, "https://fixture.test/", current)
        assert await conn.fetchval(
            "select available_at is not null and not conflict from app.hubruby_account_delivery"
        )
        await conn.execute("update app.hubruby_account_delivery set available_at=now()")
        current = await claim_required(conn)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(
                204, headers={"X-HubRuby-Payer-Revision": str(current.revision + 5)}
            )
        )
    ) as ahead:
        await registry.deliver(conn, ahead, "https://fixture.test/", old)
        assert (
            await conn.fetchval("select lease_id from app.hubruby_account_delivery")
            == current.lease
        )
        assert "revision conflict" not in caplog.text
        await registry.deliver(conn, ahead, "https://fixture.test/", current)
    assert await conn.fetchval(
        "select conflict and available_at is null from app.hubruby_account_delivery"
    )
    assert "revision conflict" in caplog.text


async def test_attested_baseline_requires_capture_and_projects_all_accounts(database):
    owner, dsn = database
    system_dsn = role_url(dsn, "app_system")
    with pytest.raises(bootstrap.BootstrapError, match="primary account database"):
        await bootstrap.source_manifest(role_url(dsn, "app_api"), confirm_empty=True)
    with pytest.raises(bootstrap.BootstrapError, match="count"):
        await bootstrap.source_manifest(system_dsn, confirm_empty=False)
    empty = await bootstrap.source_manifest(system_dsn, confirm_empty=True)
    assert empty["account_count"] == empty["row_count"] == 0
    async with owner.transaction():
        await record(owner, uuid4())
    manifest = await bootstrap.source_manifest(system_dsn, confirm_empty=False)
    assert manifest["account_count"] == 1
    assert manifest["row_count"] == 2
    assert manifest["digest"] == bootstrap.manifest_digest(manifest["rows"])
    claims = {row["via"]: row for row in manifest["rows"]}
    assert claims["integration"]["hub_link_id"] == "cpl_123456789abcdef0"
    assert claims["sign_in"]["principal_kind"] == "user"
    assert all(row["email"] is None for row in manifest["rows"])
    await owner.execute("alter table app.accounts disable trigger xruby_account_registry_change")
    with pytest.raises(bootstrap.BootstrapError, match="capture triggers"):
        await bootstrap.source_manifest(system_dsn, confirm_empty=False)
