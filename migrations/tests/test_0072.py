"""Both released and preview databases can adopt the desktop Support and Tracker migrations."""

from pathlib import Path
from shutil import copyfile

import asyncpg
import pytest

from copilot_core import teststack
from copilot_core.migrate import apply

pytestmark = pytest.mark.stack

REPORTS = "0070_desktop_support_reports"
REVIEW = "0071_session_review_outputs"
SETUP = "0072_application_session_setup"


@pytest.mark.parametrize("preview", [False, True], ids=["released", "tracker-preview"])
async def test_desktop_support_and_tracker_upgrade(tmp_path: Path, monkeypatch, preview: bool):
    migrations = teststack.MIGRATIONS
    for path in migrations.glob("*.sql"):
        if path.name[:4] < "0070":
            copyfile(path, tmp_path / path.name)
    if preview:
        copyfile(migrations / f"{SETUP}.sql", tmp_path / "0070_application_session_setup.sql")
        copyfile(migrations / f"{REVIEW}.sql", tmp_path / f"{REVIEW}.sql")
    else:
        copyfile(migrations / f"{REPORTS}.sql", tmp_path / f"{REPORTS}.sql")
    monkeypatch.setattr(teststack, "MIGRATIONS", tmp_path)
    async with teststack.temp_database("support_tracker_upgrade") as url:
        conn = await asyncpg.connect(url)
        try:
            receipt = "select checksum, applied_at from public.schema_migrations where version=$1"
            previous = await conn.fetchrow(receipt, "0070")
            assert previous is not None
            pending = await apply(url, migrations, status_only=True)
            assert [name for name in pending if name[:4] <= "0072"] == (
                [REPORTS] if preview else [REVIEW, SETUP]
            )
            assert await conn.fetchrow(receipt, "0072") is None
            assert await apply(url, migrations) == pending
            assert await conn.fetchrow(receipt, "0072" if preview else "0070") == previous
            assert await apply(url, migrations) == []
            assert await conn.fetchval(
                "select to_regclass('app.desktop_support_reports') is not null "
                "and to_regclass('app.application_setup_selections') is not null"
            )
        finally:
            await conn.close()
