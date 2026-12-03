"""Upgrade real profile-local connections to account connections without losing preparation."""

from pathlib import Path
from shutil import copyfile
from uuid import uuid4

import asyncpg
import pytest

from copilot_core import teststack
from copilot_core.migrate import apply

pytestmark = pytest.mark.stack


async def test_calendar_connection_upgrade_preserves_grants_and_original_setup(
    tmp_path: Path, monkeypatch
) -> None:
    migrations = teststack.MIGRATIONS
    for path in migrations.glob("*.sql"):
        if path.name[:4] < "0048":
            copyfile(path, tmp_path / path.name)
    monkeypatch.setattr(teststack, "MIGRATIONS", tmp_path)
    async with teststack.temp_database("calendar_connection_upgrade") as url:
        conn = await asyncpg.connect(url)
        try:
            owner, other, work = uuid4(), uuid4(), uuid4()
            await conn.executemany(
                "insert into app.accounts(id,email,display_name) values($1,$2,'Account')",
                [(a, f"{a}@example.com") for a in (owner, other)],
            )
            await conn.execute(
                "insert into app.workspaces(id,email,display_name,owner_id,created_by_account_id,"
                "kind) values($1,$2,'Work',$3,$3,'career')",
                work,
                f"{work}@example.com",
                owner,
            )
            first, duplicate, fifth, outlook, separate = [uuid4() for _ in range(5)]
            await conn.executemany(
                "insert into app.calendar_connections"
                "(id,user_id,profile_id,provider,account_number,created_at,token_enc,cache_enc,"
                "token_key_version,cache_key_version,selected_calendars)"
                " values($1,$2,$3,$4,$5,'2026-01-01'::timestamptz+$6*interval '1 day',"
                "$7,$8,2,3,array['team'])",
                [
                    (id_, account, profile, provider, number, day, id_.bytes, b"cache")
                    for id_, account, profile, provider, number, day in (
                        (first, owner, owner, "google", 1, 1),
                        (duplicate, owner, work, "google", 1, 2),
                        (fifth, owner, owner, "google", 5, 3),
                        (outlook, owner, work, "outlook", 1, 4),
                        (separate, other, other, "google", 1, 5),
                    )
                ],
            )
            instance, rule = uuid4(), uuid4()
            occurrence_sql = (
                "insert into app.calendar_meeting_context"
                "(id,user_id,connection_id,calendar_id,instance_id,context_enc,key_version)"
                " values($1,$2,$3,'team','meeting',$4,2)"
            )
            await conn.execute(occurrence_sql, instance, owner, duplicate, b"occurrence")
            await conn.execute(
                "insert into app.calendar_series_setup"
                "(id,account_id,connection_id,calendar_id,series_id,context_enc,key_version)"
                " values($1,$2,$3,'team','weekly',$4,3)",
                rule,
                owner,
                duplicate,
                b"series",
            )
            upgrade = next(migrations.glob("0048_*.sql"))
            copyfile(upgrade, tmp_path / upgrade.name)
            assert await apply(url, tmp_path) == [upgrade.stem]

            grants = await conn.fetch(
                "select id,account_number,token_enc,cache_enc,token_key_version,cache_key_version,"
                "selected_calendars from app.calendar_connections"
            )
            assert {r["id"]: r["account_number"] for r in grants} == {
                first: 1,
                duplicate: 6,
                fifth: 5,
                outlook: 1,
                separate: 1,
            }
            for row in grants:
                assert tuple(row.values())[2:] == (row["id"].bytes, b"cache", 2, 3, ["team"])
            for table, row_id, encrypted in (
                ("calendar_meeting_context", instance, b"occurrence"),
                ("calendar_series_setup", rule, b"series"),
            ):
                migrated = await conn.fetchrow(
                    f"select profile_id,context_enc from app.{table} where id=$1", row_id
                )
                assert migrated is not None
                assert tuple(migrated) == (work, encrypted)
                async with conn.transaction():
                    await conn.execute("set local role app_api")
                    await conn.execute("select set_config('app.account_id',$1,true)", str(owner))
                    with pytest.raises(asyncpg.InsufficientPrivilegeError):
                        await conn.execute(
                            f"update app.{table} set profile_id=$1 where id=$2", other, row_id
                        )

            # Other workspaces can configure the very same occurrence and baseline independently.
            personal_instance, personal_rule = uuid4(), uuid4()
            await conn.execute(
                "insert into app.calendar_meeting_context"
                "(id,user_id,connection_id,profile_id,calendar_id,instance_id,context_enc,key_version)"
                " values($1,$2,$3,$2,'team','meeting',$4,2)",
                personal_instance,
                owner,
                duplicate,
                b"personal occurrence",
            )
            await conn.execute(
                "insert into app.calendar_series_setup"
                "(id,account_id,connection_id,profile_id,calendar_id,series_id,context_enc,key_version)"
                " values($1,$2,$3,$2,'team','weekly',$4,3)",
                personal_rule,
                owner,
                duplicate,
                b"personal series",
            )
            with pytest.raises(asyncpg.UniqueViolationError):
                await conn.execute(
                    "insert into app.calendar_connections"
                    "(id,user_id,profile_id,provider,account_number)"
                    " values($1,$2,$3,'google',5)",
                    uuid4(),
                    owner,
                    work,
                )
            await conn.execute("delete from app.workspaces where id=$1", work)
            retained = await conn.fetchrow(
                "select profile_id,token_enc,selected_calendars from app.calendar_connections"
                " where id=$1",
                duplicate,
            )
            assert retained is not None
            assert tuple(retained) == (None, duplicate.bytes, ["team"])
            assert (
                await conn.fetchval("select id from app.calendar_meeting_context")
                == personal_instance
            )
            assert await conn.fetchval("select id from app.calendar_series_setup") == personal_rule
            assert await conn.fetchval("select count(*) from app.calendar_connections") == 5
        finally:
            await conn.close()
