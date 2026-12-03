"""Standups and meetings at a company: the gateway loads or renders that company's pack, adds
the meeting's agenda, searches the company's memory live as app_gateway, and never shows
another company's or another user's memory. Needs Postgres from the docker compose stack."""

import asyncio
import hashlib
import json
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any
from uuid import UUID

import asyncpg
import pytest
import pytest_asyncio

from copilot_core import keys, workplace
from copilot_core.db import create_pool
from copilot_core.ids import uuid7
from copilot_core.llm import LLMRequest
from copilot_core.teststack import StackUnavailableError, as_role, temp_database
from copilot_core.workplace import local_today, render_employer_pack
from copilot_gateway.testing import GatewayServer, ProtocolClient, Reply, ScriptedProvider

from .conftest import USER_A, USER_B, Env

pytestmark = pytest.mark.stack

MEMORY = re.compile(r"<memory>\n(.*?)\n</memory>", re.S)
CITE = re.compile(r"\[(n:w[0-9a-f]+)\]")


@dataclass
class Db:
    url: str
    admin: asyncpg.Connection
    pool: asyncpg.Pool
    fernhill: UUID  # user A's company
    oldcorp: UUID  # user A's earlier company
    bcorp: UUID  # user B's company


async def node(db: asyncpg.Connection, uid: UUID, eid: UUID, kind: str, title: str,
               summary: str, day: date | None = None, **body: Any) -> UUID:  # fmt: skip
    node_id = uuid7()
    await db.execute(
        "insert into app.memory_nodes (id, user_id, employer_id, kind, domain, title, summary,"
        " body, source, valid_from) values ($1, $2, $3, $4, 'workplace', $5, $6, $7,"
        ' \'{"type": "worklog"}\', $8)',
        node_id,
        uid,
        eid,
        kind,
        title,
        summary,
        json.dumps(body),
        day or datetime.now(UTC).date(),
    )
    return node_id


@pytest_asyncio.fixture(scope="module", loop_scope="session")
async def db() -> AsyncIterator[Db]:
    try:
        tmp = temp_database("copilot_gateway")
        url = await tmp.__aenter__()
    except StackUnavailableError as e:
        pytest.fail(str(e), pytrace=False)
    admin = await asyncpg.connect(url)
    eids: dict[str, UUID] = {}
    for uid, name in ((USER_A, "Alex"), (USER_B, "Blair")):
        await admin.execute(
            "insert into app.users (id, email, display_name) values ($1, $2, $3)",
            uid,
            f"{uid.hex}@example.com",
            name,
        )
    for uid, name in ((USER_A, "Fernhill Logistics"), (USER_A, "Old Corp"), (USER_B, "B Corp")):
        eids[name] = uuid7()
        await admin.execute(
            "insert into app.employers (id, user_id, name, title) values ($1, $2, $3, $4)",
            eids[name],
            uid,
            name,
            "Backend Engineer",
        )
    f, o, b = eids["Fernhill Logistics"], eids["Old Corp"], eids["B Corp"]
    await node(
        admin,
        USER_A,
        f,
        "system",
        "Label service",
        "Prints carrier labels; retries carrier calls with backoff",
        stack=["Go"],
    )
    await node(admin, USER_A, f, "decision", "Keep SQS for dispatch",
               "Keep SQS for the dispatch queue this quarter; revisit Kafka in Q1")  # fmt: skip
    await node(admin, USER_A, f, "work_item", "Label retry fix",
               "Fixed label retries: backoff 1s, 4s, 16s", state="done")  # fmt: skip
    await node(admin, USER_A, o, "system", "Legacy label printer",
               "Old label retries without backoff")  # fmt: skip
    await node(admin, USER_B, b, "system", "B label API", "Label retries with jitter")
    pool = await create_pool(as_role(url, "app_gateway"), 1, 3)
    try:
        yield Db(url, admin, pool, f, o, b)
    finally:
        await pool.close()
        await admin.close()
        await tmp.__aexit__(None, None, None)


