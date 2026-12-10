"""Apply the plain SQL migrations in ``migrations/`` in filename order.

Each file runs in its own transaction and is recorded in ``public.schema_migrations``
with a checksum, so an applied migration that is edited later is reported instead of
silently skipped. An advisory lock keeps two runners from applying at the same time.

Usage (from the repo root)::

    uv run copilot-migrate                 # apply pending migrations
    uv run copilot-migrate --status        # list applied and pending

The connection comes from ``COPILOT_DATABASE_URL`` (or ``--database-url``).
"""

import argparse
import asyncio
import hashlib
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

import asyncpg

DEFAULT_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/copilot"
LOCK_ID = 0x636F70696C6F74  # "copilot"
FILENAME = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")


@dataclass(frozen=True)
class Migration:
    version: str
    name: str
    sql: str

    @property
    def checksum(self) -> str:
        return hashlib.sha256(self.sql.encode()).hexdigest()


def load_migrations(directory: Path) -> list[Migration]:
    migrations: list[Migration] = []
    for path in sorted(directory.glob("*.sql")):
        match = FILENAME.match(path.name)
        if not match:
            raise SystemExit(f"bad migration filename {path.name}: expected NNNN_name.sql")
        # Normalize line endings so the checksum is the same on Windows and Linux.
        sql = path.read_text(encoding="utf-8").replace("\r\n", "\n")
        migrations.append(Migration(match.group(1), path.stem, sql))
    versions = [m.version for m in migrations]
    if len(set(versions)) != len(versions):
        raise SystemExit(f"duplicate migration version in {directory}")
    return migrations


async def renumber_tracker_preview(
    conn: asyncpg.Connection,
    migrations: list[Migration],
    applied: dict[str, dict[str, str]],
    *,
    status_only: bool,
) -> None:
    """Normalize verified desktop preview receipts in memory. Persist moves only when applying."""
    by_name = {migration.name: migration for migration in migrations}
    updated = applied.copy()
    moves: list[tuple[str, str, str]] = []
    for name, old_versions in (
        ("0076_application_session_setup", ("0070", "0072")),
        ("0075_session_review_outputs", ("0071",)),
        ("0068_tracker_placements", ("0063", "0064", "0065")),
        ("0067_hubruby_application_baseline", ("0062", "0063", "0064")),
    ):
        current = by_name.get(name)
        if current is None:
            continue
        suffix = name.split("_", 1)[1]
        for version in old_versions:
            old_name = f"{version}_{suffix}"
            previous = updated.get(version)
            if previous is None or previous["name"] != old_name:
                continue
            if previous["checksum"] != current.checksum or current.version in updated:
                raise SystemExit(f"Cannot safely renumber previously applied migration {old_name}")
            moves.append((current.version, name, version))
            del updated[version]
            updated[current.version] = {**previous, "name": name, "version": current.version}
    if not moves:
        return
    if not status_only:
        # The caller holds the ordinary migration advisory lock. Update only receipts, retaining
        # their original checksums/timestamps. All aliases are validated before writing anything.
        async with conn.transaction():
            await conn.executemany(
                "update public.schema_migrations set version=$1, name=$2 where version=$3", moves
            )
    applied.clear()
    applied.update(updated)


async def apply(database_url: str, directory: Path, *, status_only: bool = False) -> list[str]:
    """Apply pending migrations; return the names of those applied (or pending)."""
    migrations = load_migrations(directory)
    conn = await asyncpg.connect(database_url)
    try:
        await conn.execute("select pg_advisory_lock($1)", LOCK_ID)
        await conn.execute(
            """
            create table if not exists public.schema_migrations (
              version    text primary key,
              name       text not null,
              checksum   text not null,
              applied_at timestamptz not null default now()
            )
            """
        )
        applied = {
            r["version"]: dict(r)
            for r in await conn.fetch(
                "select version, name, checksum from public.schema_migrations"
            )
        }
        await renumber_tracker_preview(conn, migrations, applied, status_only=status_only)
        done: list[str] = []
        for m in migrations:
            row = applied.get(m.version)
            if row is not None:
                if row["checksum"] != m.checksum:
                    raise SystemExit(
                        f"migration {m.name} was changed after it was applied; "
                        "add a new migration instead"
                    )
                continue
            if status_only:
                done.append(m.name)
                continue
            async with conn.transaction():
                # Record first: a migration may `set local role`, which lasts until commit.
                # If the migration fails, the transaction rolls this row back too.
                await conn.execute(
                    "insert into public.schema_migrations (version, name, checksum)"
                    " values ($1, $2, $3)",
                    m.version,
                    m.name,
                    m.checksum,
                )
                try:
                    await conn.execute(m.sql)
                except asyncpg.PostgresError as exc:
                    exc.add_note(f"Migration failed: {m.name}; its transaction was rolled back.")
                    raise
            done.append(m.name)
        return done
    finally:
        await conn.close()


def run() -> None:
    parser = argparse.ArgumentParser(description="Apply SQL migrations in order.")
    parser.add_argument(
        "--database-url", default=os.environ.get("COPILOT_DATABASE_URL", DEFAULT_DATABASE_URL)
    )
    parser.add_argument(
        "--dir",
        type=Path,
        default=Path(os.environ.get("COPILOT_MIGRATIONS_DIR", "migrations")),
        help="migrations directory (default: ./migrations)",
    )
    parser.add_argument("--status", action="store_true", help="list pending migrations only")
    args = parser.parse_args()
    if not args.dir.is_dir():
        sys.exit(f"migrations directory not found: {args.dir} (run from the repo root)")
    names = asyncio.run(apply(args.database_url, args.dir, status_only=args.status))
    verb = "pending" if args.status else "applied"
    print(f"{len(names)} migration(s) {verb}" + "".join(f"\n  {n}" for n in names))
