"""Session log jobs: flush, end, the user's audio, post-call outputs, and transcript consent.

`GatewayLog` writes `sess:{sid}:state` and `sess:{sid}:log` the way the gateway does
(copilot_gateway.session and answer: the same fields and entry kinds); tests/test_end_to_end.py
runs the real gateway instead.
"""

import json
from datetime import timedelta
from uuid import UUID

import pytest

from copilot_core import jobs, keys
from copilot_core.crypto import DecryptError, open_sealed, segment_row_id
from copilot_core.ids import uuid7
from copilot_core.storage import me_audio_key
from copilot_worker.sessionlog import answer_id, ensure_session
from copilot_worker.testing import STARTED, GatewayLog, Stack

pytestmark = pytest.mark.stack


async def test_legacy_pack_resolves_one_round_in_its_application(stack: Stack) -> None:
    uid = await stack.new_user()
    job, other, pack = uuid7(), uuid7(), uuid7()
    await stack.admin.executemany(
        "insert into app.applications(id,user_id,role,company,jd_text)"
        " values($1,$2,$3,'Sample','')",
        [(job, uid, "Planner"), (other, uid, "Designer")],
    )
    chosen = uuid7()
    for sid, application in ((chosen, job), (uuid7(), other)):
        await stack.admin.execute(
            "insert into app.interviews(id,user_id,job_id,round,starts_at,pack_id)"
            " values($1,$2,$3,'technical',now(),$4)", sid, uid, application, pack,
        )  # fmt: skip
    for selected, expected in ((None, None), (str(job), chosen)):
        session = uuid7()
        async with stack.ctx.user(uid) as conn:
            await ensure_session(
                conn,
                uid,
                session,
                {
                    "mode": "interview",
                    "started_at": STARTED.isoformat(),
                    "job_id": selected,
                    "pack_id": str(pack),
                },
            )
        row = await stack.admin.fetchrow(
            "select interview_id,interview_role from app.sessions where id=$1", session
        )
        assert row is not None
        assert tuple(row) == (expected, "Planner" if selected else None)


async def decrypt_all(stack: Stack, uid: UUID, sid: UUID) -> dict[str, list[str]]:
    """Every stored text of a session, decrypted through the worker's crypto (as the user)."""
    out: dict[str, list[str]] = {"segments": [], "questions": [], "answers": [], "outputs": []}
    async with stack.ctx.user(uid) as conn:
        for r in await conn.fetch(
            "select channel, seg_id, text_enc, key_version from app.transcript_segments"
            " where session_id = $1 order by start_ms",
            sid,
        ):
            row = segment_row_id(sid, r["channel"], r["seg_id"])
            text = await stack.ctx.crypto.decrypt(
                conn, uid, "transcript_segments", row, r["text_enc"], r["key_version"]
            )
            out["segments"].append(f"{r['channel']}: {text}")
        for r in await conn.fetch(
            "select id, text_enc, key_version from app.questions where session_id = $1", sid
        ):
            if r["text_enc"] is not None:
                text = await stack.ctx.crypto.decrypt(
                    conn, uid, "questions", str(r["id"]), r["text_enc"], r["key_version"]
                )
                out["questions"].append(text)
        for r in await conn.fetch(
            "select a.id, a.text_enc, a.key_version from app.answers a"
            " join app.questions q on q.id = a.question_id where q.session_id = $1",
            sid,
        ):
            if r["text_enc"] is not None:
                text = await stack.ctx.crypto.decrypt(
                    conn, uid, "answers", str(r["id"]), r["text_enc"], r["key_version"]
                )
                out["answers"].append(text)
        for r in await conn.fetch(
            "select id, kind, content_enc, key_version from app.session_outputs"
            " where session_id = $1 order by kind",
            sid,
        ):
            text = await stack.ctx.crypto.decrypt(
                conn, uid, "session_outputs", str(r["id"]), r["content_enc"], r["key_version"]
            )
            out["outputs"].append(f"{r['kind']}: {text}")
    return out


