import json
from datetime import UTC, datetime
from typing import Any
from uuid import UUID, uuid4

import pytest

from copilot_core import keys, project_chat
from copilot_core.db import user_tx
from copilot_worker import project_evidence as worker
from copilot_worker.testing import GatewayLog, Stack
from copilot_worker.workplace import insert_node


def suggest(title: str, summary: str, ref: str, quote: str, target: str = "") -> dict[str, Any]:
    return {
        "kind": "system",
        "title": title,
        "summary": summary,
        "target": target,
        "citations": [{"ref": ref, "quote": quote}],
    }


def test_requires_visible_source_quotes_and_target() -> None:
    s = worker.Source("seg:them:1", "Other speaker 1", "The token lifetime is 90 days.")
    known = worker.Fact(uuid4(), "system", "Tokens", "Tokens last 30 days.", datetime.now(UTC))
    item = suggest("Tokens", s.text, s.ref, "lifetime is 90 days", str(known.id))
    assert worker.validate(item, {s.ref: s}, {str(known.id): known})
    for bad in (
        {**item, "citations": []},
        {**item, "citations": [{"ref": "bad", "quote": s.text}]},
        {**item, "citations": [{"ref": s.ref, "quote": "lifetime is 180 days"}]},
        {**item, "target": str(uuid4())},
        {**item, "summary": known.summary},
        {**item, "kind": "career"},
    ):
        assert worker.validate(bad, {s.ref: s}, {str(known.id): known}) is None
    ask = worker.Source("typed:1", "Typed by you", "Should we limit tokens to 90 days?")
    as_fact = suggest("Tokens", "Tokens last 90 days.", ask.ref, "limit tokens to 90 days")
    assert worker.validate(as_fact, {ask.ref: ask}, {}) is None


@pytest.mark.stack
async def test_both_providers_return_grounded_changes(stack: Stack, openai_stack: Stack) -> None:
    source = worker.Source("seg:me:0", "Mic", "ReportReader reads Parquet row groups.")
    for service in (stack, openai_stack):
        proposals = await worker.extract(service.ctx, [source], [])
        assert [p.title for p in proposals] == ["ReportReader"]


def test_long_sources_are_read_to_the_end() -> None:
    long = worker.Source("a", "Mic", "w" * (worker.BATCH_CHARS + 18))
    last = worker.Source("b", "Other speaker", "a final decision")
    batches = list(worker.batches([long, last]))
    assert "".join(s.text for batch in batches for s in batch) == long.text + last.text
    assert len(batches) == 2


async def meeting(stack: Stack, *, skip: bool = False, transcript: bool = True):
    uid, eid, typed = await stack.new_user(), uuid4(), uuid4()
    await stack.admin.execute(
        "insert into app.employers(id,user_id,name,title) values ($1,$2,'Co','Engineer')",
        eid,
        uid,
    )
    log = GatewayLog(stack, uid, store_transcript=transcript, mode="meeting", employer_id=eid)
    await log.start()
    await log.segment("We switched our reports to Parquet.", 1000, "me")
    await log.segment("The legacy indexing service was retired.", 8200, speaker_id=3)
    await log.add(
        {
            "kind": "question",
            "question_id": str(typed),
            "user_typed": True,
            "forced_by_hotkey": True,
            "text": "Data exports run nightly.",
        }
    )
    await log.answer(typed, "fast", "Unverified assistant speculation.")
    await log.question(uuid4(), "Detector guess without provenance.")
    if skip:
        await stack.ctx.valkey.hset(keys.sess_state(log.sid), mapping={"summarize": "0"})
    await log.end(15)
    await stack.run(log.ended_job())
    return uid, eid, log, typed


async def archive(
    stack: Stack,
    workspace: UUID,
    owner: UUID,
    session: UUID,
    text: str,
    *,
    status: str = "completed",
    standalone: bool = False,
) -> str:
    connector, turn = uuid4(), uuid4()
    async with user_tx(stack.ctx.pool, workspace, actor_account_id=owner) as conn:
        key = project_chat.turn_key(workspace, session, connector, turn)
        sealed, version = await stack.ctx.crypto.encrypt(
            conn,
            owner,
            project_chat.TABLE,
            key,
            json.dumps({"agent": "Codex", "question": "unverified user question", "answer": text}),
        )
    await stack.admin.execute(
        """insert into app.project_chat_groups(workspace_id,account_id,session_id,
               standalone,evidence_revision,meeting_id)
           values($1,$2,$3,$4,1,case when $4 then null else $3::uuid end)
           on conflict(workspace_id,account_id,session_id)
           do update set evidence_revision=project_chat_groups.evidence_revision+1""",
        workspace,
        owner,
        session,
        standalone,
    )
    await stack.admin.execute(
        """insert into app.project_chat_turns(workspace_id,account_id,session_id,connector_id,
             turn_id,started_at_ms,status,snapshot_enc,key_version)
           values($1,$2,$3,$4,$5,1000,$6,$7,$8)""",
        workspace,
        owner,
        session,
        connector,
        turn,
        status,
        sealed,
        version,
    )
    return f"turn:{connector}:{turn}"


