"""The answer can still cite this turn's keyword match after a hybrid search fails."""

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID

import pytest

from apps.gateway.tests.test_adaptive_primary_retrieval import generate, make_engine, question
from copilot_core import prompts, workplace
from copilot_gateway import retrieval
from copilot_gateway.session import Session

EXACT = "Use the printed collection number to assign the shelf."
CURRENT = "Use the pickup date and then the collection number."
SCOPE = (UUID(int=1), UUID(int=2))
TURNS = {
    "technical": ("meeting", "How does Juniper choose the pickup shelf?"),
    "system_design": ("standup", "Design an intake desk that follows Juniper's pickup shelf rule."),
}


async def capture(settings, patch, outcome, qtype, length, style, adapter=retrieval):
    mode, text = TURNS[qtype]
    engine, provider, *_ = make_engine(settings)
    calls = []
    keyword_started = asyncio.Event()

    class Database:
        async def fetch(self, sql, *args):
            if sql == workplace.HOPS_SQL:
                return []
            assert (args[0], args[2]) == SCOPE
            assert args[1] == text
            if sql == workplace.FTS_SQL:
                calls.append("keyword")
                keyword_started.set()
                if outcome == "both_failed":
                    raise OSError("Keyword search unavailable")
                item = EXACT
            else:
                assert sql == workplace.HYBRID_SQL
                calls.append("hybrid")
                await keyword_started.wait()
                if outcome in ("hybrid_failed", "both_failed"):
                    raise OSError("Hybrid search unavailable")
                if outcome == "hybrid_timed_out":
                    await asyncio.Event().wait()  # The native query budget ends this search.
                if outcome == "withdrawn":
                    return []
                assert outcome == "revised"
                item = CURRENT
            return [dict(id=UUID(int=3), kind="constraint", title=item, summary="", body={})]

    @asynccontextmanager
    async def transaction(pool, owner):
        assert owner == SCOPE[0]
        yield pool

    async def vector():
        return [1.0]

    patch.setattr(adapter, "user_tx", transaction)
    memory = adapter.CompanyMemory(
        Database(),
        *SCOPE,
        embedding_model="fixture",
        budget_ms=20 if outcome == "hybrid_timed_out" else 200,
        limit=6,
    )
    session = SimpleNamespace(
        settings=settings,
        company_memory=memory,
        _memory_on=lambda: True,
        _vector=lambda _text: vector,
        call_context=engine.host.call_context,
        sections=None,
        pack=None,
        _refs={},
    )
    session.section_lines = lambda *a, **kw: Session.section_lines(cast(Session, session), *a, **kw)
    engine.host.memory_lines = lambda text, pass_: Session.memory_lines(
        cast(Session, session), text, pass_
    )
    engine.host.refs = lambda: session._refs
    engine.host.prompt_context = lambda: prompts.PromptContext(
        "Alex", mode, None, None, company="Juniper"
    )
    engine.host.answer_style = lambda: style
    engine.host.response_length = lambda: length
    try:
        await generate(engine, question(text, qtype))
        assert sorted(calls) == ["hybrid", "keyword"]
        assert len(provider.requests) == 1
        return (provider.calls[0][1], provider.requests[0][1]), memory.failures
    finally:
        memory.close()
        assert await engine.shutdown(within_s=1)


@pytest.mark.parametrize(
    "outcome", ["hybrid_failed", "hybrid_timed_out", "withdrawn", "revised", "both_failed"]
)
@pytest.mark.parametrize("qtype", TURNS)
async def test_hybrid_outcome_reaches_adaptive_answer(
    settings_factory, monkeypatch, outcome, qtype
):
    (job, req), errors = await capture(
        settings_factory(answer_architecture="adaptive"),
        monkeypatch,
        outcome,
        qtype,
        "default",
        "paragraph",
    )
    assert job == ("deep" if qtype == "system_design" else "fast")
    assert (EXACT in req.content) == (outcome in ("hybrid_failed", "hybrid_timed_out"))
    assert (CURRENT in req.content) == (outcome == "revised")
    assert errors == {"both_failed": 2, "hybrid_failed": 1, "hybrid_timed_out": 1}.get(outcome, 0)


async def test_keyword_can_finish_inside_the_remaining_wait(monkeypatch):
    memory = retrieval.CompanyMemory(
        cast(Any, None), *SCOPE, embedding_model="fixture", budget_ms=1000, limit=6
    )
    gate = asyncio.Event()
    exact = workplace.Hit(UUID(int=3), "constraint", EXACT, None, 1)

    async def vector():
        return [1.0]

    async def query(text, vec, name, started):
        if vec is not None:
            return None
        await gate.wait()
        return [exact]

    monkeypatch.setattr(memory, "_query", query)
    lookup = memory.lookup("Juniper shelf", vector)
    try:
        await lookup.full
        assert not lookup.fts.done()
        asyncio.get_running_loop().call_soon(gate.set)
        hits, _ = await asyncio.wait_for(memory.hits("Juniper shelf", vector, True, 200), 1)
        assert hits == [exact]
    finally:
        gate.set()
        memory.close()
        await asyncio.gather(lookup.fts, lookup.full, return_exceptions=True)