async def test_full_interview_log_to_postcall(stack: Stack) -> None:
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    await stack.ctx.valkey.hset(
        keys.sess_state(log.sid),
        mapping={"interview_role": "Analyst", "interview_company": "North"},
    )
    await log.segment("Tell me about a migration you led.", 1000, speaker_id=1)
    await log.segment("I'd like to hear about the rollout.", 3100, speaker_id=2)
    q1 = uuid7()
    # The fast pass of a speculative question finishes before the question is confirmed
    # and logged: its answer arrives first.
    early = await log.answer(q1, "fast", "- Moved the ledger live [n:aaaa]")
    upto = early
    await stack.run(log.flush_job(upto))
    identity = await stack.admin.fetchrow(
        "select interview_role,interview_company from app.sessions where id=$1", log.sid
    )
    assert identity is not None
    assert tuple(identity) == ("Analyst", "North")
    assert (
        await stack.admin.fetchval("select count(*) from app.answers where user_id = $1", uid) == 0
    )
    # The orphan answer stays in the stream for the next flush.
    remaining = await stack.ctx.valkey.xrange(keys.sess_log(log.sid))
    assert [r[0].decode() for r in remaining] == [early]

    await log.question(q1, "Tell me about a migration you led.")
    await log.answer(q1, "deep", "Situation: the ledger was full...")
    upto = await log.add({"kind": "feedback", "question_id": str(q1), "rating": "up"})
    await stack.run(log.flush_job(upto))
    await stack.run(log.flush_job(upto))  # a replayed flush changes nothing
    answers = await stack.admin.fetch(
        "select id, pass, feedback, expanded, model, input_tokens, cost_usd from app.answers"
        " where question_id = $1 order by pass",
        q1,
    )
    assert [(a["pass"], a["feedback"], a["expanded"]) for a in answers] == [
        ("deep", "up", False),  # a deep pass that started on its own: not an expand
        ("fast", "up", False),
    ]
    assert {a["id"] for a in answers} == {answer_id(q1, "deep"), answer_id(q1, "fast")}
    assert {str(a["cost_usd"]) for a in answers} == {"0.000800"}  # priced by the gateway
    assert await stack.ctx.valkey.xlen(keys.sess_log(log.sid)) == 0  # trimmed after commit

    # The user's own words, transcribed live by the gateway, arrive in the log like the
    # other side's.
    await log.segment(
        "Sure. At Acme I led the move of our payments ledger from MySQL to PostgreSQL with dual"
        " writes and a shadow read path.", 4000, channel="me",
    )  # fmt: skip
    await log.segment(
        "I'd put an idempotency key on every payout request and keep a state machine per"
        " payout.", 30000, channel="me",
    )  # fmt: skip
    await log.end(seconds=605)
    await stack.run(log.ended_job())
    session = await stack.admin.fetchrow(
        "select mode, ended_at, billed_seconds, store_transcript from app.sessions where id = $1",
        log.sid,
    )
    assert session is not None
    assert session["billed_seconds"] == 605
    assert session["ended_at"] == STARTED + timedelta(seconds=605)
    # Post-call work starts at once: the user's words came live, nothing waits for audio.
    assert stack.take("me_audio.transcribe") == []
    assert await stack.ctx.valkey.ttl(keys.sess_log(log.sid)) > 0  # kept 1 h after the flush
    [postcall] = stack.take("session.postcall")
    assert postcall["idempotency_key"] == f"session.postcall:{log.sid}"
    await stack.run(postcall)

    texts = await decrypt_all(stack, uid, log.sid)
    assert texts["segments"][0] == "them: Tell me about a migration you led."
    assert sum(s.startswith("me: ") for s in texts["segments"]) == 2
    assert texts["questions"] == ["Tell me about a migration you led."]
    assert sorted(texts["answers"]) == [
        "- Moved the ledger live [n:aaaa]",
        "Situation: the ledger was full...",
    ]
    kinds = [o.split(":", 1)[0] for o in texts["outputs"]]
    assert kinds == ["feedback", "summary"]
    ready = await stack.admin.fetchval(
        "select outputs_ready_at from app.sessions where id = $1", log.sid
    )
    assert ready is not None
    # The post-call prompt got the transcript and the session log as data blocks.
    job, body = stack.claude.requests[-1]
    assert job == "postcall_interview"
    assert "email" not in body["system"][0]["text"].lower()
    schema = body["output_config"]["format"]["schema"]
    assert "follow_up_email" not in schema["properties"]
    assert schema["additionalProperties"] is False
    content = body["messages"][0]["content"]
    assert "<transcript>" in content
    assert "<session_log>" in content
    assert "Speaker 1: Tell me about a migration you led." in content
    assert "Speaker 2: I'd like to hear about the rollout." in content
    assert "me: Sure. At Acme" in content

    # Post-call again (a retried job) replaces the outputs instead of adding to them.
    await stack.run(postcall)
    count = await stack.admin.fetchval(
        "select count(*) from app.session_outputs where session_id = $1", log.sid
    )
    assert count == 2