def evidence_job(stack: Stack, session: UUID) -> dict[str, Any]:
    return next(
        m
        for m in stack.jobs.sent
        if m["type"] == "session.project_evidence" and m["payload"]["session_id"] == str(session)
    )


@pytest.mark.stack
async def test_mic_others_typed_and_agent_are_reviewed_together(stack, monkeypatch) -> None:
    uid, eid, log, typed = await meeting(stack)
    job = evidence_job(stack, log.sid)
    async with stack.ctx.user(uid) as conn:
        target = await insert_node(conn, uid, eid, "system", "Index", "Index is active.", {}, {})
    good = "ReportReader parses Parquet row groups."
    ref = await archive(stack, uid, uid, log.sid, good)
    await archive(stack, uid, uid, log.sid, "failed partial secret", status="failed")
    await archive(stack, uid, uid, uuid4(), "different conversation", standalone=True)
    calls = []

    async def complete(_router, _route, req):
        calls.append(req.content)
        return {
            "proposals": [
                suggest(
                    "Reports", "Reports use Parquet.", "seg:me:0", "switched our reports to Parquet"
                ),
                suggest(
                    "Index",
                    "Index was retired.",
                    "seg:them:1",
                    "indexing service was retired",
                    str(target),
                ),
                suggest(
                    "Exports", "Exports run nightly.", f"typed:{typed}", "Data exports run nightly."
                ),
                suggest("ReportReader", good, ref, good),
                suggest("Unsupported", "An invented decision.", ref, "This quote is invented."),
            ]
        }

    monkeypatch.setattr(worker, "complete_json", complete)
    await stack.run(job)
    await stack.run(job)
    assert len(calls) == 1
    prompt = str(calls[0])
    assert all(
        v in prompt
        for v in (
            "Mic at 0:01",
            "Other speaker 3 at 0:08",
            "Typed by you",
            ref,
            good,
            "Index is active.",
        )
    )
    assert all(
        v not in prompt
        for v in (
            "failed partial secret",
            "different conversation",
            "unverified user question",
            "Unverified assistant",
            "Detector guess",
        )
    )
    async with stack.ctx.user(uid) as conn:
        rows = await conn.fetch("select * from app.memory_proposals where session_id=$1", log.sid)
        assert len(rows) == 4
        assert all(r["status"] == "pending" for r in rows)
        assert all("summary" not in r["payload"] and good not in str(r["source"]) for r in rows)
        opened = {
            r["id"]: await project_chat.proposal_payload(stack.ctx.crypto, conn, r) for r in rows
        }
        changed = next(r for r in rows if r["action"] == "update")
        assert changed["target_node_id"] == target
        assert changed["source"]["targetRevision"]
        assert "Other speaker 3" in opened[changed["id"]]["evidence"]
        agent = next(r for r in rows if ref in r["source"]["evidence"])
        assert good in opened[agent["id"]]["evidence"]
        assert (
            await conn.fetchval("select summary from app.memory_nodes where id=$1", target)
            == "Index is active."
        )
        await conn.execute(
            "update app.memory_proposals set status='rejected' where id=$1", agent["id"]
        )
    await archive(stack, uid, uid, log.sid, "Project note without new facts.")
    await stack.run(job)
    assert len(calls) == 2
    assert (
        await stack.admin.fetchval(
            "select count(*) from app.memory_proposals where session_id=$1",
            log.sid,
        )
        == 4
    )
    assert (
        await stack.admin.fetchval(
            "select status from app.memory_proposals where id=$1",
            agent["id"],
        )
        == "rejected"
    )


