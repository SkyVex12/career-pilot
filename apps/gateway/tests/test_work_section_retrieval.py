"""Work section retrieval searches approved passages beyond the warm body cache."""

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

from copilot_core import knowledge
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

    async def sources(ids: set[Any], _wait_ms: int) -> dict[Any, float]:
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
        company_memory=SimpleNamespace(section_sources=sources),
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