async def test_a_deep_answer_started_by_expand_is_marked(stack: Stack) -> None:
    # The gateway says so in the answer entry (every type gets a deep pass on its own now, so
    # the question type no longer tells).
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    q = uuid7()
    await log.question(q, "What is your favorite database?", qtype="other")
    await log.add({"kind": "expand", "question_id": str(q)})
    upto = await log.answer(q, "deep", "PostgreSQL, because...", expanded=True)
    await stack.run(log.flush_job(upto))
    expanded = await stack.admin.fetchval(
        "select expanded from app.answers where question_id = $1 and pass = 'deep'", q
    )
    assert expanded is True


async def test_late_latency_is_merged_into_the_answer(stack: Stack) -> None:
    # The client's first word (latency.report) and a speculative question's confirmation can
    # come after the answer was logged; the flush merges them into answers.latency_ms, also
    # across flushes, and a report whose answer is not written yet waits for it.
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    q = uuid7()
    await log.question(q, "How did you scale the ledger?")
    upto = await log.answer(q, "fast", "- Sharded it")
    await stack.run(log.flush_job(upto))
    report = {"kind": "latency_report", "question_id": str(q), "pass": "fast",
              "client_first_word_ms": 1240, "client_anchor": "speech_end",
              "turn_end_ms": 410, "final_ms": 380, "text": "never stored"}  # fmt: skip
    await log.add(report)
    q2 = uuid7()
    early = await log.add({**report, "question_id": str(q2), "client_first_word_ms": 900})
    await stack.run(log.flush_job(early))
    await log.question(q2, "And then?")
    upto = await log.answer(q2, "fast", "- More")
    await stack.run(log.flush_job(upto))
    rows = {
        r["question_id"]: json.loads(r["latency_ms"])  # the admin connection has no codec
        for r in await stack.admin.fetch(
            "select question_id, latency_ms from app.answers where pass = 'fast'"
            " and question_id = any($1::uuid[])",
            [q, q2],
        )
    }
    assert rows[q] == {
        "first_token_ms": 420, "total_ms": 900, "client_first_word_ms": 1240,
        "client_anchor": "speech_end", "turn_end_ms": 410, "final_ms": 380,
    }  # fmt: skip
    assert rows[q2]["client_first_word_ms"] == 900


async def test_without_transcript_consent_no_text_is_stored(stack: Stack) -> None:
    uid = await stack.new_user()
    log = GatewayLog(stack, uid, store_transcript=False)
    await log.start()
    # A gateway bug that leaked text into the log must still not reach Aurora.
    await log.segment("Private words from the other side", 1000, speaker_id=1)
    q = uuid7()
    await log.question(q, "A question in their words?")
    upto = await log.answer(q, "fast", "- an answer")
    await stack.run(log.flush_job(upto))
    await log.end(seconds=120)
    await stack.run(log.ended_job())
    [postcall] = stack.take("session.postcall")
    claude_calls = len(stack.claude.requests)
    await stack.run(postcall)
    assert len(stack.claude.requests) == claude_calls  # no transcript, no model call

    assert (
        await stack.admin.fetchval(
            "select count(*) from app.transcript_segments where session_id = $1", log.sid
        )
        == 0
    )
    q_row = await stack.admin.fetchrow(
        "select text_enc, key_version, type from app.questions where id = $1", q
    )
    assert q_row is not None
    assert (q_row["text_enc"], q_row["key_version"], q_row["type"]) == (None, None, "behavioral")
    a_row = await stack.admin.fetchrow(
        "select text_enc, input_tokens, latency_ms from app.answers where question_id = $1", q
    )
    assert a_row is not None
    assert a_row["text_enc"] is None
    assert a_row["input_tokens"] == 4200  # the metadata stays
    me_status = await stack.admin.fetchval(
        "select me_audio_status from app.sessions where id = $1", log.sid
    )
    assert me_status == "live"
    texts = await decrypt_all(stack, uid, log.sid)
    assert texts["segments"] == texts["questions"] == texts["answers"] == []
    [summary] = texts["outputs"]
    assert summary.startswith("summary: Interview of about 2 minutes. 1 question detected")
    assert "Private" not in summary


