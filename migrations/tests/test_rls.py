"""Row-level security test (ARCHITECTURE.md, "Testing and evals").

Creates two users with a row in every user table, then checks for every app role that
user A can neither read nor write user B's rows: reads return only A's rows, inserts
for B are refused, updates and deletes of B's rows touch nothing, and A cannot move its
own rows to B. Roles without a grant on a table must get "permission denied".

Needs the local Postgres (docker compose up -d --wait). Each run migrates a fresh
throwaway database and drops it afterwards. Run with: uv run pytest -m stack
"""

import json
import os
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import pytest
import pytest_asyncio

from copilot_core.migrate import DEFAULT_DATABASE_URL, apply

pytestmark = [pytest.mark.stack, pytest.mark.asyncio(loop_scope="session")]

MIGRATIONS = Path(__file__).resolve().parent.parent
INSUFFICIENT_PRIVILEGE = "42501"  # both "permission denied" and RLS policy violations

APP_ROLES = ["app_api", "app_worker", "app_gateway"]
# Tables each role may read, from the role table in ARCHITECTURE.md.
# resume_versions and interview documents: metadata columns only.
GATEWAY_TABLES = {"users", "applications", "jobs", "interviews", "memory_nodes", "memory_edges",
                  "employers", "resume_versions", "profiles", "integrations",
                  "identities", "knowledge_chunks", "session_seats", "documents",
                  "company_documents"}  # fmt: skip
# integrations: the Career-OS link's status only (a column grant), never the token.
# Tables the gateway reads through a table-wide grant.
GATEWAY_TABLES.add("companion_attachments")
GATEWAY_TABLE_GRANTS = GATEWAY_TABLES - {
    "resume_versions",
    "integrations",
    "documents",
    "company_documents",
}
# Sign-in tables (migration 0014): the API's alone to write, and the workers get nothing.
API_ONLY_TABLES = {"identities", "refresh_tokens"}
# Tables without row-level security, on purpose (system table, workers only).
PRIVATE_API_TABLES = {
    "context_requests",
    "context_brief_versions",
    "calendar_connections",
    "calendar_meeting_context",
    "calendar_series_setup",
    "calendar_event_materials",
    "calendar_appointments",
    "calendar_appointment_setups",
    "companion_attachments",
    "tracker_placements",
    "application_setup_selections",
}
NO_RLS_TABLES = {"job_runs", "career_os_people"}


@dataclass
class World:
    """One user and the parent rows other tables point at."""

    user_id: uuid.UUID = field(default_factory=uuid.uuid4)
    job_id: uuid.UUID = field(default_factory=uuid.uuid4)
    interview_id: uuid.UUID = field(default_factory=uuid.uuid4)
    node_ids: tuple[uuid.UUID, uuid.UUID] = field(
        default_factory=lambda: (uuid.uuid4(), uuid.uuid4())
    )
    session_id: uuid.UUID = field(default_factory=uuid.uuid4)
    question_id: uuid.UUID = field(default_factory=uuid.uuid4)
    employer_id: uuid.UUID = field(default_factory=uuid.uuid4)
    work_log_id: uuid.UUID = field(default_factory=uuid.uuid4)
    company_document_id: uuid.UUID = field(default_factory=uuid.uuid4)
    company_document_revision_id: uuid.UUID = field(default_factory=uuid.uuid4)
    resume_version_id: uuid.UUID = field(default_factory=uuid.uuid4)
    document_id: uuid.UUID = field(default_factory=uuid.uuid4)
    interview_document_id: uuid.UUID = field(default_factory=uuid.uuid4)
    conversation_id: uuid.UUID = field(default_factory=uuid.uuid4)
    practice_id: uuid.UUID = field(default_factory=uuid.uuid4)
    context_id: uuid.UUID = field(default_factory=uuid.uuid4)
    context_version_id: uuid.UUID = field(default_factory=uuid.uuid4)
    calendar_id: uuid.UUID = field(default_factory=uuid.uuid4)
    appointment_id: uuid.UUID = field(default_factory=uuid.uuid4)


NOW = datetime(2026, 10, 5, 15, 0, tzinfo=UTC)
# A third account, the guest on both users' seats (migration 0017): neither A nor B.
GUEST_ID = uuid.UUID("0192f3a9-55c2-7b10-a4e1-00000000009e")
RELS = ["part_of", "demonstrates", "used", "worked_with", "about", "follows_up"]
PROVIDERS = ["github", "jira", "slack", "google_calendar", "microsoft_calendar"]


def _id(w: World, n: int, canonical: uuid.UUID) -> uuid.UUID:
    return canonical if n == 0 else uuid.uuid4()