class Capture:
    """A scripted provider that keeps every request and cites the first memory line."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, LLMRequest]] = []
        self.provider = ScriptedProvider("anthropic", self.reply)

    def reply(self, job: str, req: LLMRequest) -> Reply:
        from copilot_gateway.testing import default_reply

        self.requests.append((job, req))
        if job == "detector":
            return default_reply(job, req)
        content = str(req.content)
        found = MEMORY.search(content)
        cite = CITE.search(found.group(1)) if found else None
        if cite is None and len(req.system) > 2:
            cite = CITE.search(req.system[2].text)  # the pack's first company fact
        line = f"- Label retries back off [{cite.group(1)}]\n" if cite else "- No memory\n"
        return Reply([line])

    def of(self, job: str) -> list[LLMRequest]:
        return [r for j, r in self.requests if j == job]


def services(env: Env, db: Db, cap: Capture, **settings: Any) -> Any:
    env.providers = [cap.provider]
    return env.services(env.settings(**settings), pool=db.pool)


async def test_meeting_renders_the_companys_pack_and_searches_it(env: Env, db: Db) -> None:
    cap = Capture()
    async with GatewayServer(services(env, db, cap)) as server:
        c = ProtocolClient(server.url)
        await c.start(
            "meeting",
            employer_id=str(db.fernhill),
            meeting_title="Dispatch sync",
            agenda="Should the dispatch queue move to Kafka?",
        )
        await c.send({"type": "question.force", "text": "How do our label retries back off?"})
        done = await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    [fast] = cap.of("fast")
    system = fast.system[0].text
    assert "At work: Alex is in a meeting at Fernhill Logistics" in system
    assert "Work meetings include daily updates and technical discussion" in system
    pack = fast.system[2].text
    assert "## This meeting" in pack
    assert "Agenda: Should the dispatch queue move to Kafka?" in pack
    assert "Label service" in pack  # the brief
    assert "Keep SQS for dispatch" in pack
    for other in ("Legacy label printer", "B label API"):
        assert other not in pack + str(fast.content), f"{other} leaked into the prompt"
    # The pack was rendered by the gateway (no stored one) and a build was asked for.
    builds = [j for j in env.jobs.sent if j["type"] == "pack.build"]
    assert [b["payload"]["context"] for b in builds] == [f"employer:{db.fernhill}"]
    # The cited node is a real memory ref, and the pass logged its memory timings.
    assert done["memory_refs"]
    assert done["latency_ms"]["memory_wait_ms"] >= 0
    vk: Any = env.client()
    state = await vk.hgetall(keys.sess_state(c.session_id))
    assert state[b"employer_id"].decode() == str(db.fernhill)
    pack_id = state[b"pack_id"].decode()
    stored = await vk.get(keys.pack(USER_A, pack_id))
    assert stored is not None  # the session's copy, for a resume
    # The company's names went to speech to text as keyterms (2026-10-26: a report's name
    # was misheard), and nothing of another user's company did.
    terms = env.stt.keyterms[0]
    assert terms[0] == "Fernhill Logistics"
    assert "Label service" in terms
    assert "B label API" not in terms


async def test_live_memory_finds_what_the_pack_leaves_out(env: Env, db: Db) -> None:
    """Work older than the brief's two weeks is not in the pack; live search finds it, scoped
    to this company, and the answer's citation of it becomes a memory ref."""
    old_day = datetime.now(UTC).date() - timedelta(days=40)
    old = await node(db.admin, USER_A, db.fernhill, "work_item", "Carrier webhook retries",
                     "Added carrier webhook retries with a dead-letter queue", day=old_day,
                     state="done")  # fmt: skip
    other = await node(db.admin, USER_A, db.oldcorp, "work_item", "Carrier webhook retries v0",
                       "Old Corp webhook retries", day=old_day, state="done")  # fmt: skip
    cap = Capture()
    try:
        # A forced question's search starts with its fast pass; give it time on a busy runner.
        async with GatewayServer(services(env, db, cap, memory_fast_wait_ms=2000)) as server:
            c = ProtocolClient(server.url)
            await c.start("meeting", employer_id=str(db.fernhill))
            await c.send(
                {"type": "question.force", "text": "How did we handle carrier webhook retries?"}
            )
            done = await c.wait_type("answer.done", pass_="fast")
            await c.send({"type": "session.end"})
            await c.closed()
    finally:
        await db.admin.execute("delete from app.memory_nodes where id = any($1)", [old, other])
    [fast] = cap.of("fast")
    assert "Carrier webhook retries" not in fast.system[2].text  # not in the brief
    found = MEMORY.search(str(fast.content))
    assert found is not None
    assert "Added carrier webhook retries with a dead-letter queue" in found.group(1)
    assert "Old Corp" not in found.group(1)
    assert [r["node_id"] for r in done["memory_refs"]] == [str(old)]
    assert done["latency_ms"]["memory_hits"] >= 1