async def test_ciphertext_is_bound_to_row_and_user(stack: Stack) -> None:
    uid, other = await stack.new_user(), await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    upto = await log.segment("Secret plan for the migration", 0)
    await stack.run(log.flush_job(upto))
    row = await stack.admin.fetchrow(
        "select text_enc, key_version from app.transcript_segments where session_id = $1", log.sid
    )
    assert row is not None
    assert b"Secret" not in row["text_enc"]
    row_id = segment_row_id(log.sid, "them", 0)
    async with stack.ctx.user(uid) as conn:
        dek = await stack.ctx.crypto.key(conn, uid, row["key_version"])
    assert open_sealed(dek, "transcript_segments", row_id, row["text_enc"]) == (
        "Secret plan for the migration"
    )
    # Another row id (copied ciphertext) does not open.
    with pytest.raises(DecryptError):
        open_sealed(dek, "transcript_segments", segment_row_id(log.sid, "them", 1), row["text_enc"])
    # The other user's key does not open it either.
    async with stack.ctx.user(other) as conn:
        _, other_dek = await stack.ctx.crypto.current_key(conn, other)
        with pytest.raises(DecryptError):
            open_sealed(other_dek, "transcript_segments", row_id, row["text_enc"])
        # And as the other user, the first user's data key is not even visible (RLS).
        assert (
            await conn.fetchval("select count(*) from app.user_keys where user_id = $1", uid) == 0
        )
    # The wrapped data key only unwraps for its own user.
    wrapped = await stack.admin.fetchval(
        "select encrypted_dek from app.user_keys where user_id = $1", uid
    )
    with pytest.raises(DecryptError):
        await stack.ctx.crypto.provider.decrypt_data_key(wrapped, other)


async def test_session_ended_without_any_flush_creates_the_row(stack: Stack) -> None:
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    await log.end(seconds=30)
    await stack.run(log.ended_job())
    await stack.run(log.ended_job())  # twice: still one row, same billing
    assert (
        await stack.admin.fetchval("select billed_seconds from app.sessions where id = $1", log.sid)
        == 30
    )


async def test_the_end_of_a_session_closes_its_guest_seats(stack: Stack) -> None:
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    await stack.run(log.flush_job(await log.add({"kind": "connected"})))
    seat_ids = [uuid7() for _ in range(3)]
    for seat_id, status in zip(seat_ids, ("admitted", "invited", "declined"), strict=True):
        guest = await stack.new_user("Blair")
        await stack.admin.execute(
            "insert into app.session_seats (id, user_id, session_id, host_account_id, guest_id,"
            " host_name, guest_name, guest_email, mode, status, expires_at)"
            " values ($1, $2, $3, $2, $4, 'A', 'B', 'b@x', 'interview', $5, now() + interval '1h')",
            seat_id, uid, log.sid, guest, status,
        )  # fmt: skip
    await log.end(seconds=30)
    await stack.run(log.ended_job())
    rows = await stack.admin.fetch(
        "select status, ended_at from app.session_seats where session_id = $1 order by id",
        log.sid,
    )
    assert [r["status"] for r in rows] == ["ended", "ended", "declined"]
    assert all(r["ended_at"] is not None for r in rows[:2])