# A valid row for each user table. n == 0 is the seeded row; n > 0 makes a new row with
# fresh keys. Order matters: parents come before the tables that reference them.
ROWS: dict[str, Callable[[World, int], dict[str, Any]]] = {
    "users": lambda w, n: {
        "id": w.user_id if n == 0 else uuid.uuid4(),
        "email": f"{uuid.uuid4().hex}@example.com",
        "display_name": "Test user",
    },
    "data_revisions": lambda w, n: {
        "user_id": w.user_id,
        "domain": f"test-{n}",
        "revision": 1,
    },
    "data_changes": lambda w, n: {
        "user_id": w.user_id,
        "domain": f"test-{n}",
        "resource": "test",
        "resource_id": str(uuid.uuid4()),
        "revision": 1,
        "deleted": False,
    },
    # The listing points to a real workspace (the personal workspace suffices here).
    "profiles": lambda w, n: {
        "id": w.user_id if n == 0 else uuid.uuid4(),
        "user_id": w.user_id,
        "career_os_user_id": f"u{n}",
        "name": f"Profile {n}",
    },
    "employers": lambda w, n: {
        "id": _id(w, n, w.employer_id),
        "user_id": w.user_id,
        "name": "Fernhill Logistics",
    },
    "work_logs": lambda w, n: {
        "id": _id(w, n, w.work_log_id),
        "user_id": w.user_id,
        "employer_id": w.employer_id,
        "day": date(2026, 10, 1) + timedelta(days=n),
        "text_enc": b"ciphertext",
        "key_version": 1,
        "content_sha256": "0" * 64,
    },
    "company_documents": lambda w, n: {
        "id": _id(w, n, w.company_document_id),
        "user_id": w.user_id,
        "employer_id": w.employer_id,
        "work_log_id": w.work_log_id,
        "name_enc": b"ciphertext",
        "key_version": 1,
        "s3_key": f"uploads/{w.user_id}/employers/{w.employer_id}/{n}",
        "sha256": "0" * 64,
        "content_type": "text/markdown",
        "size_bytes": 10,
    },
    "knowledge_chunks": lambda w, n: {
        "id": uuid.uuid4(),
        "user_id": w.user_id,
        "employer_id": w.employer_id,
        "document_id": w.company_document_id,
        "document_revision_id": w.company_document_revision_id,
        "ord": n,
        "body_enc": b"ciphertext",
        "key_version": 1,
    },
    "user_keys": lambda w, n: {"user_id": w.user_id, "version": n + 1, "encrypted_dek": b"dek"},
    "applications": lambda w, n: {
        "id": _id(w, n, w.job_id),
        "user_id": w.user_id,
        "company": "Acme",
        "role": "Engineer",
        "jd_text": "Build things",
    },
    "application_setup_selections": lambda w, n: {
        "application_id": w.job_id,
        "workspace_id": w.user_id,
        "account_id": w.user_id,
    },
    "tracker_placements": lambda w, n: {
        "application_id": w.job_id,
        "workspace_id": w.user_id,
        "account_id": w.user_id,
        "board_id": "board",
        "list_id": f"panel-{n}",
    },
    "interviews": lambda w, n: {
        "id": _id(w, n, w.interview_id),
        "user_id": w.user_id,
        "job_id": w.job_id,
        "round": "technical",
        "starts_at": NOW,
    },
    "memory_nodes": lambda w, n: {
        "id": w.node_ids[n] if n < 2 else uuid.uuid4(),
        "user_id": w.user_id,
        "kind": "commitment",
        "domain": "workplace",
        "employer_id": w.employer_id,
        "title": f"Node {n}",
        "summary": "A commitment",
        "body": {"due_date": "2026-10-06", "state": "open"},
        "source": {"type": "session", "ref": "test"},
    },
    "memory_edges": lambda w, n: {
        "user_id": w.user_id,
        "src": w.node_ids[0],
        "rel": RELS[n],
        "dst": w.node_ids[1],
    },
    "memory_proposals": lambda w, n: {
        "id": uuid.uuid4(),
        "user_id": w.user_id,
        "source": {"type": "company_document"},
        "action": "create",
        "payload": {},
        "employer_id": w.employer_id,
        "company_document_id": w.company_document_id,
    },
    "sessions": lambda w, n: {
        "id": _id(w, n, w.session_id),
        "user_id": w.user_id,
        "mode": "meeting",
        "store_transcript": True,
        "started_at": NOW,
        "employer_id": w.employer_id,
    },
    "session_answer_feedback": lambda w, n: {
        "session_id": w.session_id,
        "user_id": w.user_id,
        "mode": "interview",
        "rating": "yes",
    },
    "transcript_segments": lambda w, n: {
        "session_id": w.session_id,
        "channel": "them",
        "seg_id": n,
        "user_id": w.user_id,
        "start_ms": 0,
        "end_ms": 1000,
        "text_enc": b"ciphertext",
        "key_version": 1,
    },
    "questions": lambda w, n: {
        "id": _id(w, n, w.question_id),
        "session_id": w.session_id,
        "user_id": w.user_id,
        "text_enc": b"ciphertext",
        "key_version": 1,
        "type": "technical",
        "addressed_to_user": True,
        "speculative_kept": True,
        "detected_at": NOW,
    },
    "answers": lambda w, n: {
        "id": uuid.uuid4(),
        "session_id": w.session_id,
        "question_id": w.question_id,
        "user_id": w.user_id,
        "pass": "fast",
        "model": "haiku-4.5",
        "tier": "standard",
        "latency_ms": {"first_token": 500},
    },
    "session_outputs": lambda w, n: {
        "id": uuid.uuid4(),
        "session_id": w.session_id,
        "user_id": w.user_id,
        "kind": "summary",
        "content_enc": b"ciphertext",
        "key_version": 1,
    },
    "documents": lambda w, n: {
        "id": _id(w, n, w.document_id),
        "user_id": w.user_id,
        "kind": "resume",
        "s3_key": f"uploads/{w.user_id}/{n}",
        "sha256": "0" * 64,
    },
    # The seeded version is the base; new ones are tailored versions of the seeded application.
    "resume_versions": lambda w, n: {
        "id": _id(w, n, w.resume_version_id),
        "user_id": w.user_id,
        "kind": "base" if n == 0 else "tailored",
        "application_id": None if n == 0 else w.job_id,
        "label": f"Resume {n}",
        "source": "file",
        "document_id": w.document_id,
        "content_sha256": "0" * 64,
    },
    "integrations": lambda w, n: {
        "user_id": w.user_id,
        "provider": PROVIDERS[n],
        "token_enc": b"ciphertext",
        "key_version": 1,
        "scopes": ["repo"],
    },
    "usage_daily": lambda w, n: {
        "user_id": w.user_id,
        "day": date(2026, 10, 1) + timedelta(days=n),
        "live_seconds": 60,
    },
    "identities": lambda w, n: {
        "provider": "google",
        "subject": f"sub-{w.user_id}-{n}",
        "user_id": w.user_id,
        "email": f"{w.user_id}@example.com",
    },
    "session_seats": lambda w, n: {
        "id": uuid.uuid4(),
        "user_id": w.user_id,
        "session_id": w.session_id if n == 0 else uuid.uuid4(),
        "host_account_id": w.user_id,
        "guest_id": GUEST_ID,
        "host_name": "Host",
        "guest_name": "Guest",
        "guest_email": "guest@example.com",
        "mode": "interview",
        "status": "admitted" if n == 0 else "declined",
        "capabilities": ["view", "note"],
        "expires_at": NOW + timedelta(hours=12),
    },
    "refresh_tokens": lambda w, n: {
        "token_hash": uuid.uuid4().hex * 2,
        "user_id": w.user_id,
        "family_id": w.session_id,
        "email": f"{w.user_id}@example.com",
        "expires_at": NOW + timedelta(days=60),
    },
}
ROWS.update(
    {
        "ask_conversations": lambda w, n: {
            "id": _id(w, n, w.conversation_id),
            "user_id": w.user_id,
            "profile_id": w.user_id,
            "title": "Private Ask",
        },
        "ask_messages": lambda w, n: {
            "id": uuid.uuid4(),
            "user_id": w.user_id,
            "conversation_id": w.conversation_id,
            "request_id": uuid.uuid4(),
            "scope": {},
            "question_enc": b"ciphertext",
            "key_version": 1,
            "status": "done",
        },
        "practice_sessions": lambda w, n: {
            "id": _id(w, n, w.practice_id),
            "user_id": w.user_id,
            "profile_id": w.user_id,
            "request_id": uuid.uuid4(),
            "request_hash": "hash",
            "status": "answering",
            "state_enc": b"ciphertext",
            "key_version": 1,
        },
        "practice_operations": lambda w, n: {
            "id": uuid.uuid4(),
            "user_id": w.user_id,
            "session_id": w.practice_id,
            "kind": "answer",
            "request_hash": "hash",
            "status": "done",
        },
        "context_requests": lambda w, n: {
            "id": _id(w, n, w.context_id),
            "account_id": w.user_id,
            "profile_id": w.user_id,
            "body_enc": b"ciphertext",
            "key_version": 1,
        },
        "context_brief_versions": lambda w, n: {
            "id": _id(w, n, w.context_version_id),
            "account_id": w.user_id,
            "request_id": w.context_id,
            "request_revision": 1,
            "idempotency_key": str(uuid.uuid4()),
            "input_hash": "hash",
            "origin": "paste",
            "body_enc": b"ciphertext",
            "key_version": 1,
        },
        "calendar_connections": lambda w, n: {
            "id": _id(w, n, w.calendar_id),
            "user_id": w.user_id,
            "profile_id": w.user_id,
            "provider": "google",
        },
        "calendar_meeting_context": lambda w, n: {
            "id": uuid.uuid4(),
            "user_id": w.user_id,
            "profile_id": w.user_id,
            "connection_id": w.calendar_id,
            "calendar_id": "primary",
            "instance_id": str(uuid.uuid4()),
            "context_enc": b"ciphertext",
            "key_version": 1,
        },
        "calendar_series_setup": lambda w, n: {
            "id": uuid.uuid4(),
            "account_id": w.user_id,
            "profile_id": w.user_id,
            "connection_id": w.calendar_id,
            "calendar_id": "primary",
            "series_id": str(uuid.uuid4()),
            "context_enc": b"ciphertext",
            "key_version": 1,
        },
        "calendar_event_materials": lambda w, n: {
            "id": uuid.uuid4(),
            "account_id": w.user_id,
            "profile_id": w.user_id,
            "connection_id": w.calendar_id,
            "calendar_id": "primary",
            "instance_id": str(uuid.uuid4()),
            "content_enc": b"ciphertext",
            "key_version": 1,
        },
        "calendar_appointments": lambda w, n: {
            "account_id": w.user_id,
            "id": _id(w, n, w.appointment_id),
            "title_enc": b"ciphertext",
            "key_version": 1,
            "starts_at": NOW,
            "ends_at": NOW + timedelta(hours=1),
        },
        "calendar_appointment_setups": lambda w, n: {
            "account_id": w.user_id,
            "appointment_id": w.appointment_id,
            "profile_id": w.user_id,
            "context_enc": b"ciphertext",
            "key_version": 1,
        },
        "companion_attachments": lambda w, n: {
            "id": uuid.uuid4(),
            "user_id": w.user_id,
            "profile_id": w.user_id,
            "session_id": w.session_id,
            "device_name": "Phone",
            "expires_at": NOW + timedelta(days=365),
        },
    }
)

# Preparation is API-only and deliberately has no DELETE grant. Requests also
# have immutable identity, so the generic CRUD matrix is not its contract.
PREPARATION_ROWS: dict[str, Callable[[World, int], dict[str, Any]]] = {
    "xruby_preparation_requests": lambda w, n: {
        "id": uuid.uuid4(),
        "account_id": w.user_id,
        "profile_id": w.user_id,
        "interview_id": w.interview_id,
        "grant_id": f"rls-test-{n}",
        "grant_ref": "xruby-oauth:access:" + "a" * 64,
        "grant_hash": "b" * 64,
        "source_hash": "c" * 64,
        "request_hash": "d" * 64,
        "key_hash": f"{n:064x}",
        "grant_expires_at": NOW + timedelta(days=365),
    },
    "xruby_preparation_budgets": lambda w, n: {
        "account_id": w.user_id,
        "day": NOW.date() + timedelta(days=n),
        "reservations": 1,
    },
}
USER_TABLES = list(ROWS)
# Views over user tables. They use security_invoker, so the base table's RLS applies;
# their grants are their own (the gateway gets none).
VIEWS = ["commitments", "jobs"]