async def test_live_memory_skips_what_the_pack_shows(env: Env, db: Db) -> None:
    extra = await node(db.admin, USER_A, db.fernhill, "term", "Linehaul",
                       "Linehaul is the long-distance leg between two sort centers")  # fmt: skip
    cap = Capture()
    try:
        async with GatewayServer(services(env, db, cap)) as server:
            c = ProtocolClient(server.url)
            await c.start("meeting", employer_id=str(db.fernhill))
            await c.send({"type": "question.force", "text": "What does linehaul mean here?"})
            await c.wait_type("answer.done", pass_="fast")
            await c.send({"type": "session.end"})
            await c.closed()
    finally:
        await db.admin.execute("delete from app.memory_nodes where id = $1", extra)
    [fast] = cap.of("fast")
    content = str(fast.content)
    # The term is in the pack brief, so live search adds nothing it already shows.
    assert "Linehaul" in fast.system[2].text
    found = MEMORY.search(content)
    assert found is None or "Linehaul" not in found.group(1)
    assert "Legacy" not in content


async def source_document(db: asyncpg.Connection, uid: UUID, eid: UUID, *, age: int = 0,
                          status: str = "ingested") -> UUID:  # fmt: skip
    doc = uuid7()
    await db.execute(
        "insert into app.company_documents (id, user_id, employer_id, name_enc, key_version,"
        " s3_key, sha256, content_type, size_bytes, status, created_at)"
        " values ($1, $2, $3, 'test', 1, $4, $5, 'text/plain', 4, $6, $7)",
        doc,
        uid,
        eid,
        f"test/{doc}",
        doc.hex * 2,
        status,
        datetime.now(UTC) - timedelta(days=age),
    )
    return doc


async def doc_fact(db: asyncpg.Connection, uid: UUID, eid: UUID, doc: UUID, title: str,
                   summary: str) -> UUID:  # fmt: skip
    """An approved fact from a company document, older than the pack's two weeks."""
    node_id = uuid7()
    await db.execute(
        "insert into app.memory_nodes (id, user_id, employer_id, kind, domain, title, summary,"
        " body, source, valid_from) values ($1, $2, $3, 'work_item', 'workplace', $4, $5,"
        ' \'{"state": "done"}\', $6, $7)',
        node_id,
        uid,
        eid,
        title,
        summary,
        json.dumps({"type": "company_document", "ref": str(doc)}),
        datetime.now(UTC).date() - timedelta(days=60),
    )
    return node_id


