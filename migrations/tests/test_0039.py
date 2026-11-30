"""Upgrade a populated payer database and exercise the account-creation trigger."""

from urllib.parse import urlsplit, urlunsplit
from uuid import UUID, uuid4

import asyncpg
import pytest

from copilot_core.migrate import load_migrations
from copilot_core.teststack import MIGRATIONS, admin_url

pytestmark = pytest.mark.stack


async def create_account(conn: asyncpg.Connection, account_id: UUID) -> None:
    await conn.execute(
        "insert into app.accounts(id,email,display_name) values($1,$2,'Member')"
        " on conflict(id) do nothing",
        account_id,
        f"{account_id}@example.com",
    )


async def test_signup_default_is_snapshotted_when_a_payer_is_created():
    admin = await asyncpg.connect(admin_url())
    name = f"copilot_minute_defaults_{uuid4().hex[:12]}"
    await admin.execute(f'create database "{name}"')
    url = urlunsplit(urlsplit(admin_url())._replace(path=f"/{name}"))
    try:
        conn = await asyncpg.connect(url)
        try:
            migrations = load_migrations(MIGRATIONS)
            for migration in migrations:
                if migration.version == "0039":
                    break
                async with conn.transaction():
                    await conn.execute(migration.sql)

            unassigned, manual = uuid4(), uuid4()
            await create_account(conn, unassigned)
            await create_account(conn, manual)
            await conn.execute("insert into app.account_minute_allocations values($1, 48)", manual)
            async with conn.transaction():
                await conn.execute(next(m.sql for m in migrations if m.version == "0039"))

            initial_default, paid_default, legacy_import = uuid4(), uuid4(), uuid4()
            await create_account(conn, initial_default)
            async with conn.transaction():
                await conn.execute("set local role app_api")
                assert await conn.fetchval("select count(*) from app.account_minute_defaults") == 0
                update = (
                    "update app.account_minute_defaults set assigned_minutes=90 where singleton"
                )
                assert await conn.execute(update) == "UPDATE 0"
                await conn.execute("select set_config('app.manage_minutes', '1', true)")
                assert await conn.execute(update) == "UPDATE 1"

            # Normal account creation only needs ordinary sign-in permissions.
            async with conn.transaction():
                await conn.execute("set local role app_api")
                await conn.execute(
                    "select set_config('app.account_id', $1, true)", str(paid_default)
                )
                await create_account(conn, paid_default)
            # A legacy personal workspace import also goes through the account trigger.
            await conn.execute(
                "insert into app.users(id,email,display_name) values($1,$2,'Imported')",
                legacy_import,
                f"{legacy_import}@example.com",
            )

            await conn.execute("update app.account_minute_defaults set assigned_minutes=0")
            for account_id in (unassigned, manual, initial_default, paid_default):
                await create_account(conn, account_id)
            allocations = await conn.fetch(
                "select account_id, assigned_minutes from app.account_minute_allocations"
            )
            assert {r["account_id"]: r["assigned_minutes"] for r in allocations} == {
                manual: 48,
                initial_default: 0,
                paid_default: 90,
                legacy_import: 90,
            }
        finally:
            await conn.close()
    finally:
        await admin.execute(f'drop database "{name}" with (force)')
        await admin.close()