def tenant_column(table: str) -> str:
    if table in {"tracker_placements", "application_setup_selections"}:
        return "workspace_id"
    return (
        "id"
        if table == "users"
        else (
            "account_id"
            if table
            in {
                "context_requests",
                "context_brief_versions",
                "calendar_series_setup",
                "calendar_event_materials",
                "calendar_appointments",
                "calendar_appointment_setups",
            }
            else "user_id"
        )
    )


def can_read(role: str, table: str) -> bool:
    if table == "session_answer_feedback":
        return False
    if role == "app_worker":
        return table not in API_ONLY_TABLES | PRIVATE_API_TABLES
    return role != "app_gateway" or table in GATEWAY_TABLES


def can_write(role: str, table: str | None = None, *, insert: bool = False) -> bool:
    if table == "application_setup_selections":
        return insert and role == "app_api"
    if table == "session_answer_feedback":
        return False
    if role == "app_worker":
        return table not in API_ONLY_TABLES | PRIVATE_API_TABLES
    return role != "app_gateway"


async def insert(conn: asyncpg.Connection, table: str, row: dict[str, Any]) -> None:
    cols = ", ".join(row)
    params = ", ".join(f"${i}" for i in range(1, len(row) + 1))
    await conn.execute(f"insert into app.{table} ({cols}) values ({params})", *row.values())


async def json_codecs(conn: asyncpg.Connection) -> None:
    for t in ("json", "jsonb"):
        await conn.set_type_codec(t, encoder=json.dumps, decoder=json.loads, schema="pg_catalog")


@dataclass
class Db:
    url: str
    conn: asyncpg.Connection
    a: World
    b: World


@pytest_asyncio.fixture(scope="module", loop_scope="session")
async def db() -> AsyncIterator[Db]:
    admin_url = os.environ.get("COPILOT_DATABASE_URL", DEFAULT_DATABASE_URL)
    try:
        admin = await asyncpg.connect(admin_url, timeout=5)
    except (OSError, asyncpg.PostgresError) as e:
        pytest.fail(
            f"cannot reach Postgres at {admin_url} ({e}). Start the local stack with "
            "`docker compose up -d --wait`, or deselect with -m 'not stack'.",
            pytrace=False,
        )
    name = f"copilot_rls_{uuid.uuid4().hex[:12]}"
    await admin.execute(f'create database "{name}"')
    url = urlunsplit(urlsplit(admin_url)._replace(path=f"/{name}"))
    conn: asyncpg.Connection | None = None
    try:
        await apply(url, MIGRATIONS)
        conn = await asyncpg.connect(url)
        await json_codecs(conn)
        a, b = World(), World()
        async with conn.transaction():  # seeded as the superuser, which bypasses RLS
            await conn.execute(
                "insert into app.users (id, email, display_name) values ($1, 'guest@example.com',"
                " 'Guest')",
                GUEST_ID,
            )
            for w in (a, b):
                for table, make in ROWS.items():
                    await insert(conn, table, make(w, 0))
                    if table == "company_documents":
                        w.company_document_revision_id = await conn.fetchval(
                            "select current_revision_id from app.company_documents where id=$1",
                            w.company_document_id,
                        )
                    if table == "memory_nodes":
                        await insert(conn, table, make(w, 1))
                    if table == "documents":
                        await insert(
                            conn,
                            table,
                            {
                                **make(w, 1),
                                "id": w.interview_document_id,
                                "kind": "interview_document",
                            },
                        )
                for table, make in PREPARATION_ROWS.items():
                    await insert(conn, table, make(w, 0))
        yield Db(url, conn, a, b)
    finally:
        if conn is not None:
            await conn.close()
        await admin.execute(f'drop database if exists "{name}" with (force)')
        await admin.close()


class Rollback(Exception):
    pass


async def as_user(
    db: Db, role: str, user: World, sql: str, *args: Any, actor: uuid.UUID | None = None
) -> tuple[str | None, list[asyncpg.Record], str | None]:
    """Run one statement as `role` for `user` in a transaction that is always rolled back.

    Returns (command status, rows, SQLSTATE of the error or None).
    """
    status: str | None = None
    rows: list[asyncpg.Record] = []
    try:
        async with db.conn.transaction():
            await db.conn.execute(f"set local role {role}")
            await db.conn.execute(
                "select set_config('app.user_id', $1, true),set_config('app.account_id', $2, true)",
                str(user.user_id),
                str(actor or user.user_id),
            )
            if sql.lstrip().lower().startswith("select"):
                rows = await db.conn.fetch(sql, *args)
            else:
                status = await db.conn.execute(sql, *args)
            raise Rollback
    except Rollback:
        return status, rows, None
    except asyncpg.PostgresError as e:
        return None, [], e.sqlstate


@pytest.mark.parametrize("role", APP_ROLES)
@pytest.mark.parametrize("table", [*USER_TABLES, *VIEWS])
async def test_reads_see_only_own_rows(db: Db, role: str, table: str) -> None:
    col = tenant_column(table)
    _, rows, err = await as_user(db, role, db.a, f"select {col} as tenant from app.{table}")
    if not can_read(role, table):
        assert err == INSUFFICIENT_PRIVILEGE, f"{role} should not be able to read {table}"
        return
    assert err is None
    tenants = {r["tenant"] for r in rows}
    assert tenants == {db.a.user_id}, f"{role} read other users' rows from {table}"

    _, rows, err = await as_user(
        db, role, db.a, f"select 1 from app.{table} where {col} = $1", db.b.user_id
    )
    assert err is None
    assert rows == [], f"{role} read user B's rows from {table} with an explicit filter"


@pytest.mark.parametrize("role", APP_ROLES)
@pytest.mark.parametrize("table", USER_TABLES)
async def test_cannot_insert_for_another_user(db: Db, role: str, table: str) -> None:
    row = ROWS[table](db.b, 2)  # a valid new row that belongs to user B
    cols = ", ".join(row)
    params = ", ".join(f"${i}" for i in range(1, len(row) + 1))
    _, _, err = await as_user(
        db, role, db.a, f"insert into app.{table} ({cols}) values ({params})", *row.values()
    )
    assert err == INSUFFICIENT_PRIVILEGE, f"{role} inserted a row for user B into {table}"


async def test_tracker_placement_belongs_to_the_actor_within_the_selected_workspace(db: Db) -> None:
    a, b = db.a, db.b
    transaction = db.conn.transaction()
    await transaction.start()
    try:
        await db.conn.execute(
            "insert into app.workspace_memberships(workspace_id,account_id,role)"
            " values ($1,$2,'editor')",
            a.user_id,
            b.user_id,
        )
        row = ROWS["tracker_placements"](a, 0) | {"account_id": b.user_id, "list_id": "other"}
        await insert(db.conn, "tracker_placements", row)
        for actor, panel in ((a.user_id, "panel-0"), (b.user_id, "other")):
            _, rows, err = await as_user(
                db, "app_api", a, "select list_id from app.tracker_placements", actor=actor
            )
            assert err is None
            assert [r["list_id"] for r in rows] == [panel]
        _, _, err = await as_user(
            db,
            "app_api",
            a,
            "update app.tracker_placements set account_id=$1",
            GUEST_ID,
            actor=b.user_id,
        )
        assert err == INSUFFICIENT_PRIVILEGE
        _, rows, err = await as_user(
            db, "app_api", b, "select list_id from app.tracker_placements", actor=a.user_id
        )
        assert err is None
        assert not rows
        await db.conn.execute(
            "update app.workspace_memberships set role='viewer'"
            " where workspace_id=$1 and account_id=$2",
            a.user_id,
            b.user_id,
        )
        status, _, err = await as_user(
            db, "app_api", a, "delete from app.tracker_placements", actor=b.user_id
        )
        assert err is None
        assert status == "DELETE 0"
        _, _, err = await as_user(
            db, "app_api", a, "update app.tracker_placements set list_id='new'", actor=b.user_id
        )
        assert err == INSUFFICIENT_PRIVILEGE
        await db.conn.execute(
            "update app.workspace_memberships set status='revoked'"
            " where workspace_id=$1 and account_id=$2",
            a.user_id,
            b.user_id,
        )
        _, rows, err = await as_user(
            db, "app_api", a, "select list_id from app.tracker_placements", actor=b.user_id
        )
        assert err is None
        assert not rows
    finally:
        await transaction.rollback()