@pytest.mark.stack
async def test_shared_workspace_only_reviews_eligible_owners_evidence(stack, monkeypatch) -> None:
    workspace, _, log, _ = await meeting(stack, transcript=False)
    author, coworker = await stack.new_user(), await stack.new_user()
    await stack.admin.executemany(
        "insert into app.workspace_memberships(workspace_id,account_id,role)"
        " values($1,$2,'editor')",
        [(workspace, author), (workspace, coworker)],
    )
    await stack.admin.execute(
        "update app.sessions set created_by_account_id=$2 where id=$1",
        log.sid,
        author,
    )
    await stack.run(log.ended_job())
    job = next(
        m
        for m in stack.jobs.sent
        if m["type"] == "session.project_evidence"
        and m["payload"] == {"account_id": str(author), "session_id": str(log.sid)}
    )
    text = "The scan service accepts XML input."
    ref = await archive(stack, workspace, author, log.sid, text)
    await archive(stack, workspace, coworker, log.sid, "Coworker's own private evidence.")
    calls = []

    async def complete(_router, _route, req):
        calls.append(req.content)
        assert "Coworker's own" not in req.content
        return {"proposals": [suggest("Scanner", text, ref, text)]}

    monkeypatch.setattr(worker, "complete_json", complete)
    await stack.run({**job, "payload": {**job["payload"], "account_id": str(coworker)}})
    assert not calls
    await stack.run(job)
    assert len(calls) == 1
    async with user_tx(stack.ctx.pool, workspace, actor_account_id=coworker) as conn:
        assert not await conn.fetchval(
            "select exists(select from app.memory_proposals where session_id=$1)",
            log.sid,
        )
    async with user_tx(stack.ctx.pool, workspace, actor_account_id=author) as conn:
        row = await conn.fetchrow("select * from app.memory_proposals where session_id=$1", log.sid)
        assert row is not None
        assert (await project_chat.proposal_payload(stack.ctx.crypto, conn, row))["summary"] == text
    await archive(stack, workspace, author, log.sid, "Another report.")
    await stack.admin.execute(
        "update app.sessions set private_context_account_id=$2 where id=$1",
        log.sid,
        author,
    )
    await stack.run(job)
    assert len(calls) == 1


@pytest.mark.stack
async def test_missing_end_preference_leaves_meeting_ineligible_for_knowledge(stack) -> None:
    uid, eid = await stack.new_user(), uuid4()
    await stack.admin.execute(
        "insert into app.employers(id,user_id,name,title) values ($1,$2,'Co','Engineer')",
        eid,
        uid,
    )
    log = GatewayLog(stack, uid, mode="meeting", employer_id=eid)
    await log.start()
    upto = await log.segment("We switched the report format.", 1000, "me")
    await stack.run(log.flush_job(upto))
    await stack.ctx.valkey.hset(keys.sess_state(log.sid), mapping={"summarize": "0"})
    await log.end(15)
    await stack.ctx.valkey.delete(keys.sess_state(log.sid))

    await stack.run(log.ended_job())
    row = await stack.admin.fetchrow(
        "select ended_at,project_evidence_allowed,project_evidence_processed"
        " from app.sessions where id=$1",
        log.sid,
    )
    assert row is not None
    assert row["ended_at"] is not None
    assert row["project_evidence_allowed"] is None
    assert row["project_evidence_processed"] == -1
    queued = {m["type"] for m in stack.jobs.sent if m["payload"].get("session_id") == str(log.sid)}
    assert "session.postcall" in queued
    assert "session.project_evidence" not in queued
    assert (
        await stack.admin.fetchval(
            "select count(*) from app.transcript_segments where session_id=$1",
            log.sid,
        )
        == 1
    )
    # A redelivery after a cache restoration still cannot opt the finalized meeting in.
    await stack.ctx.valkey.hset(keys.sess_state(log.sid), mapping={"user_id": str(uid)})
    await stack.run(log.ended_job())
    assert (
        await stack.admin.fetchval(
            "select project_evidence_allowed from app.sessions where id=$1",
            log.sid,
        )
        is None
    )


@pytest.mark.stack
async def test_durable_skip_and_changed_archive_during_model_call(stack, monkeypatch) -> None:
    _, _, skipped, _ = await meeting(stack, skip=True)
    assert not any(
        m["type"] == "session.project_evidence" and m["payload"]["session_id"] == str(skipped.sid)
        for m in stack.jobs.sent
    )
    await stack.ctx.valkey.hdel(keys.sess_state(skipped.sid), "summarize")
    await stack.run(skipped.ended_job())
    assert (
        await stack.admin.fetchval(
            "select project_evidence_allowed from app.sessions where id=$1",
            skipped.sid,
        )
        is False
    )

    uid, _, log, _ = await meeting(stack, transcript=False)
    job = evidence_job(stack, log.sid)
    text = "A late report says the worker processes CSV."
    ref = await archive(stack, uid, uid, log.sid, text)
    calls = []

    async def complete(_router, _route, req):
        assert "switched our reports" not in str(req.content)
        assert "Typed by you" not in str(req.content)
        calls.append(req.content)
        if len(calls) == 1:
            await archive(stack, uid, uid, log.sid, "Another delayed reply.")
        return {"proposals": [suggest("Reader", text, ref, text)]}

    monkeypatch.setattr(worker, "complete_json", complete)
    await stack.run(
        {**job, "payload": {**job["payload"], "account_id": str(await stack.new_user())}}
    )
    assert not calls
    await stack.run(job)
    assert not await stack.admin.fetchval(
        "select exists(select from app.memory_proposals where session_id=$1)",
        log.sid,
    )
    await stack.run(job)
    assert len(calls) == 2
    assert (
        await stack.admin.fetchval(
            "select count(*) from app.memory_proposals where session_id=$1",
            log.sid,
        )
        == 1
    )