@pytest.mark.parametrize(("mode", "legacy_selection"), [("meeting", True), ("standup", False)])
async def test_recent_material_is_automatic_and_older_facts_stay_searchable(
    env: Env, db: Db, mode: str, legacy_selection: bool
) -> None:
    docs, facts = list[UUID](), list[UUID]()
    try:
        for age in range(workplace.MAX_FOCUS_DOCUMENTS + 1):
            doc = await source_document(db.admin, USER_A, db.fernhill, age=age)
            docs.append(doc)
            if age == 0:
                title, summary = "Sorter firmware rollout", "Sorter firmware reached all sites"
            elif age == workplace.MAX_FOCUS_DOCUMENTS:
                title, summary = "Dock scheduler rewrite", "Rewrote the dock scheduler"
            else:
                title, summary = f"Rollout {age}", "Reviewed at the weekly board"
            facts.append(await doc_fact(db.admin, USER_A, db.fernhill, doc, title, summary))
        for employer, status, name in (
            (db.fernhill, "uploaded", "Pending firmware draft"),
            (db.oldcorp, "ingested", "Other employer firmware"),
        ):
            doc = await source_document(db.admin, USER_A, employer, status=status)
            docs.append(doc)
            facts.append(await doc_fact(db.admin, USER_A, employer, doc, name, "Dock scheduler"))
        if legacy_selection:
            # A pack cached by the previous worker carries its node-only fingerprint and
            # never included selected materials. An unchanged company must still upgrade.
            previous = await render_employer_pack(
                db.admin, USER_A, db.fernhill, mode, local_today({})
            )
            assert previous is not None
            stamped = await db.admin.fetch(
                "select id, updated_at from app.memory_nodes where user_id=$1 and employer_id=$2"
                " and status='active' order by id",
                USER_A,
                db.fernhill,
            )
            fingerprint = "".join(f"{r['id']}:{r['updated_at'].isoformat()};" for r in stamped)
            previous.memory_version = hashlib.sha256(fingerprint.encode()).hexdigest()[:16]
            previous.focus = []
            vk: Any = env.client()
            await vk.set(
                keys.pack(USER_A, previous.pack_id), previous.model_dump_json(by_alias=True)
            )
            await vk.hset(
                keys.pack_index(USER_A),
                mapping={keys.employer_pack_field(db.fernhill, mode): str(previous.pack_id)},
            )
        cap = Capture()
        async with GatewayServer(services(env, db, cap, memory_fast_wait_ms=2000)) as server:
            c = ProtocolClient(server.url)
            legacy = (
                {"material_ids": [str(docs[workplace.MAX_FOCUS_DOCUMENTS])]}
                if legacy_selection
                else {}
            )
            await c.start(mode, employer_id=str(db.fernhill), **legacy)
            await c.send(
                {"type": "question.force", "text": "How did the dock scheduler rewrite go?"}
            )
            await c.wait_type("answer.done", pass_="fast")
            await c.send({"type": "session.end"})
            await c.closed()
        [fast] = cap.of("fast")
        pack = fast.system[2].text
        assert "## Recent company documents (newest first)" in pack
        assert pack.index("Sorter firmware reached all sites") < pack.index("Rollout 1:")
        assert "Dock scheduler" not in pack
        found = MEMORY.search(str(fast.content))
        assert found is not None
        assert "Rewrote the dock scheduler" in found.group(1)
        for hidden in ("Pending firmware draft", "Other employer firmware"):
            assert hidden not in pack + str(fast.content)
    finally:
        await db.admin.execute("delete from app.memory_nodes where id = any($1)", facts)
        await db.admin.execute("delete from app.company_documents where id = any($1)", docs)


