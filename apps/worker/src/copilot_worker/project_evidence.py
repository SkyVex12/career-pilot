"""Reviewable, source-grounded employer knowledge from a completed work meeting."""

import json
import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from uuid import UUID, uuid5

from copilot_core import operations, project_chat
from copilot_core.crypto import segment_row_id
from copilot_core.db import Conn, user_tx
from copilot_core.llm import LLMRequest, SystemBlock
from copilot_core.workplace import KNOWLEDGE_KINDS, normalize
from copilot_worker.context import Ctx
from copilot_worker.llm import as_dict, as_list, complete_json, data_block
from copilot_worker.prompts import PROJECT_EVIDENCE_SCHEMA, PROJECT_EVIDENCE_SYSTEM
from copilot_worker.runtime import Job, handler

BATCH_CHARS = 24_000
KNOWN_CHARS = 16_000
QUESTION_MARKS = ("?", "\uff1f", "\u061f")
SENTENCE_END = re.compile(r"(?<=[.!?])\s+|(?<=[。\uff01\uff1f\u061f])")


@dataclass(frozen=True)
class Source:
    ref: str
    speaker: str
    text: str


@dataclass(frozen=True)
class Fact:
    id: UUID
    kind: str
    title: str
    summary: str
    updated: datetime


@dataclass(frozen=True)
class Proposal:
    kind: str
    title: str
    summary: str
    target: Fact | None
    citations: tuple[tuple[str, str, str], ...]  # source reference, speaker label, quote

    def id(self, account: UUID, session: UUID) -> UUID:
        # A rejected suggestion stays rejected on redelivery. A later human edit creates
        # a new baseline against which a genuinely different correction can be reviewed.
        identity = (
            f"{self.target.id}/{self.target.updated.isoformat()}"
            if self.target
            else f"{self.kind}/{normalize(self.title)}"
        )
        return uuid5(session, f"meeting-knowledge/{account}/{identity}")


def batches(sources: Sequence[Source]) -> Iterator[list[Source]]:
    batch: list[Source] = []
    size = 0
    for source in sources:
        for start in range(0, len(source.text), BATCH_CHARS):
            fragment = replace(source, text=source.text[start : start + BATCH_CHARS])
            cost = len(fragment.text) + len(fragment.speaker) + len(fragment.ref) + 30
            if batch and size + cost > BATCH_CHARS:
                yield batch
                batch, size = [], 0
            batch.append(fragment)
            size += cost
    if batch:
        yield batch


def relevant_facts(sources: Sequence[Source], facts: Sequence[Fact]) -> list[Fact]:
    """Prioritize matching names and vocabulary without dropping an entire long meeting."""
    words = set(normalize(" ".join(s.text for s in sources)).split())

    def score(fact: Fact) -> tuple[int, int]:
        title = set(normalize(fact.title).split())
        return (len(words & title), len(words.intersection(normalize(fact.summary).split())))

    selected: list[Fact] = []
    size = 0
    for fact in sorted(facts, key=score, reverse=True):
        size += len(fact.title) + len(fact.summary) + 100
        if size > KNOWN_CHARS:
            break
        selected.append(fact)
    return selected


