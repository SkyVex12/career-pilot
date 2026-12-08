from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from copilot_core.migrate import Migration, _renumber_tracker_preview, load_migrations

REPO_MIGRATIONS = Path(__file__).resolve().parents[3] / "migrations"


def test_repo_migrations_load_in_order() -> None:
    migrations = load_migrations(REPO_MIGRATIONS)
    assert migrations[0].name == "0001_initial"
    assert [m.version for m in migrations] == sorted(m.version for m in migrations)


@pytest.mark.asyncio
@pytest.mark.parametrize("status_only", [True, False])
@pytest.mark.parametrize(("old_base", "old_placement"), [("0062", "0063"), ("0063", "0064")])
async def test_renumbered_preview_does_not_reapply_its_sql(
    status_only: bool, old_base: str, old_placement: str
) -> None:
    migrations = load_migrations(REPO_MIGRATIONS)
    baseline = next(item for item in migrations if item.name == "0064_hubruby_application_baseline")
    placement = next(item for item in migrations if item.name == "0065_tracker_placements")
    applied = {
        old_base: {
            "name": f"{old_base}_hubruby_application_baseline",
            "checksum": baseline.checksum,
        },
        old_placement: {
            "name": f"{old_placement}_tracker_placements",
            "checksum": placement.checksum,
        },
    }
    conn = MagicMock()
    conn.executemany = AsyncMock()
    await _renumber_tracker_preview(conn, migrations, applied, status_only=status_only)
    assert {version: row["name"] for version, row in applied.items()} == {
        "0064": baseline.name,
        "0065": placement.name,
    }
    if status_only:
        conn.executemany.assert_not_awaited()
    else:
        assert conn.executemany.await_args.args[1] == [
            ("0065", placement.name, old_placement),
            ("0064", baseline.name, old_base),
        ]


@pytest.mark.asyncio
async def test_preview_checksum_mismatch_preserves_migration_history() -> None:
    baseline = Migration("0064", "0064_hubruby_application_baseline", "select 1")
    conn = MagicMock()
    conn.executemany = AsyncMock()
    applied = {"0062": {"name": "0062_hubruby_application_baseline", "checksum": "different"}}
    with pytest.raises(SystemExit, match="Cannot safely renumber"):
        await _renumber_tracker_preview(conn, [baseline], applied, status_only=False)
    conn.executemany.assert_not_awaited()


def test_checksum_ignores_line_endings(tmp_path: Path) -> None:
    (tmp_path / "0001_a.sql").write_bytes(b"select 1;\r\nselect 2;\r\n")
    crlf = load_migrations(tmp_path)[0].checksum
    (tmp_path / "0001_a.sql").write_bytes(b"select 1;\nselect 2;\n")
    assert load_migrations(tmp_path)[0].checksum == crlf


@pytest.mark.parametrize("name", ["1_short.sql", "0001-dash.sql", "0001_Upper.sql"])
def test_rejects_bad_filenames(tmp_path: Path, name: str) -> None:
    (tmp_path / name).write_text("select 1;")
    with pytest.raises(SystemExit, match="bad migration filename"):
        load_migrations(tmp_path)


def test_rejects_duplicate_versions(tmp_path: Path) -> None:
    (tmp_path / "0001_a.sql").write_text("select 1;")
    (tmp_path / "0001_b.sql").write_text("select 2;")
    with pytest.raises(SystemExit, match="duplicate"):
        load_migrations(tmp_path)


@pytest.mark.asyncio
async def test_main_history_is_untouched_and_conflicting_preview_is_rejected_atomically() -> None:
    migrations = load_migrations(REPO_MIGRATIONS)
    baseline = next(m for m in migrations if m.name == "0064_hubruby_application_baseline")
    placement = next(m for m in migrations if m.name == "0065_tracker_placements")
    conn = MagicMock()
    conn.executemany = AsyncMock()
    main = {
        "0062": {"name": "0062_session_audit", "checksum": "official audit"},
        "0063": {"name": "0063_work_connectors", "checksum": "official connector"},
    }
    unchanged = main.copy()
    await _renumber_tracker_preview(conn, migrations, main, status_only=False)
    assert main == unchanged
    conn.executemany.assert_not_awaited()
    corrupt = {
        "0062": {"name": "0062_hubruby_application_baseline", "checksum": "changed"},
        "0063": {"name": "0063_tracker_placements", "checksum": placement.checksum},
    }
    occupied = {
        "0062": {"name": "0062_hubruby_application_baseline", "checksum": baseline.checksum},
        "0064": {"name": "different_metadata", "checksum": "unexpected"},
    }
    for receipts in (corrupt, occupied):
        original = receipts.copy()
        with pytest.raises(SystemExit, match="Cannot safely renumber"):
            await _renumber_tracker_preview(conn, migrations, receipts, status_only=False)
        assert receipts == original
        conn.executemany.assert_not_awaited()