async def test_a_session_ended_without_a_summary_is_ready_with_no_outputs(stack: Stack) -> None:
    """The user chose "keep the transcript only": no post-call job, the session is ready."""
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    await log.segment("Hello there", 0)
    await stack.ctx.valkey.hset(keys.sess_state(log.sid), mapping={"summarize": "0"})
    await log.end(seconds=60)
    stack.take("session.postcall")  # earlier tests' jobs
    await stack.run(log.ended_job())
    assert stack.take("session.postcall") == []
    row = await stack.admin.fetchrow(
        "select outputs_ready_at, billed_seconds from app.sessions where id = $1", log.sid
    )
    assert row is not None
    assert row["outputs_ready_at"] is not None
    assert row["billed_seconds"] == 60
    assert (
        await stack.admin.fetchval(
            "select count(*) from app.session_outputs where session_id = $1", log.sid
        )
        == 0
    )
    # The transcript is still kept.
    assert (
        await stack.admin.fetchval(
            "select count(*) from app.transcript_segments where session_id = $1", log.sid
        )
        == 1
    )


async def test_a_session_of_another_user_is_refused(stack: Stack) -> None:
    uid, intruder = await stack.new_user(), await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    upto = await log.segment("hello", 0)
    with pytest.raises(ValueError, match="another user"):
        await stack.run(jobs.envelope(
            "session.flush", f"session.flush:{log.sid}:x", intruder,
            {"session_id": str(log.sid), "upto_entry_id": upto},
        ))  # fmt: skip


async def test_a_legacy_transcribe_job_only_cleans_up(stack: Stack) -> None:
    """A me_audio.transcribe job an older gateway or API enqueued: the upload is deleted
    untranscribed and post-call work starts."""
    uid = await stack.new_user()
    log = GatewayLog(stack, uid)
    await log.start()
    await log.segment("Hello there", 0)
    await log.end(seconds=60)
    await stack.run(log.ended_job())
    stack.take("session.postcall")
    await stack.admin.execute(
        "update app.sessions set me_audio_status = 'uploaded' where id = $1", log.sid
    )
    await stack.ctx.store.put(me_audio_key(uid, log.sid), b"RIFF audio", "audio/wav")
    await stack.run(jobs.envelope(
        "me_audio.transcribe", f"me_audio.transcribe:{log.sid}", uid,
        {"session_id": str(log.sid)},
    ))  # fmt: skip
    assert await stack.ctx.store.head(me_audio_key(uid, log.sid)) is None
    status = await stack.admin.fetchval(
        "select me_audio_status from app.sessions where id = $1", log.sid
    )
    assert status == "none"
    # The same follow-on was already durably accepted by finalization; the legacy
    # cleanup cannot create a second operation or outbox delivery.
    assert stack.take("session.postcall") == []
    assert (
        await stack.admin.fetchval(
            "select count(*) from app.operations where idempotency_key=$1",
            f"session.postcall:{log.sid}",
        )
        == 1
    )


@pytest.mark.parametrize("store_transcript", [True, False])
async def test_live_language_changes_persist_after_first_flush(
    stack: Stack, store_transcript: bool
) -> None:
    uid = await stack.new_user()
    log = GatewayLog(stack, uid, store_transcript=store_transcript)
    await log.start()
    await stack.ctx.valkey.hset(keys.sess_state(log.sid), "spoken_language", "en")
    first = await log.segment("Original English evidence", 1000)
    await stack.run(log.flush_job(first))
    assert (
        await stack.admin.fetchval("select spoken_language from app.sessions where id=$1", log.sid)
        == "en"
    )

    await log.add({"kind": "language", "spoken_language": "es"})
    last = await log.add({"kind": "language", "spoken_language": "ja"})
    await stack.run(log.flush_job(last))
    await stack.run(log.flush_job(last))
    # Rejected or unknown language data cannot overwrite the accepted setting.
    bad = await log.add({"kind": "language", "spoken_language": "not-a-language"})
    await stack.run(log.flush_job(bad))
    assert (
        await stack.admin.fetchval("select spoken_language from app.sessions where id=$1", log.sid)
        == "ja"
    )
    await log.end(seconds=120)
    await stack.run(log.ended_job())
    [postcall] = stack.take("session.postcall")
    before = len(stack.claude.requests)
    await stack.run(postcall)
    if store_transcript:
        assert "Japanese" in json.dumps(stack.claude.requests[-1][1])
        assert (await decrypt_all(stack, uid, log.sid))["segments"] == [
            "them: Original English evidence"
        ]
    else:
        assert len(stack.claude.requests) == before
        assert (await decrypt_all(stack, uid, log.sid))["segments"] == []
