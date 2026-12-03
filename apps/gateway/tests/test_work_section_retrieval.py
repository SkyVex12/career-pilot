"""Work section retrieval searches approved passages beyond the warm body cache."""

import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from apps.gateway.tests.conftest import Env
from copilot_core import keys, knowledge
from copilot_gateway.retrieval import CompanyMemory
from copilot_gateway.session import Session


async def test_old_sections_are_scored_before_recency_and_checked_before_opening() -> None:
    def passage(doc: str, text: str) -> knowledge.LiveChunk:
        return knowledge.LiveChunk(id=uuid4(), document_id=uuid4(), doc=doc, text=text)

    recent = passage("new.md", "Solstice valve calibration retry policy.")
    old = passage("old.md", recent.text)
    unique = passage("design.md", "The cobalt bypass requires a constant 21 psi.")
    unapproved = passage("removed.md", unique.text)
    noise = passage("log.md", "Routine maintenance complete.")
    hot = [noise.model_copy(update={"id": uuid4()}) for _ in range(knowledge.LIVE_MAX_CHUNKS)]
    older = [old, recent, unique, unapproved]
    index = knowledge.Index.build([*hot, *(c.search_only() for c in older)])
    allowed = {c.id: float(i) for i, c in enumerate([old, unique, recent])}

    async def sources(_text: str, ids: set[Any], _wait_ms: int) -> dict[Any, float]:
        assert len(ids) <= 4
        return {i: day for i, day in allowed.items() if i in ids}

    async def bodies(_uid: Any, _eid: Any, ids: list[Any]) -> dict[Any, knowledge.LiveChunk]:
        assert len(ids) <= 1
        assert unapproved.id not in ids
        return {c.id: c for c in older if c.id in ids}

    get_bodies = AsyncMock(side_effect=bodies)
    host: Any = SimpleNamespace(
        sections=index,
        sections_refresh_after=None,
        settings=SimpleNamespace(
            knowledge_fast_sections=1, knowledge_deep_sections=2, memory_fast_wait_ms=100
        ),
        info=SimpleNamespace(employer_id=uuid4(), mode="meeting"),
        principal=SimpleNamespace(user_id=uuid4()),
        company_memory=SimpleNamespace(fast_section_sources=sources),
        _context_names=lambda: [],
        svc=SimpleNamespace(store=SimpleNamespace(knowledge_bodies=get_bodies)),
        _refs={},
    )
    context: Any = SimpleNamespace(recent="")
    [line] = await Session.section_lines(host, "cobalt bypass pressure", False, call=context)
    assert "design.md" in line
    assert "21 psi" in line
    [line] = await Session.section_lines(host, "Solstice valve calibration", False, call=context)
    assert "new.md" in line
    del allowed[recent.id]
    [line] = await Session.section_lines(host, "Solstice valve calibration", False, call=context)
    assert "old.md" in line
    allowed.clear()
    assert await Session.section_lines(host, "cobalt bypass pressure", False, call=context) == []
    assert get_bodies.await_count == 3
    allowed[unique.id] = 1
    get_bodies.side_effect = ConnectionError("unavailable")
    assert await Session.section_lines(host, "cobalt bypass pressure", False, call=context) == []
    assert host.sections_refresh_after is not None


async def test_missing_passage_hash_keeps_recent_sections_and_signals_republication(
    env: Env,
) -> None:
    uid, eid = uuid4(), uuid4()
    store = env.services(env.settings()).store
    cache: Any = env.client()
    recent = knowledge.LiveChunk(id=uuid4(), document_id=uuid4(), doc="new.md", text="recent")
    older = recent.model_copy(update={"id": uuid4(), "text": "use the older release"})
    live = knowledge.LiveIndex(chunks=[recent], overflow=[older.search_only()], total=2)
    await cache.set(keys.knowledge(uid, eid), live.model_dump_json())
    body_key = keys.knowledge_bodies(uid, eid)
    await cache.hset(body_key, str(older.id), older.model_dump_json())
    assert await store.get_knowledge(uid, eid) == live
    assert await store.knowledge_bodies(uid, eid, [older.id]) == {older.id: older}
    await cache.delete(body_key)
    incomplete = await store.get_knowledge(uid, eid)
    assert incomplete is not None
    assert incomplete.chunks == [recent]
    assert incomplete.overflow == []
    assert incomplete.total == 2


async def test_fast_permission_prefetch_is_used_once_and_expires(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    memory = CompanyMemory(
        AsyncMock(), uuid4(), uuid4(), embedding_model=None, budget_ms=100, limit=4
    )
    chunk = uuid4()
    read = AsyncMock(return_value={chunk: 1.0})
    monkeypatch.setattr(memory, "section_sources", read)
    memory.prepare_sections("first", {chunk})
    assert memory.pending_sections is not None
    await memory.pending_sections.task
    read.return_value = {}
    assert await memory.fast_section_sources("first", {chunk}, 30) == {chunk: 1.0}
    assert await memory.fast_section_sources("first", {chunk}, 30) == {}
    read.return_value = {chunk: 1.0}
    memory.prepare_sections("repeat", {chunk})
    assert memory.pending_sections is not None
    await memory.pending_sections.task
    memory.pending_sections.started -= 2
    read.return_value = {}
    assert await memory.fast_section_sources("repeat", {chunk}, 30) == {}


async def test_slow_fast_authorization_omits_passage_and_deep_pass_cites_it(
    env: Env,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = env.settings()
    memory = CompanyMemory(
        AsyncMock(), uuid4(), uuid4(), embedding_model=None, budget_ms=100, limit=4
    )
    passage = knowledge.LiveChunk(
        id=uuid4(),
        document_id=uuid4(),
        doc="dispatch.md",
        path="Limits",
        text="A route handles at most 120 parcels.",
    )
    started, release = asyncio.Event(), asyncio.Event()

    async def delayed(ids: set[Any], _wait_ms: int) -> dict[Any, float]:
        assert ids == {passage.id}
        started.set()
        await release.wait()
        return {passage.id: 1}

    monkeypatch.setattr(memory, "section_sources", delayed)
    text = "How many parcels on a route?"
    host: Any = SimpleNamespace(
        sections=knowledge.Index.build([passage]),
        sections_refresh_after=None,
        settings=settings,
        company_memory=memory,
        info=SimpleNamespace(employer_id=memory.employer_id, mode="standup"),
        _context_names=lambda: [],
        _vector=lambda _: None,
        _refs={},
    )
    context: Any = SimpleNamespace(recent="")
    memory.prepare_sections(text, {passage.id})
    await started.wait()
    assert settings.memory_fast_wait_ms == 30
    assert await asyncio.wait_for(Session.section_lines(host, text, False, call=context), 1) == []
    assert host._refs == {}
    release.set()
    [line] = await Session.section_lines(host, text, True, call=context)
    [citation] = host._refs
    assert line.startswith(f"[{citation}] (doc: dispatch.md > Limits)")
    assert "120 parcels" in line
    assert host._refs[citation].node_id == passage.id