def clean(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def validate(
    raw: object,
    sources: Mapping[str, Source],
    known: Mapping[str, Fact],
) -> Proposal | None:
    item = as_dict(raw)
    title, summary = clean(item.get("title")), clean(item.get("summary"))
    kind, target_id = clean(item.get("kind")), clean(item.get("target"))
    target = known.get(target_id) if target_id else None
    if (
        not normalize(title)
        or not summary
        or len(title) > 300
        or len(summary) > 1000
        or kind not in KNOWLEDGE_KINDS
        or (target_id and target is None)
    ):
        return None
    if target and (target.kind != kind or normalize(summary) == normalize(target.summary)):
        return None
    citations: list[tuple[str, str, str]] = []
    stated = False
    raw_citations = as_list(item.get("citations"))
    if not 1 <= len(raw_citations) <= 6:
        return None
    for value in raw_citations:
        citation = as_dict(value)
        source = sources.get(clean(citation.get("ref")))
        quote = clean(citation.get("quote"))
        if source is None or not 4 <= len(quote) <= 1000 or quote not in clean(source.text):
            return None
        # A verbatim substring of a question is still a question. Require at least one
        # affirmative excerpt, and a human source for a reported human decision.
        if kind != "decision" or not source.ref.startswith("turn:"):
            text = clean(source.text)
            stated |= not any(mark in text for mark in QUESTION_MARKS) or any(
                quote in sentence and not sentence.endswith(QUESTION_MARKS)
                for sentence in SENTENCE_END.split(text)
            )
        cited = (source.ref, source.speaker, quote)
        if cited not in citations:
            citations.append(cited)
    if not stated:
        return None
    return Proposal(kind, target.title if target else title, summary, target, tuple(citations))


async def sources_for(
    ctx: Ctx,
    conn: Conn,
    workspace: UUID,
    account: UUID,
    session: UUID,
    transcript: bool,
) -> list[Source]:
    sources: list[Source] = []
    if transcript:
        for row in await conn.fetch(
            "select channel,speaker_id,seg_id,start_ms,text_enc,key_version"
            " from app.transcript_segments where session_id=$1 and channel in ('me','them')"
            " and text_enc is not null order by start_ms,channel,seg_id",
            session,
        ):
            channel, seg_id = row["channel"], row["seg_id"]
            text = await ctx.crypto.decrypt(
                conn,
                workspace,
                "transcript_segments",
                segment_row_id(session, channel, seg_id),
                row["text_enc"],
                row["key_version"],
            )
            seconds = row["start_ms"] // 1000
            label = "Mic" if channel == "me" else "Other speaker"
            if channel == "them" and row["speaker_id"] is not None:
                label += f" {row['speaker_id']}"
            sources.append(
                Source(
                    f"seg:{channel}:{seg_id}",
                    f"{label} at {seconds // 60}:{seconds % 60:02d}",
                    text,
                )
            )
        for row in await conn.fetch(
            "select id,text_enc,key_version from app.questions where session_id=$1 and user_typed"
            " and speculative_kept and text_enc is not null order by detected_at,id",
            session,
        ):
            text = await ctx.crypto.decrypt(
                conn,
                workspace,
                "questions",
                str(row["id"]),
                row["text_enc"],
                row["key_version"],
            )
            sources.append(Source(f"typed:{row['id']}", "Typed by you", text))
    for row in await conn.fetch(
        """select t.* from app.project_chat_turns t join app.project_chat_groups g
             using(workspace_id,account_id,session_id)
           where t.workspace_id=$1 and t.account_id=$2 and t.session_id=$3
             and not g.standalone and g.meeting_id=t.session_id and t.status='completed'
             and t.started_at_ms>g.deleted_through_ms order by t.started_at_ms,t.turn_id""",
        workspace,
        account,
        session,
    ):
        turn = await project_chat.read_turn(ctx.crypto, conn, row)
        answer = turn.get("answer")
        if isinstance(answer, str) and answer.strip():
            agent = clean(turn.get("agent"))[:120] or "Project AI"
            sources.append(
                Source(
                    f"turn:{row['connector_id']}:{row['turn_id']}",
                    f"Project agent · {agent}",
                    answer,
                )
            )
    return sources


async def facts_for(conn: Conn, workspace: UUID, employer: UUID) -> list[Fact]:
    rows = await conn.fetch(
        "select id,kind,title,summary,updated_at from app.memory_nodes"
        " where user_id=$1 and employer_id=$2 and domain='workplace' and status='active'"
        " and kind=any($3::text[]) order by updated_at desc,id",
        workspace,
        employer,
        KNOWLEDGE_KINDS,
    )
    return [Fact(r["id"], r["kind"], r["title"], r["summary"] or "", r["updated_at"]) for r in rows]


async def extract(ctx: Ctx, sources: Sequence[Source], facts: Sequence[Fact]) -> list[Proposal]:
    proposals: list[Proposal] = []
    for batch in batches(sources):
        known = {str(f.id): f for f in relevant_facts(batch, facts)}
        visible = {s.ref: s for s in batch}
        request = LLMRequest(
            system=[SystemBlock(PROJECT_EVIDENCE_SYSTEM)],
            content=data_block(
                "meeting_sources",
                json.dumps(
                    [{"ref": s.ref, "speaker": s.speaker, "text": s.text} for s in batch],
                    ensure_ascii=False,
                ),
            )
            + "\n"
            + data_block(
                "known_facts",
                json.dumps(
                    [
                        {"id": str(f.id), "kind": f.kind, "title": f.title, "summary": f.summary}
                        for f in known.values()
                    ],
                    ensure_ascii=False,
                ),
            ),
            max_tokens=8000,
            json_schema=PROJECT_EVIDENCE_SCHEMA,
        )
        output = await complete_json(ctx.router, "postcall", request)
        for raw in as_list(output.get("proposals")):
            proposal = validate(raw, visible, known)
            if proposal:
                proposals.append(proposal)
    return proposals


async def revision_for(conn: Conn, workspace: UUID, account: UUID, session: UUID) -> int:
    return int(
        await conn.fetchval(
            "select evidence_revision from app.project_chat_groups"
            " where workspace_id=$1 and account_id=$2 and session_id=$3 and not standalone",
            workspace,
            account,
            session,
        )
        or 0
    )


async def persist(
    ctx: Ctx,
    conn: Conn,
    workspace: UUID,
    account: UUID,
    session: UUID,
    employer: UUID,
    proposals: Sequence[Proposal],
    current: Sequence[Fact],
) -> None:
    existing = {(f.kind, normalize(f.title)) for f in current}
    by_id = {f.id: f for f in current}
    for proposal in proposals:
        target = proposal.target
        if target:
            if by_id.get(target.id) != target:
                continue  # edited, archived, or moved since the model saw this fact
        elif (proposal.kind, normalize(proposal.title)) in existing:
            continue
        identity = proposal.id(account, session)
        source = {
            "type": "project_chat",
            "origin": "automatic",
            "account": str(account),
            "session": str(session),
            "ref": str(identity),
            "evidence": list(dict.fromkeys(ref for ref, _, _ in proposal.citations)),
        }
        if target:
            source["targetRevision"] = target.updated.isoformat()
        payload = await project_chat.seal_proposal(
            ctx.crypto,
            conn,
            account,
            identity,
            {
                "kind": proposal.kind,
                "title": proposal.title,
                "summary": proposal.summary,
                "body": {},
                "evidence": "\n".join(
                    f"{label} — “{quote}”" for _, label, quote in proposal.citations
                ),
            },
        )
        await conn.execute(
            """insert into app.memory_proposals
                 (id,user_id,session_id,employer_id,action,target_node_id,status,payload,source)
               values ($1,$2,$3,$4,$5,$6,'pending',$7,$8)
               on conflict(id) do update set payload=excluded.payload,source=excluded.source
               where memory_proposals.status='pending'""",
            identity,
            workspace,
            session,
            employer,
            "update" if target else "create",
            target.id if target else None,
            payload,
            source,
        )


@handler("session.project_evidence")
async def project_evidence(job: Job, ctx: Ctx) -> None:
    workspace = job.uid
    session = UUID(job.payload["session_id"])
    account = UUID(job.payload["account_id"])
    async with user_tx(
        ctx.pool, workspace, actor_account_id=account, isolation="repeatable_read"
    ) as conn:
        meeting = await project_chat.ended_meeting(conn, workspace, account, session)
        if meeting is None:
            return
        revision = await revision_for(conn, workspace, account, session)
        if not await conn.fetchval(
            "select project_evidence_allowed and project_evidence_processed<$2 from app.sessions"
            " where id=$1",
            session,
            revision,
        ):
            return
        employer = meeting["employer_id"]
        sources = await sources_for(
            ctx, conn, workspace, account, session, meeting["store_transcript"]
        )
        facts = await facts_for(conn, workspace, employer) if sources else []
    proposals = await extract(ctx, sources, facts)

    async with user_tx(ctx.pool, workspace, actor_account_id=account) as conn:
        await operations.transaction_guard(conn)
        if not await conn.fetchval(
            "select 1 from app.sessions where id=$1 and project_evidence_allowed"
            " and project_evidence_processed<$2 for update",
            session,
            revision,
        ):
            return
        meeting = await project_chat.ended_meeting(conn, workspace, account, session)
        if (
            meeting is None
            or meeting["employer_id"] != employer
            or await revision_for(conn, workspace, account, session) != revision
        ):
            return  # a newer archive revision enqueues its own job
        if proposals:
            # Transcript retention or deletion can run while the model works. Include a
            # quote only while it can still be located in the currently retained evidence.
            live = {
                s.ref: s
                for s in await sources_for(
                    ctx,
                    conn,
                    workspace,
                    account,
                    session,
                    meeting["store_transcript"],
                )
            }
            valid = [
                p
                for p in proposals
                if all(
                    ref in live and live[ref].speaker == label and quote in clean(live[ref].text)
                    for ref, label, quote in p.citations
                )
            ]
            await persist(
                ctx,
                conn,
                workspace,
                account,
                session,
                employer,
                valid,
                await facts_for(conn, workspace, employer),
            )
        await conn.execute(
            "update app.sessions set project_evidence_processed=$2 where id=$1",
            session,
            revision,
        )
