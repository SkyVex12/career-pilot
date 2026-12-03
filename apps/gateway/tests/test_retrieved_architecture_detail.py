"""A returned workplace record can supply complete fields a compact session pack clipped."""

from datetime import UTC, date, datetime
from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID

import pytest

from apps.gateway.tests.test_adaptive_primary_retrieval import generate, make_engine, question
from copilot_core import knowledge, prompts, workplace
from copilot_core.db import Conn
from copilot_core.packs import EmployerRef, ref_map, render_pack
from copilot_gateway.session import Session

OWNER, COMPANY, NODE, NEIGHBOR = (UUID(int=n) for n in (31, 32, 33, 34))
QUESTIONS = {
    "decision": (
        "Why did we choose the Juniper shelf labels, which alternative did we reject, "
        "and what tradeoff did we accept?"
    ),
    "flow": "How does the Juniper handoff close, and what does the final collection step do?",
}
TARGETS = {
    "decision": (
        "Both counters can read the printed collection number.",
        "Sort by arrival time.",
        "Shelf changes require a new label.",
    ),
    "flow": ("The desk signs the collection slip and closes the handoff.",),
}


def architecture_row(kind, long=True) -> dict[str, Any]:
    note = " Both desks use this log when the afternoon shifts meet near the pickup counter."
    title = "Juniper shelf labels" if kind == "decision" else "Juniper handoff"
    summary = "The approved operating record." + (note * 6 if long else "")
    if kind == "decision":
        why, rejected, tradeoff = TARGETS[kind]
        body = dict(why=why, alternatives=[rejected], tradeoff=tradeoff)
    else:
        body = dict(
            steps=[
                "Scan the collection label.",
                "The receiving desk checks the shelf.",
                *TARGETS[kind],
            ]
        )
    return dict(
        id=NODE,
        kind=kind,
        title=title,
        summary=summary,
        body=body,
        source={"type": "company_document"},
        valid_from=None,
        created_at=None,
    )


async def capture(settings, kind, condition, length="default", style="paragraph"):
    engine, provider, *_ = make_engine(settings)
    record = architecture_row(kind, long=condition != "short")
    nodes = [] if condition == "unpacked" else [record]
    pack = workplace.meeting_pack(
        OWNER,
        EmployerRef(id=COMPANY, name="Juniper"),
        nodes,
        date(2026, 1, 1),
        "fixed",
        datetime(2026, 1, 1, tzinfo=UTC),
    )
    pack.knowledge = workplace.company_digest("Juniper", nodes)
    if pack.knowledge:
        assert pack.workplace is not None
        for key in ("decisions", "systems", "terms"):
            pack.workplace.sections.pop(key, None)
    query = QUESTIONS[kind]

    class Database:
        async def fetch(self, sql, *args):
            if sql == workplace.HOPS_SQL:
                return [record] if condition == "hop" else []
            assert sql == workplace.FTS_SQL
            assert args[:3] == (OWNER, query, COMPANY)
            if condition == "withdrawn":
                return []
            if condition == "hop":
                return [
                    dict(id=NEIGHBOR, kind="term", title="Juniper collection", summary="", body={})
                ]
            return [record]

    async def lookup(text, vector, deep, wait):
        return await workplace.search(cast(Conn, Database()), OWNER, COMPANY, text, None, None), {}

    async def section_ids(*args):
        return []

    sections = None
    if condition == "published":
        sections = knowledge.Index.build(
            [
                knowledge.LiveChunk(
                    id=UUID(int=35),
                    document_id=UUID(int=36),
                    doc="Juniper operations",
                    path=record["title"],
                    text=" ".join((record["title"], *TARGETS[kind])),
                )
            ]
        )
    session = SimpleNamespace(
        settings=settings,
        company_memory=SimpleNamespace(hits=lookup, section_ids=section_ids),
        _memory_on=lambda: True,
        _vector=lambda _: None,
        sections=sections,
        pack=pack,
        call_context=engine.host.call_context,
        _refs=ref_map(None, pack),
    )
    session._context_names = lambda: Session._context_names(cast(Session, session))
    session.section_lines = lambda *a, **kw: Session.section_lines(cast(Session, session), *a, **kw)
    engine.host.memory_lines = lambda text, pass_: Session.memory_lines(
        cast(Session, session), text, pass_
    )
    engine.host.refs = lambda: session._refs
    engine.host.prompt_context = lambda: prompts.PromptContext(
        "Ari",
        "meeting",
        None,
        render_pack(pack, include_prepared=False),
        company="Juniper",
        company_digest=pack.knowledge.text if pack.knowledge else None,
    )
    engine.host.answer_style = lambda: style
    engine.host.response_length = lambda: length
    try:
        await generate(
            engine, question(query, "technical" if kind == "decision" else "system_design")
        )
        assert len(provider.requests) == 1
        return provider.calls[0][1], provider.requests[0][1], session._refs
    finally:
        assert await engine.shutdown(within_s=1)


@pytest.mark.parametrize("kind", ["decision", "flow"])
@pytest.mark.parametrize(
    "condition", ["packed", "unpacked", "short", "withdrawn", "hop", "published"]
)
async def test_only_returned_architecture_facts_reach_the_answer(settings_factory, kind, condition):
    _, req, refs = await capture(settings_factory(answer_architecture="adaptive"), kind, condition)
    assert isinstance(req.content, str)
    visible = "\n".join([*(part.text for part in req.system), req.content])
    for fact in TARGETS[kind]:
        assert (fact in visible) == (condition not in ("withdrawn", "hop"))
    if condition in ("packed", "unpacked"):
        assert all(fact in req.content for fact in TARGETS[kind])
        assert len([ref for ref in refs.values() if ref.node_id == NODE]) == 1
    if condition == "published":
        assert all(req.content.count(fact) == 1 for fact in TARGETS[kind])


def test_unrelated_match_and_overlong_field_do_not_add_excerpted_claims():
    row = architecture_row("decision")
    assert not workplace._hit(row, question="Do these reservations carry to Friday?").detail
    row["body"] = {"why": "Every slot is provisional unless cleared. " * 20}
    assert not workplace._hit(row, question=QUESTIONS["decision"]).detail


def test_field_selection_preserves_source_ordinals_and_the_existing_character_allowance():
    row = architecture_row("flow")
    row["body"] = {
        "steps": [
            "Read the entry from the transfer log. " * 6,
            "Compare the signed purple stub with the carbon copy. " * 4,
            "Return the binder to the entrance desk. " * 6,
        ]
    }
    hit = workplace._hit(row, question="How does Juniper handoff verify the signed purple stub?")
    title, *fields = hit.detail
    detail = f"{title}: {' '.join(fields)}"
    assert "2) Compare the signed purple stub" in detail
    assert "3) " not in detail
    assert len(detail) <= knowledge.DIGEST_LINE_CHARS
    [unchanged] = workplace.memory_lines([hit], {}, detail_slots=1)
    assert unchanged.endswith(hit.text)
    assert detail not in unchanged
    assert workplace.memory_lines([hit], {}, {NODE}, detail_slots=1, sections=[detail]) == []
    [extra] = workplace.memory_lines([hit], {}, {NODE}, detail_slots=1)
    assert extra.endswith(detail)