async def test_gateway_document_access_is_limited_to_interview_metadata(db: Db) -> None:
    _, rows, err = await as_user(
        db,
        "app_gateway",
        db.a,
        "select user_id, kind, id, application_id, label, status from app.documents",
    )
    assert err is None
    assert [(row["user_id"], row["kind"]) for row in rows] == [(db.a.user_id, "interview_document")]
    _, _, err = await as_user(db, "app_gateway", db.a, "select s3_key from app.documents")
    assert err == INSUFFICIENT_PRIVILEGE
    for role in ("app_api", "app_worker"):
        _, rows, err = await as_user(db, role, db.a, "select kind from app.documents")
        assert err is None
        assert {row["kind"] for row in rows} == {"resume", "interview_document"}


@pytest.mark.parametrize("table", ["company_documents", "company_document_revisions"])
async def test_work_document_metadata_grants_keep_raw_files_private(db: Db, table: str) -> None:
    for column in ("name_enc", "s3_key", "key_version"):
        _, _, err = await as_user(db, "app_gateway", db.a, f"select {column} from app.{table}")
        assert err == INSUFFICIENT_PRIVILEGE


@pytest.mark.parametrize("role", APP_ROLES)
@pytest.mark.parametrize("table", USER_TABLES)
async def test_cannot_update_or_delete_another_users_rows(db: Db, role: str, table: str) -> None:
    col = tenant_column(table)
    for sql, verb in (
        (f"update app.{table} set {col} = {col} where {col} = $1", "UPDATE"),
        (f"delete from app.{table} where {col} = $1", "DELETE"),
    ):
        status, _, err = await as_user(db, role, db.a, sql, db.b.user_id)
        if can_write(role, table):
            assert err is None
            assert status == f"{verb} 0", f"{role} changed user B's rows in {table}: {status}"
        else:
            assert err == INSUFFICIENT_PRIVILEGE, f"{role} should not be able to write {table}"


@pytest.mark.parametrize("role", APP_ROLES)
@pytest.mark.parametrize("table", USER_TABLES)
async def test_cannot_move_own_rows_to_another_user(db: Db, role: str, table: str) -> None:
    col = tenant_column(table)
    sql = f"update app.{table} set {col} = $1 where {col} = $2"
    status, _, err = await as_user(db, role, db.a, sql, db.b.user_id, db.a.user_id)
    assert err == INSUFFICIENT_PRIVILEGE, f"{role} moved a row in {table} to user B: {status}"


@pytest.mark.parametrize("role", APP_ROLES)
async def test_queries_fail_closed_without_a_user(db: Db, role: str) -> None:
    """Without app.user_id set, reading a user table raises instead of returning rows."""
    table = "memory_nodes"
    fresh = await asyncpg.connect(db.url)  # app.user_id was never set on this connection
    try:
        async with fresh.transaction():
            await fresh.execute(f"set local role {role}")
            with pytest.raises(asyncpg.PostgresError):
                await fresh.fetch(f"select * from app.{table}")
        # After a transaction-scoped set_config ends, the setting is '' (not missing):
        # that must fail too, so a pooled connection never falls back to "all users".
        async with fresh.transaction():
            await fresh.execute(
                "select set_config('app.user_id', $1, true),set_config('app.account_id', $1, true)",
                str(db.a.user_id),
            )
        async with fresh.transaction():
            await fresh.execute(f"set local role {role}")
            with pytest.raises(asyncpg.PostgresError):
                await fresh.fetch(f"select * from app.{table}")
    finally:
        await fresh.close()


async def test_every_user_table_has_forced_rls_and_is_tested(db: Db) -> None:
    rows = await db.conn.fetch(
        """
        select c.relname, c.relrowsecurity, c.relforcerowsecurity,
               exists (select 1 from pg_policy p
                       where p.polrelid = c.oid
                         and (p.polname in ('tenant_isolation','private_account','account_scope',
                           'membership_self','operations_scope','outbox_scope')
                           or (c.relname='xruby_preparation_requests'
                               and p.polname='xruby_preparation_account')
                           or (p.polname='payer_reads' and c.relname in
                               ('account_minute_allocations','minute_allocation_changes'))
                           or (c.relname='account_minute_defaults' and p.polname='minute_admin')
                           or (c.relname='application_setup_selections'
                               and p.polname='own_setup_selection'
                               and p.polroles=array['app_api'::regrole::oid] and p.polcmd='*')
                           or (c.relname='tracker_placements' and p.polname='own_placement'
                               and p.polroles=array['app_api'::regrole::oid] and p.polcmd='*')
                           or (c.relname='interview_admission_changes'
                               and p.polname='admission_owner'
                               and p.polroles=array['app_owner'::regrole::oid])
                           or (c.relname='session_answer_feedback'
                               and p.polname='feedback_operations'
                               and p.polroles=array['app_owner'::regrole::oid])
                           or (c.relname='hubruby_account_delivery' and p.polname='migration_owner'
                               and p.polroles=array['app_owner'::regrole::oid])
                           or (c.relname='xruby_preparation_budgets'
                               and p.polname='xruby_budget_account'))) as has_policy
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r'
          and (c.relname in ('workspaces','accounts','account_minute_defaults') or exists (
                select 1 from pg_attribute a
                where a.attrelid = c.oid and a.attname in ('user_id','account_id')
                  and not a.attisdropped))
        """
    )
    # Canonical tables keep the old view contracts covered by this matrix. New
    # owner/worker semantics have dedicated concurrency and authorization suites.
    aliases = {"workspaces": "users", "account_identities": "identities"}
    dedicated = {
        "screen_returns",  # host desktop and selected seat, exercised by test_private_screen_return
        "accounts",
        "desktop_support_reports",  # exercised across accounts in test_support_reports
        "interview_admission_changes",  # scoped admission checks in test_ruby_usage
        "account_keys",
        "work_connectors",  # account and device access covered in test_work_connectors_stack
        "work_connector_questions",
        "project_chat_groups",  # private across shared profiles in test_project_chat_history
        "project_chat_turns",
        "account_tombstones",
        "account_minute_allocations",
        "account_minute_defaults",
        "overlay_notes",  # account isolation exercised by test_overlay_notes
        "minute_allocation_changes",  # payer reads and denied direct writes in test_usage
        "workspace_memberships",
        "work_context_sync_receipts",  # covered by test_work_context_sync_facts
        "operations",
        "outbox_events",
        "hubruby_account_delivery",
        *PREPARATION_ROWS,
    }
    found = {
        aliases.get(r["relname"], r["relname"]) for r in rows if r["relname"] not in dedicated
    } - NO_RLS_TABLES
    assert found == set(USER_TABLES), (
        "user tables and this test's ROWS differ; add new tables to ROWS (and give them RLS)"
    )
    for r in rows:
        if r["relname"] in NO_RLS_TABLES:
            continue
        assert r["relrowsecurity"], f"{r['relname']}: RLS not enabled"
        assert r["relforcerowsecurity"], f"{r['relname']}: RLS not forced"
        assert r["has_policy"], f"{r['relname']}: expected access policy missing"


@pytest.mark.parametrize("role", [*APP_ROLES, "app_system"])
async def test_interview_controls_have_no_direct_grants(db: Db, role: str) -> None:
    _, _, failure = await as_user(
        db, role, db.a, "select account_id, reason from app.interview_admission_changes"
    )
    assert failure == INSUFFICIENT_PRIVILEGE
    if role != "app_api":
        _, _, failure = await as_user(db, role, db.a, "select app.read_interview_admission(null)")
        assert failure == INSUFFICIENT_PRIVILEGE


@pytest.mark.parametrize("role", [*APP_ROLES, "app_system"])
async def test_minute_allowances_under_normal_account_roles(db: Db, role: str) -> None:
    _, balances, read_error = await as_user(
        db, role, db.a, "select account_id from app.account_minute_allocations"
    )
    _, defaults, default_error = await as_user(
        db, role, db.a, "select assigned_minutes from app.account_minute_defaults"
    )
    status, _, write_error = await as_user(
        db, role, db.a, "update app.account_minute_allocations set assigned_minutes=128"
    )
    if role == "app_api":
        assert read_error is None
        assert [row["account_id"] for row in balances] == [db.a.user_id]
        assert (defaults, default_error) == ([], None)
        assert (status, write_error) == ("UPDATE 0", None)
    else:
        assert read_error == default_error == write_error == INSUFFICIENT_PRIVILEGE