async def test_document_revision_changes_priority_without_changing_the_facts(db: Db) -> None:
    old = await source_document(db.admin, USER_A, db.fernhill, age=20)
    recent = await source_document(db.admin, USER_A, db.fernhill, age=1)
    # Reverse extraction order so node UUID and extraction time both favour the old document.
    facts = [
        await doc_fact(db.admin, USER_A, db.fernhill, doc, title, "Fluent relay assembly")
        for doc, title in ((recent, "Beta process"), (old, "Alpha process"))
    ]
    vector = [1.0, *([0.0] * 1023)]
    await db.admin.execute(
        "update app.memory_nodes set embedding=$2::vector, embedding_model='test' where id=any($1)",
        facts,
        workplace.vector_literal(vector),
    )
    try:
        async with db.pool.acquire() as conn, conn.transaction():
            await conn.execute("select set_config('app.user_id', $1, true)", str(USER_A))
            await conn.execute("select set_config('app.account_id', $1, true)", str(USER_A))
            before = await render_employer_pack(
                conn, USER_A, db.fernhill, "meeting", local_today({})
            )
            assert before is not None
            assert [m.document_id for m in before.focus] == [recent, old]
            hits = await workplace.search(conn, USER_A, db.fernhill, "fluent relay", hops=0)
            assert [h.node_id for h in hits] == facts
            # Updating the source revision does not touch the approved memory nodes.
            await db.admin.execute(
                "update app.company_documents set sha256=$2 where id=$1", old, "f" * 64
            )
            after = await render_employer_pack(
                conn, USER_A, db.fernhill, "meeting", local_today({})
            )
            assert after is not None
            assert [m.document_id for m in after.focus] == [old, recent]
            assert after.memory_version != before.memory_version
            hits = await workplace.search(conn, USER_A, db.fernhill, "fluent relay", hops=0)
            assert [h.node_id for h in hits] == facts[::-1]
            hybrid = await workplace.search(
                conn, USER_A, db.fernhill, "fluent relay", vector, "test", hops=0
            )
            assert [h.node_id for h in hybrid] == facts[::-1]
            assert not await conn.fetchval(
                "select has_column_privilege(current_user, "
                "'app.company_documents', 's3_key', 'SELECT')"
            )
    finally:
        await db.admin.execute("delete from app.memory_nodes where id = any($1)", facts)
        await db.admin.execute(
            "delete from app.company_documents where id = any($1)", [old, recent]
        )


async def test_a_company_that_is_not_the_users_is_ignored(env: Env, db: Db) -> None:
    cap = Capture()
    async with GatewayServer(services(env, db, cap)) as server:
        c = ProtocolClient(server.url)
        await c.start("meeting", employer_id=str(db.bcorp))  # user B's company, asked by A
        await c.send({"type": "question.force", "text": "How do our label retries back off?"})
        await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    [fast] = cap.of("fast")
    text = " ".join(b.text for b in fast.system) + str(fast.content)
    assert "B Corp" not in text
    assert "B label API" not in text
    assert "At work:" not in text
    vk: Any = env.client()
    state = await vk.hgetall(keys.sess_state(c.session_id))
    assert state[b"employer_id"] == b""


@pytest.mark.parametrize("mode", ["standup", "meeting"])
async def test_a_current_stored_pack_is_used_as_it_is(env: Env, db: Db, mode: str) -> None:
    async with db.pool.acquire() as conn, conn.transaction():
        await conn.execute("select set_config('app.user_id', $1, true)", str(USER_A))
        await conn.execute("select set_config('app.account_id', $1, true)", str(USER_A))
        pack = await render_employer_pack(conn, USER_A, db.fernhill, mode, local_today({}))
    assert pack is not None
    vk: Any = env.client()
    await vk.set(keys.pack(USER_A, pack.pack_id), pack.model_dump_json(by_alias=True))
    await vk.hset(
        keys.pack_index(USER_A),
        mapping={keys.employer_pack_field(db.fernhill, mode): str(pack.pack_id)},
    )
    cap = Capture()
    async with GatewayServer(services(env, db, cap)) as server:
        c = ProtocolClient(server.url)
        await c.start(mode, employer_id=str(db.fernhill))
        await c.send({"type": "question.force", "text": "What's your update?"})
        await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    state = await vk.hgetall(keys.sess_state(c.session_id))
    assert state[b"pack_id"].decode() == str(pack.pack_id)
    assert not [j for j in env.jobs.sent if j["type"] == "pack.build"]
    [fast] = cap.of("fast")
    assert "## Standup on" in fast.system[2].text
    assert "standup section of <session_pack>" in fast.system[0].text


