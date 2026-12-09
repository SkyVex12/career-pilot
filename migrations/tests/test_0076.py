"""Released and desktop preview databases can upgrade without replaying SQL."""

from pathlib import Path
from shutil import copyfile

import asyncpg
import pytest

from copilot_core import teststack
from copilot_core.migrate import apply

pytestmark = pytest.mark.stack

REPORTS = "0070_desktop_support_reports"
DOCUMENTS = "0071_interview_document_replacements"
RETURNS = "0072_screen_returns"
CONTROL = "0073_invited_screen_control"
AGENTS = "0074_work_connector_chat_agents"
REVIEW = "0075_session_review_outputs"
SETUP = "0076_application_session_setup"
CONTROL_CHANGES = "0077_forward_control_changes"


@pytest.mark.parametrize(
    "history",
    [
        [(REPORTS, "0070")],
        [(REPORTS, "0070"), (DOCUMENTS, "0071")],
        [(REPORTS, "0070"), (DOCUMENTS, "0071"), (RETURNS, "0072")],
        [(SETUP, "0070"), (REVIEW, "0071")],
        [(REPORTS, "0070"), (REVIEW, "0071"), (SETUP, "0072"), (CONTROL, "0073"), (AGENTS, "0074")],
        [
            (REPORTS, "0070"),
            (DOCUMENTS, "0071"),
            (SETUP, "0072"),
            (CONTROL, "0073"),
            (AGENTS, "0074"),
            (REVIEW, "0075"),
        ],
    ],
    ids=[
        "released-through-0070",
        "released-through-0071",
        "released-through-0072",
        "early-tracker-preview",
        "desktop-preview-through-0074",
        "desktop-preview-through-0075",
    ],
)
async def test_desktop_support_and_tracker_upgrade(
    tmp_path: Path, monkeypatch, history: list[tuple[str, str]]
):
    migrations = teststack.MIGRATIONS
    for path in migrations.glob("*.sql"):
        if path.name[:4] < "0070":
            copyfile(path, tmp_path / path.name)
    for name, old_version in history:
        copyfile(migrations / f"{name}.sql", tmp_path / f"{old_version}{name[4:]}.sql")
    monkeypatch.setattr(teststack, "MIGRATIONS", tmp_path)
    async with teststack.temp_database("support_tracker_upgrade") as url:
        conn = await asyncpg.connect(url)
        try:
            receipt_sql = (
                "select version, name, checksum, applied_at from public.schema_migrations "
                "where version >= '0070' order by version"
            )
            previous = await conn.fetch(receipt_sql)
            pending = await apply(url, migrations, status_only=True)
            existing = {name for name, _ in history}
            assert [name for name in pending if name[:4] <= "0077"] == [
                name
                for name in (
                    REPORTS,
                    DOCUMENTS,
                    RETURNS,
                    CONTROL,
                    AGENTS,
                    REVIEW,
                    SETUP,
                    CONTROL_CHANGES,
                )
                if name not in existing
            ]
            assert await conn.fetch(receipt_sql) == previous
            assert await apply(url, migrations) == pending
            final = {row["name"]: row for row in await conn.fetch(receipt_sql)}
            original = {row["version"]: row for row in previous}
            for name, old_version in history:
                assert final[name]["version"] == name[:4]
                assert final[name]["checksum"] == original[old_version]["checksum"]
                assert final[name]["applied_at"] == original[old_version]["applied_at"]
            assert await apply(url, migrations) == []
            assert await conn.fetchval(
                "select to_regclass('app.desktop_support_reports') is not null "
                "and to_regclass('app.application_setup_selections') is not null "
                "and to_regclass('app.documents_interview_revisions') is not null "
                "and to_regclass('app.screen_returns') is not null"
            )
        finally:
            await conn.close()