@pytest.mark.parametrize("role", [*APP_ROLES, "app_system"])
@pytest.mark.parametrize("table", list(PREPARATION_ROWS))
async def test_preparation_account_isolation(db: Db, role: str, table: str) -> None:
    _, rows, err = await as_user(db, role, db.a, f"select account_id from app.{table}")
    if role == "app_api":
        assert err is None
        assert [r["account_id"] for r in rows] == [db.a.user_id]
    else:
        assert err == INSUFFICIENT_PRIVILEGE
    for owner in (db.a, db.b):
        row = PREPARATION_ROWS[table](owner, 1)
        cols = ", ".join(row)
        params = ", ".join(f"${i}" for i in range(1, len(row) + 1))
        status, _, err = await as_user(
            db, role, db.a, f"insert into app.{table} ({cols}) values ({params})", *row.values()
        )
        if role == "app_api" and owner is db.a:
            assert err is None
            assert status == "INSERT 0 1"
        else:
            assert err == INSUFFICIENT_PRIVILEGE
    change = "state='rejected'" if table.endswith("requests") else "reservations=reservations+1"
    for owner in (db.a, db.b):
        status, _, err = await as_user(
            db, role, db.a, f"update app.{table} set {change} where account_id=$1", owner.user_id
        )
        if role == "app_api":
            assert err is None
            assert status == ("UPDATE 1" if owner is db.a else "UPDATE 0")
        else:
            assert err == INSUFFICIENT_PRIVILEGE
    _, _, err = await as_user(
        db,
        role,
        db.a,
        f"update app.{table} set account_id=$1 where account_id=$2",
        db.b.user_id,
        db.a.user_id,
    )
    expected = (
        "P0001" if role == "app_api" and table.endswith("requests") else INSUFFICIENT_PRIVILEGE
    )
    assert err == expected  # immutable request identity or RLS/ACL refusal
    _, _, err = await as_user(db, role, db.a, f"delete from app.{table}")
    assert err == INSUFFICIENT_PRIVILEGE


@pytest.mark.parametrize("role", [*APP_ROLES, "app_system"])
async def test_preparation_global_budget_is_not_directly_accessible(db: Db, role: str) -> None:
    flags = await db.conn.fetchrow(
        "select relrowsecurity,relforcerowsecurity from pg_class "
        "where oid='app.xruby_preparation_global_budgets'::regclass"
    )
    assert flags is not None
    assert flags["relrowsecurity"]
    assert flags["relforcerowsecurity"]
    for sql in (
        "select * from app.xruby_preparation_global_budgets",
        "insert into app.xruby_preparation_global_budgets values('2026-10-05',1)",
        "update app.xruby_preparation_global_budgets set reservations=reservations",
        "delete from app.xruby_preparation_global_budgets",
    ):
        _, _, err = await as_user(db, role, db.a, sql)
        assert err == INSUFFICIENT_PRIVILEGE


async def test_role_attributes_and_privileges(db: Db) -> None:
    roles = {
        r["rolname"]: r
        for r in await db.conn.fetch(
            "select rolname, rolsuper, rolbypassrls, rolcanlogin from pg_roles"
            " where rolname like 'app\\_%'"
        )
    }
    assert set(roles) >= {"app_owner", "app_api", "app_gateway", "app_worker", "app_system"}
    for name in APP_ROLES:
        assert not roles[name]["rolsuper"]
        assert not roles[name]["rolbypassrls"], f"{name} must not bypass RLS"
    assert roles["app_system"]["rolbypassrls"]

    owners = await db.conn.fetch(
        "select c.relname, pg_get_userbyid(c.relowner) as owner from pg_class c"
        " join pg_namespace n on n.oid = c.relnamespace"
        " where n.nspname = 'app' and c.relkind in ('r', 'v')"
    )
    assert {o["owner"] for o in owners} == {"app_owner"}

    # The gateway has table-level SELECT only on these relations.
    grants = await db.conn.fetch(
        "select table_name, privilege_type from information_schema.role_table_grants"
        " where grantee = 'app_gateway' and table_schema = 'app'"
    )
    assert {(g["table_name"], g["privilege_type"]) for g in grants} == {
        (t, "SELECT")
        for t in GATEWAY_TABLE_GRANTS
        | {
            "career_os_people",
            "model_route_policy",
            "workspaces",
            "account_identities",
            "workspace_memberships",
            "external_workspace_links",
        }
    }
    columns = await db.conn.fetch(
        "select column_name, privilege_type from information_schema.column_privileges"
        " where grantee = 'app_gateway' and table_schema = 'app' and table_name = 'resume_versions'"
    )
    assert {c["privilege_type"] for c in columns} == {"SELECT"}
    readable = {c["column_name"] for c in columns}
    assert not readable & {"text_enc", "file_s3_key", "file_name_enc", "document_id"}
    columns = await db.conn.fetch(
        "select column_name, privilege_type from information_schema.column_privileges"
        " where grantee = 'app_gateway' and table_schema = 'app' and table_name = 'integrations'"
    )
    assert {(c["column_name"], c["privilege_type"]) for c in columns} == {
        (c, "SELECT") for c in ("user_id", "provider", "status", "external_id", "external_kind")
    }
    columns = await db.conn.fetch(
        "select column_name, privilege_type from information_schema.column_privileges"
        " where grantee = 'app_gateway' and table_schema = 'app' and table_name = 'documents'"
    )
    assert {(c["column_name"], c["privilege_type"]) for c in columns} == {
        (c, "SELECT")
        for c in (
            "id",
            "user_id",
            "application_id",
            "label",
            "kind",
            "status",
            "interview_parent_id",
            "interview_revision_state",
        )
    }
    # job_runs: workers and system jobs only.
    for role, allowed in (("app_api", False), ("app_gateway", False), ("app_worker", True)):
        _, _, err = await as_user(db, role, db.a, "select 1 from app.job_runs")
        assert (err is None) == allowed, f"{role} job_runs access should be {allowed}"


# Cross-user references ---------------------------------------------------------------
# Foreign keys between user-owned tables are composite on (id, user_id), so a row can
# only point at rows of the same user. Row-level security alone does not stop this:
# foreign key checks do not apply RLS.

FOREIGN_KEY_VIOLATION = "23503"
CHECK_VIOLATION = "23514"

# (child table, reference column, parent table) for every foreign key between user tables.
REFERENCES = [
    ("ask_messages", "conversation_id", "ask_conversations"),
    ("practice_operations", "session_id", "practice_sessions"),
    ("calendar_meeting_context", "connection_id", "calendar_connections"),
    ("calendar_series_setup", "connection_id", "calendar_connections"),
    ("calendar_event_materials", "connection_id", "calendar_connections"),
    ("calendar_appointment_setups", "appointment_id", "calendar_appointments"),
    ("interviews", "job_id", "applications"),
    ("tracker_placements", "application_id", "applications"),
    ("application_setup_selections", "application_id", "applications"),
    ("memory_edges", "src", "memory_nodes"),
    ("memory_edges", "dst", "memory_nodes"),
    ("memory_proposals", "target_node_id", "memory_nodes"),
    ("memory_proposals", "session_id", "sessions"),
    ("sessions", "job_id", "applications"),
    ("sessions", "interview_id", "interviews"),
    ("transcript_segments", "session_id", "sessions"),
    ("questions", "session_id", "sessions"),
    ("answers", "question_id", "questions"),
    ("session_outputs", "session_id", "sessions"),
    ("work_logs", "employer_id", "employers"),
    ("company_documents", "employer_id", "employers"),
    ("company_documents", "work_log_id", "work_logs"),
    ("memory_nodes", "employer_id", "employers"),
    ("memory_proposals", "employer_id", "employers"),
    ("memory_proposals", "company_document_id", "company_documents"),
    ("sessions", "employer_id", "employers"),
    ("knowledge_chunks", "employer_id", "employers"),
    ("knowledge_chunks", "document_id", "company_documents"),
    ("resume_versions", "application_id", "applications"),
    ("resume_versions", "document_id", "documents"),
    ("applications", "resume_version_id", "resume_versions"),
    ("memory_nodes", "resume_version_id", "resume_versions"),
    ("documents", "application_id", "applications"),
    ("documents", "resume_version_id", "resume_versions"),
    ("documents", "interview_parent_id", "documents"),
    ("session_seats", "session_id", "sessions"),
    ("session_answer_feedback", "session_id", "sessions"),
]
WRITE_ROLES = [r for r in APP_ROLES if can_write(r)]


def parent_id(w: World, parent: str, column: str = "") -> uuid.UUID:
    if column == "interview_parent_id":
        return w.interview_document_id
    return {
        "ask_conversations": w.conversation_id,
        "practice_sessions": w.practice_id,
        "calendar_connections": w.calendar_id,
        "calendar_appointments": w.appointment_id,
        "applications": w.job_id,
        "resume_versions": w.resume_version_id,
        "documents": w.document_id,
        "interviews": w.interview_id,
        "memory_nodes": w.node_ids[0],
        "sessions": w.session_id,
        "questions": w.question_id,
        "employers": w.employer_id,
        "work_logs": w.work_log_id,
        "company_documents": w.company_document_id,
    }[parent]