async def test_without_a_database_the_stored_pack_still_loads(env: Env, db: Db) -> None:
    async with db.pool.acquire() as conn, conn.transaction():
        await conn.execute("select set_config('app.user_id', $1, true)", str(USER_A))
        await conn.execute("select set_config('app.account_id', $1, true)", str(USER_A))
        pack = await render_employer_pack(conn, USER_A, db.fernhill, "meeting", local_today({}))
    assert pack is not None
    vk: Any = env.client()
    await vk.set(keys.pack(USER_A, pack.pack_id), pack.model_dump_json(by_alias=True))
    await vk.hset(
        keys.pack_index(USER_A),
        mapping={keys.employer_pack_field(db.fernhill, "meeting"): str(pack.pack_id)},
    )
    cap = Capture()
    env.providers = [cap.provider]
    async with GatewayServer(env.services(env.settings())) as server:  # no pool
        c = ProtocolClient(server.url)
        await c.start("meeting", employer_id=str(db.fernhill))
        await c.send({"type": "question.force", "text": "How do our label retries back off?"})
        await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    [fast] = cap.of("fast")
    assert "Label service" in fast.system[2].text
    assert "<memory>" not in str(fast.content)


async def test_switching_from_meeting_to_standup_loads_the_standup_pack(env: Env, db: Db) -> None:
    cap = Capture()
    async with GatewayServer(services(env, db, cap)) as server:
        c = ProtocolClient(server.url)
        await c.start("meeting", employer_id=str(db.fernhill))
        await c.send({"type": "mode.set", "mode": "standup"})
        await asyncio.sleep(0.3)
        await c.send({"type": "question.force", "text": "What's your update?"})
        await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    fast = cap.of("fast")[-1]
    assert "## Standup on" in fast.system[2].text
    assert "a standup at Fernhill Logistics" in fast.system[0].text


async def test_a_standup_answers_from_the_companys_documents(env: Env, db: Db) -> None:
    """Engineering context: the company's digest is its own cached block, a question about
    how something works is typed and shaped as one (and reaches the app as a type it knows),
    and the answer gets the passage of the document that states the fact, cited by file and
    section. Another company's sections never reach the prompt."""
    from copilot_core.knowledge import LiveChunk, LiveIndex

    source_doc = await source_document(db.admin, USER_A, db.fernhill)
    documented = uuid7()
    await db.admin.execute(
        "insert into app.memory_nodes (id, user_id, employer_id, kind, domain, title, summary,"
        " body, source) values ($1, $2, $3, 'decision', 'workplace', 'Queue stays on SQS',"
        " 'Keep SQS FIFO for the dispatch queue', $4, $5)",
        documented,
        USER_A,
        db.fernhill,
        json.dumps(
            {"why": "Ordering per route is enough", "alternatives": ["Kafka: no one runs it"]}
        ),
        json.dumps({"type": "company_document", "ref": str(source_doc)}),
    )
    limits = LiveChunk(
        id=uuid7(),
        document_id=source_doc,
        doc="dispatch.md",
        path="Dispatch > Limits",
        text="A route takes at most 120 parcels; the 121st goes to the next.",
    )
    await db.admin.execute(
        "insert into app.knowledge_chunks "
        "(id,user_id,employer_id,document_id,ord,body_enc,key_version) "
        "values ($1,$2,$3,$4,0,$5,1)",
        limits.id,
        USER_A,
        db.fernhill,
        source_doc,
        b"fixture",
    )
    other = LiveChunk(
        id=uuid7(),
        document_id=uuid7(),
        doc="old.md",
        path="Routes",
        text="At Old Corp a route takes 999 parcels.",
    )
    vk: Any = env.client()
    await vk.set(keys.knowledge(USER_A, db.fernhill), LiveIndex(chunks=[limits]).model_dump_json())
    await vk.set(keys.knowledge(USER_A, db.oldcorp), LiveIndex(chunks=[other]).model_dump_json())
    requests: list[tuple[str, LLMRequest]] = []

    def reply(job: str, req: LLMRequest) -> Reply:
        requests.append((job, req))
        if job == "detector":
            asked = "parcels" in str(req.content).split("<utterance>")[-1]
            return Reply([json.dumps({"answer": "how_it_works" if asked else "none"})])
        cite = re.search(r"\[(n:k[0-9a-f]+)\]", str(req.content))
        return Reply([f"- At most 120 parcels a route [{cite.group(1)}]\n" if cite else "- ?\n"])

    env.providers = [ScriptedProvider("anthropic", reply)]
    try:
        # This test verifies cited source delivery over the real socket and database.
        # Fast-pass timeout behavior is exercised separately with a controlled pending read.
        settings = env.settings(memory_fast_wait_ms=2000, retrieval_budget_ms=2000)
        async with GatewayServer(env.services(settings, pool=db.pool)) as server:
            c = ProtocolClient(server.url)
            await c.start("standup", employer_id=str(db.fernhill))
            await asyncio.sleep(0.5)  # the sections load with the model warm-up
            await c.say("How many parcels does a route take before it is full?")
            shown = await c.wait_type("question.detected")
            fast_done = await c.wait_type("answer.done", pass_="fast")
            await c.wait_type("answer.done", pass_="deep")
            await c.send({"type": "session.end"})
            await c.closed()
    finally:
        await db.admin.execute("delete from app.memory_nodes where id = $1", documented)
        await db.admin.execute("delete from app.company_documents where id = $1", source_doc)
        await vk.delete(keys.knowledge(USER_A, db.fernhill), keys.knowledge(USER_A, db.oldcorp))
    assert shown["question_type"] == "technical"  # how_it_works, as every app knows it
    fast = next(r for j, r in requests if j == "fast")
    deep = next(r for j, r in requests if j == "deep")
    tags = [b.text.split(">")[0] for b in fast.system[1:]]
    assert tags == ["<digest", "<company_digest", "<session_pack"]
    digest = fast.system[2].text
    assert "Queue stays on SQS: Keep SQS FIFO for the dispatch queue." in digest
    assert "Why: Ordering per route is enough. Rejected: Kafka: no one runs it." in digest
    found = MEMORY.search(str(fast.content))
    assert found is not None
    assert "(doc: dispatch.md > Dispatch > Limits) A route takes at most 120 parcels" in (
        found.group(1)
    )
    assert "Question (how_it_works): " in str(deep.content)
    assert "Shape: How it works here, from the entries" in str(deep.content)
    for request in (fast, deep):
        assert "Old Corp" not in str(request.content) + "".join(b.text for b in request.system)
    # The citation is a source the app can show: the file and its section.
    [ref] = fast_done["memory_refs"]
    assert (ref["node_id"], ref["label"]) == (str(limits.id), "dispatch.md > Dispatch > Limits")