def insert_sql(table: str, row: dict[str, Any]) -> str:
    params = ", ".join(f"${i}" for i in range(1, len(row) + 1))
    return f"insert into app.{table} ({', '.join(row)}) values ({params})"


def ref_id(child: str, column: str, parent: str) -> str:
    return f"{child}.{column}->{parent}"


@pytest.mark.parametrize("role", WRITE_ROLES)
@pytest.mark.parametrize(
    ("child", "column", "parent"), REFERENCES, ids=[ref_id(*r) for r in REFERENCES]
)
async def test_cannot_insert_reference_to_another_users_row(
    db: Db, role: str, child: str, column: str, parent: str
) -> None:
    own = ROWS[child](db.a, 3) | {column: parent_id(db.a, parent, column)}
    if column == "interview_parent_id":
        own.update(kind="interview_document", interview_revision_state="pending")
    sql = insert_sql(child, own)
    if child == "application_setup_selections":
        sql += " on conflict do nothing"
    if child == "tracker_placements":
        # The fixture already places this application on this actor's board.
        sql += " on conflict(application_id,account_id) do update set list_id=excluded.list_id"
    if child == "calendar_appointment_setups":
        # The seeded appointment already has its one allowed setup in this profile.
        sql += (
            " on conflict(account_id,appointment_id,profile_id)"
            " do update set context_enc=excluded.context_enc"
        )
    _, _, err = await as_user(db, role, db.a, sql, *own.values())
    if not can_write(role, child, insert=True):
        assert err == INSUFFICIENT_PRIVILEGE
        return
    assert err is None, f"control insert into {child} failed ({err}); the test row is broken"

    other = own | {column: parent_id(db.b, parent, column)}
    _, _, err = await as_user(db, role, db.a, insert_sql(child, other), *other.values())
    expected = {FOREIGN_KEY_VIOLATION}
    if (
        role == "app_api"
        and parent == "sessions"
        and child
        in {
            "transcript_segments",
            "questions",
            "session_outputs",
        }
    ):
        expected.add(INSUFFICIENT_PRIVILEGE)  # Parent privacy can refuse before FK validation.
    assert err in expected, (
        f"{role} inserted a {child} row of user A that points at user B's {parent}"
    )


@pytest.mark.parametrize("role", WRITE_ROLES)
@pytest.mark.parametrize(
    ("child", "column", "parent"), REFERENCES, ids=[ref_id(*r) for r in REFERENCES]
)
async def test_cannot_repoint_reference_to_another_users_row(
    db: Db, role: str, child: str, column: str, parent: str
) -> None:
    # transcript_segments' key includes session_id; move seg_id so the update cannot collide
    # with user B's seeded segment, which would fail on the key before the foreign key check.
    # work_logs is unique per (employer, day) the same way, knowledge_chunks per
    # (document, ord).
    extra = {"transcript_segments": ", seg_id = seg_id + 1000",
             "work_logs": ", day = day + 1000",
             "session_seats": ", status = 'declined'",
             "knowledge_chunks": ", ord = ord + 1000"}.get(child, "")  # fmt: skip
    sql = f"update app.{child} set {column} = $1{extra} where {tenant_column(child)} = $2"
    if column == "interview_parent_id":
        sql = (
            "update app.documents set interview_parent_id=$1, interview_revision_state='pending'"
            " where user_id=$2 and kind='interview_document'"
        )
    status, _, err = await as_user(
        db, role, db.a, sql, parent_id(db.b, parent, column), db.a.user_id
    )
    if not can_write(role, child):
        assert err == INSUFFICIENT_PRIVILEGE
        return
    # A resume version never moves to another application: its trigger refuses first.
    expected = CHECK_VIOLATION if (child, column) == ("resume_versions", "application_id") else (
        FOREIGN_KEY_VIOLATION)  # fmt: skip
    allowed = {expected}
    if (
        role == "app_api"
        and parent == "sessions"
        and child
        in {
            "transcript_segments",
            "questions",
            "session_outputs",
        }
    ):
        allowed.add(INSUFFICIENT_PRIVILEGE)
    assert err in allowed, (
        f"{role} pointed user A's {child}.{column} at user B's {parent}: {status}"
    )


async def test_cross_user_reference_fails_even_without_rls(db: Db) -> None:
    """The constraint holds for roles that bypass RLS too (here the superuser)."""
    row = ROWS["interviews"](db.a, 3) | {"job_id": db.b.job_id}
    try:
        async with db.conn.transaction():
            await insert(db.conn, "interviews", row)
            raise Rollback
    except Rollback:
        pytest.fail("superuser inserted an interview pointing at another user's job")
    except asyncpg.ForeignKeyViolationError:
        pass


async def test_feedback_cannot_be_reassigned_to_another_workspace(db: Db) -> None:
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        async with db.conn.transaction():
            await db.conn.execute(
                "update app.session_answer_feedback set user_id=$2 where session_id=$1",
                db.a.session_id,
                db.b.user_id,
            )


async def test_deleting_a_job_nulls_session_references_but_keeps_the_session(db: Db) -> None:
    """sessions uses `on delete set null (job_id)`: only the reference column is cleared."""
    a = db.a
    try:
        async with db.conn.transaction():
            await db.conn.execute(
                "update app.sessions set job_id = $1, interview_id = $2 where id = $3",
                a.job_id,
                a.interview_id,
                a.session_id,
            )
            await db.conn.execute(
                "delete from app.applications where id = $1", a.job_id
            )  # cascades
            row = await db.conn.fetchrow(
                "select job_id, interview_id, user_id from app.sessions where id = $1",
                a.session_id,
            )
            assert row is not None, "deleting a job deleted the session"
            assert (row["job_id"], row["interview_id"], row["user_id"]) == (None, None, a.user_id)
            raise Rollback
    except Rollback:
        pass


async def test_every_reference_between_user_tables_is_same_user(db: Db) -> None:
    rows = await db.conn.fetch(
        """
        select cl.relname as child, pcl.relname as parent,
               array(select a.attname from unnest(c.conkey) with ordinality k(n, i)
                     join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n
                     order by k.i)::text[] as cols,
               array(select a.attname from unnest(c.confkey) with ordinality k(n, i)
                     join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n
                     order by k.i)::text[] as ref_cols
        from pg_constraint c
        join pg_class cl on cl.oid = c.conrelid
        join pg_class pcl on pcl.oid = c.confrelid
        where c.contype = 'f' and c.connamespace = 'app'::regnamespace
          and pcl.relname not in ('users','workspaces','accounts')
        """
    )
    found: set[tuple[str, str, str]] = set()
    for r in rows:
        cols, ref_cols = list(r["cols"]), list(r["ref_cols"])
        source_revisions = {
            "resume_revisions",
            "work_log_revisions",
            "company_document_revisions",
            "resume_revision_extractions",
        }
        if r["child"] in source_revisions or r["parent"] in source_revisions:
            pairs = dict(zip(cols, ref_cols, strict=True))
            assert pairs.get("workspace_id", pairs.get("user_id")) in {"workspace_id", "user_id"}
            assert (
                "id" in ref_cols
            )  # Full source/version tests cover the typed revision relationships.
            continue
        if (r["child"], r["parent"]) == ("answers", "questions") and "session_id" in cols:
            assert cols == ["question_id", "session_id", "user_id"]
            assert ref_cols == ["id", "session_id", "user_id"]
            continue
        if (
            len(cols) == 3
            and "employer_id" in cols
            and r["parent"] in {"work_logs", "company_documents"}
        ):
            assert cols[1:] == ["user_id", "employer_id"]
            assert ref_cols == ["id", "user_id", "employer_id"]
            continue
        special = {
            # Settled interview time belongs to the same account as its payer ledger.
            ("coruby_settled_interviews", "coruby_ruby_payers"): (["payer"], ["payer"]),
            ("screen_returns", "sessions"): (["session_id", "user_id"], ["id", "user_id"]),
            ("session_writer_claims", "sessions"): (["session_id"], ["id"]),
            ("session_write_batches", "session_writer_claims"): (
                ["session_id", "generation"],
                ["session_id", "generation"],
            ),
            ("outbox_events", "operations"): (["operation_key"], ["idempotency_key"]),
            ("work_context_sync_receipts", "employers"): (
                ["employer_id", "user_id"],
                ["id", "user_id"],
            ),
            ("companion_attachments", "sessions"): (
                ["session_id", "profile_id"],
                ["id", "user_id"],
            ),
            # Billing has separate immutable workspace and payer attribution. Its
            # dedicated role tests live in test_0029.py; every child carries both.
            ("live_usage_sessions", "usage_prices"): (
                ["price_version", "currency", "rate_minor_per_hour"],
                ["version", "currency", "rate_minor_per_hour"],
            ),
            ("live_usage_events", "live_usage_sessions"): (
                ["session_id", "workspace_id", "payer_account_id"],
                ["session_id", "workspace_id", "payer_account_id"],
            ),
            ("live_usage_intervals", "live_usage_events"): (
                ["event_id", "session_id", "workspace_id", "payer_account_id"],
                ["event_id", "session_id", "workspace_id", "payer_account_id"],
            ),
            ("usage_adjustments", "live_usage_sessions"): (
                ["session_id", "workspace_id", "payer_account_id"],
                ["session_id", "workspace_id", "payer_account_id"],
            ),
            ("context_requests", "employers"): (["employer_id", "profile_id"], ["id", "user_id"]),
            ("context_requests", "applications"): (["job_id", "profile_id"], ["id", "user_id"]),
            ("context_brief_versions", "context_requests"): (
                ["request_id", "account_id"],
                ["id", "account_id"],
            ),
            ("project_chat_groups", "sessions"): (
                ["meeting_id", "workspace_id"],
                ["id", "user_id"],
            ),
            ("project_chat_turns", "project_chat_groups"): (
                ["workspace_id", "account_id", "session_id"],
                ["workspace_id", "account_id", "session_id"],
            ),
            ("work_connector_questions", "work_connector_questions"): (
                ["connector_id", "parent_id"],
                ["connector_id", "id"],
            ),
            ("work_connector_questions", "work_connectors"): (
                ["connector_id", "account_id"],
                ["id", "account_id"],
            ),
            ("context_requests", "context_brief_versions"): (
                ["active_version_id", "id", "account_id"],
                ["id", "request_id", "account_id"],
            ),
        }.get((r["child"], r["parent"]))
        if special:
            assert (cols, ref_cols) == special
            continue
        owner = tenant_column(r["child"])
        assert owner in cols, f"{r['child']} -> {r['parent']}: foreign key lacks {owner}"
        pairs = dict(zip(cols, ref_cols, strict=True))
        assert pairs.pop(owner) == tenant_column(r["parent"]), f"{r['child']}: mismatched owner"
        assert list(pairs.values()) == ["id"], f"{r['child']}: unexpected key {r['ref_cols']}"
        found.add((r["child"], next(iter(pairs)), r["parent"]))
    assert found == set(REFERENCES), "foreign keys and this test's REFERENCES differ"


async def test_deleting_an_employer_removes_its_data_and_only_its_data(db: Db) -> None:
    """ "Delete all data for this company": the cascade takes the company's logs, documents,
    workplace memory, proposals and sessions (with their logs), and nothing of another company
    of the same user or of their career memory."""
    a = db.a
    other = uuid.uuid4()
    career = uuid.uuid4()
    try:
        async with db.conn.transaction():
            await insert(db.conn, "employers", {"id": other, "user_id": a.user_id, "name": "B"})
            await insert(
                db.conn, "memory_nodes", ROWS["memory_nodes"](a, 5) | {"employer_id": other}
            )
            await insert(db.conn, "memory_nodes", ROWS["memory_nodes"](a, 6) | {
                "id": career, "domain": "career", "employer_id": None})  # fmt: skip
            await insert(db.conn, "sessions", ROWS["sessions"](a, 7) | {"employer_id": other})
            await db.conn.execute("delete from app.employers where id = $1", a.employer_id)
            for table, col in (("work_logs", "employer_id"), ("company_documents", "employer_id"),
                               ("memory_nodes", "employer_id"), ("memory_proposals", "employer_id"),
                               ("sessions", "employer_id")):  # fmt: skip
                gone = await db.conn.fetchval(
                    f"select count(*) from app.{table} where {col} = $1", a.employer_id
                )
                assert gone == 0, f"{table} rows of the deleted company remain"
                kept = await db.conn.fetchval(
                    f"select count(*) from app.{table} where {col} = $1", other
                )
                if table in ("memory_nodes", "sessions"):
                    assert kept == 1, f"{table} rows of the other company were deleted"
            # The seeded session belonged to the deleted company: its log went with it.
            assert (
                await db.conn.fetchval(
                    "select count(*) from app.questions where session_id = $1", a.session_id
                )
                == 0
            )
            assert (
                await db.conn.fetchval(
                    "select count(*) from app.memory_nodes where id = $1", career
                )
                == 1
            )
            # User B's company is untouched.
            assert (
                await db.conn.fetchval(
                    "select count(*) from app.memory_nodes where employer_id = $1", db.b.employer_id
                )
                == 2
            )
            raise Rollback
    except Rollback:
        pass


async def test_workplace_nodes_name_their_employer(db: Db) -> None:
    for row in (ROWS["memory_nodes"](db.a, 8) | {"employer_id": None},
                ROWS["memory_nodes"](db.a, 9) | {"domain": "career"}):  # fmt: skip
        with pytest.raises(asyncpg.CheckViolationError):
            async with db.conn.transaction():
                await insert(db.conn, "memory_nodes", row)


# Sign-in (migration 0014) --------------------------------------------------------------
# Before the user is known, a transaction presents a key in app.sign_in and sees the one row
# it names: read only, and nothing without the key.


async def with_key(
    db: Db, role: str, key: str | None, sql: str, *args: Any
) -> tuple[str | None, list[asyncpg.Record], str | None]:
    """One statement as `role` in a sign-in transaction (no user, `key` presented)."""
    status: str | None = None
    rows: list[asyncpg.Record] = []
    try:
        async with db.conn.transaction():
            await db.conn.execute(f"set local role {role}")
            await db.conn.execute(
                "select set_config('app.user_id', $1, true),set_config('app.account_id', $1, true)",
                str(uuid.UUID(int=0)),
            )
            if key is not None:
                await db.conn.execute("select set_config('app.sign_in', $1, true)", key)
            if sql.lstrip().lower().startswith("select"):
                rows = await db.conn.fetch(sql, *args)
            else:
                status = await db.conn.execute(sql, *args)
            raise Rollback
    except Rollback:
        return status, rows, None
    except asyncpg.PostgresError as e:
        return None, [], e.sqlstate


@pytest.mark.parametrize("role", ["app_api", "app_gateway"])
async def test_a_sign_in_key_shows_its_identity_and_no_other(db: Db, role: str) -> None:
    subject, email = f"sub-{db.a.user_id}-0", f"{db.a.user_id}@example.com"
    for key in (None, "", "google:", "google:nobody", f"google:sub-{db.a.user_id}", "email:"):
        _, rows, err = await with_key(db, role, key, "select user_id from app.identities")
        assert err is None
        assert rows == [], f"{role} saw identities with the key {key!r}"
    for key in (f"google:{subject}", f"email:{email}"):
        _, rows, err = await with_key(db, role, key, "select user_id from app.identities")
        assert err is None
        assert {r["user_id"] for r in rows} == {db.a.user_id}


async def test_a_sign_in_key_shows_its_refresh_token_and_no_other(db: Db) -> None:
    mine = await db.conn.fetchval(
        "select token_hash from app.refresh_tokens where user_id = $1", db.a.user_id
    )
    for key in (None, "", "refresh:", f"refresh:{'0' * 64}", f"email:{db.a.user_id}@example.com"):
        _, rows, err = await with_key(db, "app_api", key, "select 1 from app.refresh_tokens")
        assert err is None
        assert rows == []
    _, rows, err = await with_key(
        db, "app_api", f"refresh:{mine}", "select user_id from app.refresh_tokens"
    )
    assert err is None
    assert [r["user_id"] for r in rows] == [db.a.user_id]
    # The gateway and the workers have no business with refresh tokens.
    for role in ("app_gateway", "app_worker"):
        _, _, err = await with_key(db, role, f"refresh:{mine}", "select 1 from app.refresh_tokens")
        assert err == INSUFFICIENT_PRIVILEGE


@pytest.mark.parametrize("table", sorted(API_ONLY_TABLES))
async def test_a_sign_in_key_cannot_write(db: Db, table: str) -> None:
    subject = f"sub-{db.a.user_id}-0"
    mine = await db.conn.fetchval(
        "select token_hash from app.refresh_tokens where user_id = $1", db.a.user_id
    )
    key = f"google:{subject}" if table == "identities" else f"refresh:{mine}"
    for sql, verb in (
        (f"update app.{table} set email = 'x@example.com'", "UPDATE"),
        (f"delete from app.{table}", "DELETE"),
    ):
        status, _, err = await with_key(db, "app_api", key, sql)
        assert err is None
        assert status == f"{verb} 0", f"a sign-in key changed {table}: {status}"
    row = ROWS[table](db.a, 3)
    cols = ", ".join(row)
    params = ", ".join(f"${i}" for i in range(1, len(row) + 1))
    _, _, err = await with_key(
        db, "app_api", key, f"insert into app.{table} ({cols}) values ({params})", *row.values()
    )
    assert err == INSUFFICIENT_PRIVILEGE