@pytest.mark.parametrize("legacy_without_daily_brief", [False, True])
async def test_meeting_refreshes_daily_brief_without_memory_changes(
    env: Env,
    db: Db,
    legacy_without_daily_brief: bool,
) -> None:
    today = local_today({})
    async with db.pool.acquire() as conn, conn.transaction():
        await conn.execute("select set_config('app.user_id', $1, true)", str(USER_A))
        await conn.execute("select set_config('app.account_id', $1, true)", str(USER_A))
        pack = await render_employer_pack(
            conn,
            USER_A,
            db.fernhill,
            "meeting",
            today - timedelta(days=1),
        )
    assert pack is not None
    if legacy_without_daily_brief:
        pack.standup = None
        pack.prepared_answers = []
    vk: Any = env.client()
    await vk.set(keys.pack(USER_A, pack.pack_id), pack.model_dump_json(by_alias=True))
    await vk.hset(
        keys.pack_index(USER_A),
        mapping={keys.employer_pack_field(db.fernhill, "meeting"): str(pack.pack_id)},
    )
    cap = Capture()
    async with GatewayServer(services(env, db, cap)) as server:
        c = ProtocolClient(server.url)
        await c.start("meeting", employer_id=str(db.fernhill))
        await c.send({"type": "question.force", "text": "What's your update?"})
        await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    state = await vk.hgetall(keys.sess_state(c.session_id))
    assert state[b"pack_id"].decode() != str(pack.pack_id)
    [fast] = cap.of("fast")
    assert f"## Standup on {today}" in fast.system[2].text
    assert "Label service" in fast.system[2].text
    builds = [j for j in env.jobs.sent if j["type"] == "pack.build"]
    assert len(builds) == 1
    assert builds[0]["payload"]["mode"] == "meeting"
    assert builds[0]["payload"]["day"] == str(today)