# --- Career-OS sign-in (migration 0015): the links of the Career-OS account signing in ----------


@pytest_asyncio.fixture(loop_scope="session")
async def career_os_links(db: Db) -> AsyncIterator[None]:
    """A's account linked to Career-OS user u1, B's to super admin a1."""
    for w, kind, external in ((db.a, "user", "u1"), (db.b, "super_admin", "a1")):
        await db.conn.execute(
            "insert into app.integrations (user_id, provider, token_enc, key_version, scopes,"
            " status, external_id, external_kind) values ($1, 'career_os', $2, 1, $3, 'active',"
            " $4, $5)",
            w.user_id, b"ciphertext", ["applications:read"], external, kind,
        )  # fmt: skip
    try:
        yield
    finally:
        await db.conn.execute("delete from app.integrations where provider = 'career_os'")


@pytest.mark.parametrize("role", ["app_api", "app_gateway", "app_worker"])
async def test_a_sign_in_key_shows_its_career_os_links_and_no_other(
    db: Db, role: str, career_os_links: None
) -> None:
    sql = "select user_id, provider from app.integrations"
    nothing = (None, "", "career_os_link:", "career_os_link:user:", "career_os_link:user:a1",
               "career_os_link:admin:u1", "career_os_link:super_admin:a1", "career_os:user:u1",
               f"google:sub-{db.a.user_id}-0", f"email:{db.a.user_id}@example.com")  # fmt: skip
    for key in nothing:
        _, rows, err = await with_key(db, role, key, sql)
        assert err is None
        assert rows == [], f"{role} saw integrations with the key {key!r}"
    # A super admin is an admin: the kind in the key is `user` or `admin`.
    for key, world in (("career_os_link:user:u1", db.a), ("career_os_link:admin:a1", db.b)):
        _, rows, err = await with_key(db, role, key, sql)
        assert err is None
        # Its Career-OS link only: never the account's other integrations.
        assert [(r["user_id"], r["provider"]) for r in rows] == [(world.user_id, "career_os")]


async def test_a_career_os_link_key_cannot_write(db: Db, career_os_links: None) -> None:
    key = "career_os_link:user:u1"
    for sql, verb in (
        ("update app.integrations set status = 'revoked'", "UPDATE"),
        ("delete from app.integrations", "DELETE"),
    ):
        status, _, err = await with_key(db, "app_api", key, sql)
        assert err is None
        assert status == f"{verb} 0", f"a sign-in key changed integrations: {status}"
    _, _, err = await with_key(
        db, "app_api", key,
        "insert into app.integrations (user_id, provider, token_enc, key_version, scopes,"
        " status, external_id, external_kind) values ($1, 'slack', $2, 1, $3, 'active', 'u1',"
        " 'user')",
        db.a.user_id, b"x", ["a"],
    )  # fmt: skip
    assert err == INSUFFICIENT_PRIVILEGE
    # Nor does it open anything else of that account's.
    for table in ("users", "identities", "refresh_tokens", "documents"):
        _, rows, err = await with_key(db, "app_api", key, f"select 1 from app.{table}")
        assert err is None
        assert rows == [], table


async def test_career_os_identities_carry_no_email_and_one_per_account(db: Db) -> None:
    async def add(provider: str, subject: str, email: str | None) -> str | None:
        try:
            async with db.conn.transaction():
                await db.conn.execute(
                    "insert into app.identities (provider, subject, user_id, email)"
                    " values ($1, $2, $3, $4)",
                    provider, subject, db.a.user_id, email,
                )  # fmt: skip
                raise Rollback
        except Rollback:
            return None
        except asyncpg.PostgresError as e:
            return e.sqlstate

    check, unique = "23514", "23505"
    assert await add("career_os", "user:u1", None) is None
    assert await add("career_os", "user:u1", "a@example.com") == check
    assert await add("google", "sub-x", None) == check
    assert await add("email", "a@example.com", None) == check
    assert await add("okta", "x", "a@example.com") == check
    await db.conn.execute(
        "insert into app.identities (provider, subject, user_id, email)"
        " values ('career_os', 'user:u1', $1, null)",
        db.a.user_id,
    )
    try:
        assert await add("career_os", "admin:a9", None) == unique
        # With its key, the gateway and the API see it; another key shows nothing.
        for role in ("app_api", "app_gateway"):
            _, rows, err = await with_key(
                db, role, "career_os:user:u1", "select user_id from app.identities"
            )
            assert err is None
            assert [r["user_id"] for r in rows] == [db.a.user_id]
            _, rows, _ = await with_key(
                db, role, "career_os:user:u2", "select user_id from app.identities"
            )
            assert rows == []
    finally:
        await db.conn.execute("delete from app.identities where provider = 'career_os'")


async def test_private_brief_pointer_cannot_cross_account_or_request(db: Db) -> None:
    async def repoint(other_request: bool) -> None:
        async with db.conn.transaction():
            await db.conn.execute("set constraints all immediate")
            request_id = db.a.context_id
            version_id = db.b.context_version_id
            if other_request:
                other = ROWS["context_requests"](db.a, 2)
                await insert(db.conn, "context_requests", other)
                request_id, version_id = other["id"], db.a.context_version_id
            await db.conn.execute(
                "update app.context_requests set active_version_id=$1 where id=$2",
                version_id,
                request_id,
            )

    for other_request in (False, True):
        with pytest.raises(asyncpg.ForeignKeyViolationError):
            await repoint(other_request)


@pytest.mark.parametrize(
    ("column", "parent"), [("employer_id", "employers"), ("job_id", "applications")]
)
async def test_private_context_scope_is_bound_to_profile(db: Db, column: str, parent: str) -> None:
    async with db.conn.transaction():
        with pytest.raises(asyncpg.ForeignKeyViolationError):
            await db.conn.execute(
                f"update app.context_requests set {column}=$1 where id=$2",
                parent_id(db.b, parent),
                db.a.context_id,
            )


async def test_private_setup_selection_survives_only_its_actor_and_application(db: Db) -> None:
    a, b = db.a, db.b
    tx = db.conn.transaction()
    await tx.start()
    try:
        # A second login can select a shared role, without gaining the creator's selections.
        await db.conn.execute(
            "insert into app.workspace_memberships(workspace_id,account_id,role)"
            " values($1,$2,'viewer')",
            a.user_id,
            GUEST_ID,
        )
        candidate = ROWS["application_setup_selections"](a, 0) | {"account_id": GUEST_ID}
        _, _, err = await as_user(
            db,
            "app_api",
            a,
            insert_sql("application_setup_selections", candidate),
            *candidate.values(),
            actor=GUEST_ID,
        )
        assert err is None
        await insert(db.conn, "application_setup_selections", candidate)
        query = "select application_id,account_id from app.application_setup_selections"
        for actor in (a.user_id, GUEST_ID):
            _, rows, err = await as_user(db, "app_api", a, query, actor=actor)
            assert err is None
            assert [(r["application_id"], r["account_id"]) for r in rows] == [(a.job_id, actor)]
        # Another actor cannot insert a selection on behalf of this guest.
        _, _, err = await as_user(
            db,
            "app_api",
            a,
            insert_sql("application_setup_selections", candidate),
            *candidate.values(),
        )
        assert err == INSUFFICIENT_PRIVILEGE
        await db.conn.execute(
            "delete from app.workspace_memberships where workspace_id=$1 and account_id=$2",
            a.user_id,
            GUEST_ID,
        )
        _, rows, err = await as_user(db, "app_api", a, query, actor=GUEST_ID)
        assert err is None
        assert not rows
        await db.conn.execute("delete from app.accounts where id=$1", GUEST_ID)
        assert not await db.conn.fetchval(
            "select exists(select from app.application_setup_selections where account_id=$1)",
            GUEST_ID,
        )
        assert await db.conn.fetchval(
            "select exists(select from app.application_setup_selections"
            " where application_id=$1 and account_id=$2)",
            a.job_id,
            a.user_id,
        )
        await db.conn.execute("delete from app.applications where id=$1", a.job_id)
        assert not await db.conn.fetchval(
            "select exists(select from app.application_setup_selections where application_id=$1)",
            a.job_id,
        )
        assert await db.conn.fetchval(
            "select exists(select from app.application_setup_selections"
            " where application_id=$1 and account_id=$2)",
            b.job_id,
            b.user_id,
        )
    finally:
        await tx.rollback()
