"""The whole conversation, live, through a real server with scripted STT and models: the user's
own words from the mic stream, echo, consent, the conversation in the prompts, the automatic
deep pass and its cancellation, and resume. No network, no stack."""

import asyncio
import json
from dataclasses import replace
from typing import Any

import pytest

from copilot_core import keys, prompts
from copilot_core.llm import LLMRequest
from copilot_gateway.stt import SpeakerRun, STTResult
from copilot_gateway.testing import (
    GatewayServer,
    ProtocolClient,
    Reply,
    ScriptedProvider,
    TextSTT,
    default_reply,
)


async def session_log(env: Any, sid: str) -> list[dict[str, Any]]:
    raw = await env.client().xrange(keys.sess_log(sid))
    return [json.loads(f[b"e"]) for _, f in raw]


def requests_for(provider: ScriptedProvider, job: str) -> list[LLMRequest]:
    return [req for j, req in provider.requests if j == job]


def finals(c: ProtocolClient, channel: str) -> list[dict[str, Any]]:
    return [m for m in c.of_type("transcript.final") if m["channel"] == channel]


@pytest.mark.parametrize("retain", [True, False])
async def test_remote_speaker_changes_flow_from_recognition_to_the_live_call(env, retain):
    env.stt.quiet = True
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start(consent={"store_transcript": retain})
        session = next(iter(gw.manager.sessions.values()))
        stt = session.stt
        assert stt is not None
        assert await stt.await_ready(3)
        assert isinstance(stt.stream, TextSTT)
        await stt.send(bytes(16_000), 1000)  # 500 ms of remote audio at 1 s into the call
        result = STTResult(
            "Ready? Yes. Here. Good.",
            False,
            0,
            500,
            speaker_runs=(
                SpeakerRun(7, "Ready?", 0, 100),
                SpeakerRun(3, " Yes.", 150, 250),
                SpeakerRun(9, " Here.", 275, 350),
                SpeakerRun(7, " Good.", 400, 500),
            ),
        )
        stt.stream.queue.put_nowait(result)
        partial = await c.wait_type("transcript.partial", text=result.text)
        assert partial["seg_id"] == 0
        assert "speaker_id" not in partial
        assert partial["speaker_runs"] == [
            {"text": "Ready?", "speaker_id": 1},
            {"text": " Yes.", "speaker_id": 2},
            {"text": " Here.", "speaker_id": 3},
            {"text": " Good.", "speaker_id": 1},
        ]
        stt.stream.queue.put_nowait(replace(result, is_final=True))
        await c.wait_type("transcript.final", seg_id=3)
        rows = finals(c, "them")
        assert [
            (r["seg_id"], r["speaker_id"], r["text"], r["start_ms"], r["end_ms"]) for r in rows
        ] == [
            (0, 1, "Ready?", 1000, 1100),
            (1, 2, "Yes.", 1150, 1250),
            (2, 3, "Here.", 1275, 1350),
            (3, 1, "Good.", 1400, 1500),
        ]
        assert session.turns.finals == [result.text]
        assert "Them (Speaker 3): Here." in session.conv.recent()
        shared = [m for m in session.seatdesk.fold.messages() if m["type"] == "transcript.final"]
        assert shared == rows
        await c.send({"type": "session.end"})
        await c.closed()
    stored = [e for e in await session_log(env, c.session_id) if e["kind"] == "segment"]
    assert [e["speaker_id"] for e in stored] == ([1, 2, 3, 1] if retain else [])


async def test_recognition_ids_start_a_new_group_after_gateway_resume(env):
    result = STTResult("Yes.", False, 0, 100, speaker_runs=(SpeakerRun(0, "Yes.", 0, 100),))
    async with GatewayServer(env.services()) as first:
        c = ProtocolClient(first.url)
        await c.start()
        session = next(iter(first.manager.sessions.values()))
        stt = session.stt
        assert stt is not None
        assert await stt.await_ready(3)
        assert isinstance(stt.stream, TextSTT)
        stt.stream.queue.put_nowait(result)
        await c.wait_type("transcript.partial", speaker_id=1)
        # An interim can be withdrawn. Its number still belongs to the first socket.
        stt.stream.queue.put_nowait(STTResult("", True, 0, 100))
        await c.wait_type("transcript.partial", text="", seg_id=0)
        assert await session.writer.drain(3)
        await c.drop()
        await first.manager.shutdown()
    async with GatewayServer(env.services()) as second:
        c.url = second.url
        await c.resume()
        # Let the first host frame confirm the new session has attached.
        await c.say_me("Hello", capture_ms=500)
        await c.wait_type("transcript.final", channel="me", text="Hello")
        stt = next(iter(second.manager.sessions.values())).stt
        assert stt is not None
        assert await stt.await_ready(3)
        assert isinstance(stt.stream, TextSTT)
        stt.stream.queue.put_nowait(replace(result, is_final=True))
        row = await c.wait_type("transcript.final", channel="them")
        assert (row["seg_id"], row["speaker_id"]) == (0, 2)


async def test_ready_tells_the_client_to_send_mic_audio(env) -> None:
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        ready = await c.start()
        assert ready["me_audio"] is True
        assert "other" in ready["deep_auto_types"]
        assert "small_talk" not in ready["deep_auto_types"]
        await c.send({"type": "session.end"})
        await c.closed()
    async with GatewayServer(env.services(env.settings(me_stt=False, deep_pass_auto=False))) as gw:
        c = ProtocolClient(gw.url)
        ready = await c.start()
        assert ready["me_audio"] is False
        assert ready["deep_auto_types"] == []


async def test_the_users_words_are_transcribed_and_reach_both_passes(env) -> None:
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("How did you scale the ledger?", capture_ms=0)
        q1 = await c.wait_type("question.detected", speculative=False)
        await c.wait_type("answer.done", question_id=q1["question_id"], pass_="deep")
        await c.say_me("We sharded it by account", capture_ms=3000, end_ms=3500)
        mine = await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        assert mine["text"] == "We sharded it by account"
        assert "echo" not in mine
        await c.say("Why by account and not by region?", capture_ms=6000)
        q2 = await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["question_id"] != q1["question_id"]
            )
        )
        await c.wait_type("answer.done", question_id=q2["question_id"], pass_="deep")
        await c.send({"type": "session.end"})
        await c.closed()
    # The follow-up's detector, fast and deep requests all see what the user said.
    detector = requests_for(provider, "detector")[-1]
    fast = requests_for(provider, "fast")[-1]
    deep = requests_for(provider, "deep")[-1]
    for req in (detector, fast, deep):
        assert "Alex: We sharded it by account" in str(req.content)
        assert "Them: How did you scale the ledger?" in str(req.content)
    # Stored with consent, as a "me" segment.
    log = await session_log(env, c.session_id)
    me_segments = [e for e in log if e["kind"] == "segment" and e["channel"] == "me"]
    assert [e["text"] for e in me_segments] == ["We sharded it by account"]


async def test_the_users_words_are_not_stored_without_consent(env) -> None:
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start(consent={"store_transcript": False})
        await c.say_me("My salary today is ninety", capture_ms=1000, end_ms=1500)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        await c.send({"type": "session.end"})
        await c.closed()
    raw = [f[b"e"].decode() for _, f in await env.client().xrange(keys.sess_log(c.session_id))]
    assert not [e for e in raw if '"segment"' in e]
    assert "salary" not in "\n".join(raw)


async def test_the_other_sides_voice_in_the_mic_is_dropped_as_echo(env) -> None:
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        # The mic picks up the question while the other side asks it.
        await c.frame(0, 0b01, b"", 0)
        await c.say_me("Tell me about your design", capture_ms=50, end_ms=300)
        from copilot_gateway.testing import text_frame_audio

        await c.frame(0, 0, text_frame_audio("Tell me about your design"), 100)
        await c.frame(0, 0b10, b"", 400)
        echo = await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        assert echo["echo"] is True
        assert echo["text"] == ""
        session = next(iter(gw.manager.sessions.values()))
        assert all(ln.channel == "them" for ln in session.conv.lines)
        # Speech of the user's own, away from the other side's, is kept.
        await c.say_me("I would start with the data model", capture_ms=5000, end_ms=5600)
        kept = await c.wait(
            lambda m: m["type"] == "transcript.final" and m["channel"] == "me" and m["text"]
        )
        assert kept["text"] == "I would start with the data model"
        await c.send({"type": "session.end"})
        await c.closed()
    # No partial of the echo was shown: the other side was speaking.
    assert not [
        m for m in c.of_type("transcript.partial") if m["channel"] == "me" and "design" in m["text"]
    ]
    log = await session_log(env, c.session_id)
    assert [e["kind"] for e in log if e["kind"] == "echo"] == ["echo"]
    assert "Tell me" not in json.dumps([e for e in log if e["kind"] in ("echo", "segment")
                                        and e.get("channel", "me") == "me"])  # fmt: skip


async def test_an_older_client_without_mic_audio_still_shows_turns(env) -> None:
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.frame(1, 0b01, b"", 1000)
        await c.frame(1, 0b10, b"", 4500)
        await c.say("What would you change?", capture_ms=6000)
        await c.wait_type("answer.done", pass_="fast")
    assert not finals(c, "me")
    assert "(Alex spoke for 3 s)" in str(requests_for(provider, "fast")[-1].content)


async def test_deep_pass_starts_on_its_own_after_the_fast_pass(env) -> None:
    provider = ScriptedProvider("anthropic")
    order: list[str] = []

    def reply(job: str, req: Any) -> Reply:
        order.append(job)
        if job == "fast":
            return Reply(["- one\n", "- two\n"], chunk_delay_s=0.1)
        return default_reply(job, req)

    provider.reply = reply
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        # "other" (no longer only behavioral, technical, system design) gets a deep answer too.
        await c.send({"type": "question.force", "text": "Do you have questions for us?"})
        q = await c.wait_type("question.detected")
        assert q["question_type"] == "other"
        deep_done = await c.wait_type("answer.done", question_id=q["question_id"], pass_="deep")
    fast_done = next(
        m for m in c.of_type("answer.done") if m["pass"] == "fast"
    )  # the deep pass starts only after this
    first_deep = next(m for m in c.of_type("answer.delta") if m["pass"] == "deep")
    assert first_deep["seq"] > fast_done["seq"]
    assert deep_done["seq"] > fast_done["seq"]
    assert order.index("deep") > order.index("fast")
    assert not c.of_type("error")


async def test_off_the_deep_pass_waits_for_expand(env) -> None:
    async with GatewayServer(env.services(env.settings(deep_pass_auto=False))) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("How does the ledger work?")
        q = await c.wait_type("question.detected", speculative=False)
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="fast")
        await asyncio.sleep(0.3)
        assert not [m for m in c.of_type("answer.delta") if m["pass"] == "deep"]
        await c.send({"type": "answer.expand", "question_id": q["question_id"]})
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="deep")


async def test_a_newer_question_means_no_deep_tokens_for_the_old_one(env) -> None:
    provider = ScriptedProvider("anthropic")

    def slow_fast(job: str, req: Any) -> Reply:
        if job == "fast" and "ledger" in str(req.content).split("Question")[-1]:
            # Long enough (6 s) that the follow-up is confirmed while it still streams, however
            # the event loop schedules the turns.
            return Reply([f"- cue {i}\n" for i in range(60)], chunk_delay_s=0.1)
        return default_reply(job, req)

    provider.reply = slow_fast
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("How does the ledger work?", capture_ms=0)
        q1 = await c.wait_type("question.detected", speculative=False)
        await c.wait(
            lambda m: m["type"] == "answer.delta" and m["question_id"] == q1["question_id"]
        )
        # Confirmed while the first question's fast pass still streams; asked more than
        # continuation_gap_ms after it, so it is a question of its own.
        await c.say("What would you change?", capture_ms=8000)
        q2 = await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["question_id"] != q1["question_id"]
            )
        )
        err = await c.wait_type("answer.error", question_id=q1["question_id"])
        await c.wait_type("answer.done", question_id=q2["question_id"], pass_="deep")
        await asyncio.sleep(0.2)
    assert (err["pass"], err["code"]) == ("fast", "cancelled")
    # The first question's deep pass never started: one deep call, the second question's.
    assert [j for j, _ in provider.calls].count("deep") == 1
    assert not [
        m
        for m in c.messages
        if m["type"] in ("answer.delta", "answer.done")
        and m["question_id"] == q1["question_id"]
        and m["pass"] == "deep"
    ]


async def test_the_conversation_survives_a_resume_on_another_task(env) -> None:
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw1:
        c = ProtocolClient(gw1.url)
        await c.start()
        await c.say_me("I led the payments migration", capture_ms=1000, end_ms=1500)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        await asyncio.sleep(0.3)  # the state reaches Valkey
        await c.drop()
        await gw1.manager.shutdown()
    async with GatewayServer(env.services()) as gw2:
        c.url = gw2.url
        await c.resume()
        await asyncio.sleep(0.2)
        await c.send({"type": "question.force", "text": "What did that migration change?"})
        q = await c.wait_type("question.detected")
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="fast")
    assert "Alex: I led the payments migration" in str(requests_for(provider, "fast")[-1].content)


async def test_a_long_call_is_summarized_in_the_background(env) -> None:
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    settings = env.settings(
        conversation_budget_tokens=400,
        conversation_summary_tokens=100,
        conversation_answers_tokens=100,
        conversation_summary_chunk_tokens=60,
    )
    async with GatewayServer(env.services(settings)) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        for i in range(8):
            words = " ".join(f"point{i}x{k}" for k in range(12))
            await c.say_me(f"So {words}", capture_ms=i * 2000, end_ms=i * 2000 + 500)
            await c.wait(
                lambda m, i=i: m["type"] == "transcript.final" and f"point{i}x0" in m["text"]
            )
        session = next(iter(gw.manager.sessions.values()))
        await session.conv.wait_folded()
        calls = [j for j, _ in provider.calls].count("summary")
        assert 1 <= calls < 8  # in chunks, never per line
        await c.send({"type": "question.force", "text": "Anything else?"})
        await c.wait_type("answer.done", pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    fast = str(requests_for(provider, "fast")[-1].content)
    assert "<call_summary>\n- Earlier:" in fast
    assert "point0x0" not in fast.split("<transcript>")[-1]  # summarized, not verbatim
    log = await session_log(env, c.session_id)
    summaries = [e for e in log if e["kind"] == "summary"]
    assert len(summaries) == calls
    assert all("text" not in e and e["input_tokens"] > 0 for e in summaries)


async def test_a_standup_detector_is_told_when_the_user_last_spoke(env) -> None:
    # 2026-10-27: in a two-person standup the detector turned down "you're still on X, right?"
    # seconds after the user spoke, guessing that "Them" were several people talking among
    # themselves. It now gets the turn-taking as a fact.
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start(mode="standup")
        await c.say("Morning. Anything to raise before I share my screen?", capture_ms=0)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "them")
        await c.say_me("I finished the retry fix yesterday", capture_ms=3000, end_ms=3500)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        await c.say("So you're still on the label migration, right?", capture_ms=8000)
        await c.wait(lambda m: m["type"] == "transcript.final" and "migration" in m["text"])
        await asyncio.sleep(0.3)
        await c.send({"type": "session.end"})
        await c.closed()
    first, *_, last = requests_for(provider, "detector")
    assert "<turn_taking>\nAlex has not spoken yet.\n</turn_taking>" in str(first.content)
    assert "Alex last spoke less than 20 s ago." in str(last.content)
    assert "changed between Them and Alex once" in str(last.content)
    assert "may be one person or several" in last.system[0].text


async def test_a_summary_cut_off_at_its_cap_is_not_kept(env) -> None:
    # 2026-10-27: the 7th summary call ended at exactly its 500-token cap, so its newest
    # notes were probably cut off and stored that way.
    def reply(job: str, req: Any) -> Reply:
        if job == "summary":
            return Reply(["- Earlier: the first half of a summa"], stop_reason="max_tokens")
        return default_reply(job, req)

    provider = ScriptedProvider("anthropic", reply=reply)
    env.providers = [provider]
    settings = env.settings(
        conversation_budget_tokens=400,
        conversation_summary_tokens=100,
        conversation_answers_tokens=100,
        conversation_summary_chunk_tokens=60,
    )
    async with GatewayServer(env.services(settings)) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        for i in range(8):
            words = " ".join(f"point{i}x{k}" for k in range(12))
            await c.say_me(f"So {words}", capture_ms=i * 2000, end_ms=i * 2000 + 500)
            await c.wait(
                lambda m, i=i: m["type"] == "transcript.final" and f"point{i}x0" in m["text"]
            )
        session = next(iter(gw.manager.sessions.values()))
        await session.conv.wait_folded()
        assert [j for j, _ in provider.calls].count("summary") >= 1
        assert session.conv.summary == ""
        await c.send({"type": "session.end"})
        await c.closed()
    log = await session_log(env, c.session_id)
    assert {e["stop_reason"] for e in log if e["kind"] == "summary"} == {"max_tokens"}


# Following the user (2026-10-28, the user's call): once the user is answering, the answer
# follows them, whether or not a question was detected.


async def test_the_answer_follows_the_user_when_no_question_fired(env) -> None:
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        # A statement: the scripted detector says none, so nothing is shown.
        await c.say("So each client pod has one integrations engineer on it", capture_ms=0)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "them")
        await asyncio.sleep(0.6)
        assert c.of_type("question.detected") == []
        await c.say_me(
            "Right, at my last job I owned the CRM sync for four client accounts myself",
            capture_ms=3000, end_ms=6000,
        )  # fmt: skip
        q = await c.wait_type("question.detected", timeout=3.0)
        assert q["question_type"] == "other"  # "follow" on the gateway; the protocol has none
        assert q["text"] == "So each client pod has one integrations engineer on it"
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="fast")
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="deep")
        # One card per turn of the other side, however long the user keeps talking.
        await c.say_me(
            "and I wrote the field mappings and the retry jobs for every one of those accounts",
            capture_ms=6500, end_ms=9000,
        )  # fmt: skip
        await asyncio.sleep(0.6)
        assert len(c.of_type("question.detected")) == 1
    fast = requests_for(provider, "fast")[-1]
    content = str(fast.content)
    assert "Question (follow): So each client pod has one integrations engineer" in content
    assert "I owned the CRM sync for four client accounts" in content
    assert "type follow" in fast.system[0].text
    deep = requests_for(provider, "deep")[-1]
    assert "continue from where their lines in the transcript" in str(deep.content)


async def test_a_mhmm_from_the_other_side_does_not_start_a_second_follow_card(env) -> None:
    # 2026-10-30 standup: a teammate's "mhmm" between the user's lines counted as a new turn
    # of theirs, so the user's next words made a second card with the same text, twice.
    env.providers = [ScriptedProvider("anthropic")]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start(mode="standup")
        await c.say("We could keep the image size in the page settings instead", capture_ms=0)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "them")
        await asyncio.sleep(0.6)
        await c.say_me(
            "I think we can put the same options on the preview page with a short note",
            capture_ms=3000, end_ms=6000,
        )  # fmt: skip
        q = await c.wait_type("question.detected", timeout=3.0)
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="fast")
        # The listener's "mhmm" comes while the user is still talking, as on 2026-10-30.
        await c.say("Mhmm.", capture_ms=3050)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["text"] == "Mhmm.")
        session = next(iter(gw.manager.sessions.values()))
        if session.turns.task is not None:  # the "mhmm" turn is decided
            await asyncio.wait_for(asyncio.shield(session.turns.task), 5)
        await c.say_me(
            "and the scheduler would read that same saved setting for every export it sends",
            capture_ms=7000, end_ms=9500,
        )  # fmt: skip
        await c.wait(lambda m: m["type"] == "transcript.final" and "scheduler" in m["text"])
        await asyncio.sleep(0.6)
        assert len(c.of_type("question.detected")) == 1


def test_a_backchannel_is_not_a_turn() -> None:
    from copilot_gateway.turn import is_backchannel

    for text in ("Mhmm.", "Okay.", "Yeah, right.", "Cool. Okay."):
        assert is_backchannel(text), text
    for text in ("", "Design side.", "Did you check it?", "Okay, so the next one is the report."):
        assert not is_backchannel(text), text


async def test_no_follow_for_small_talk_or_a_goodbye(env) -> None:
    def reply(job: str, req: LLMRequest) -> Reply:
        utterance = str(req.content).split("<utterance>")[-1].split("</utterance>")[0]
        if job == "detector" and "how are you" in utterance.lower():
            return Reply([json.dumps({"answer": "small_talk"})])
        return default_reply(job, req)

    env.providers = [ScriptedProvider("anthropic", reply=reply)]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("Hi Alex, how are you doing today", capture_ms=0)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "them")
        await asyncio.sleep(0.6)
        await c.say_me(
            "Doing really well thanks, busy week with the migration work and two releases",
            capture_ms=2500, end_ms=5000,
        )  # fmt: skip
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        await c.say("Well it was great talking with you today", capture_ms=8000)
        await c.wait(lambda m: m["type"] == "transcript.final" and "great talking" in m["text"])
        await asyncio.sleep(0.6)
        await c.say_me(
            "Yeah thank you so much, it was great talking with you too, have a great day",
            capture_ms=11000, end_ms=13000,
        )  # fmt: skip
        await asyncio.sleep(1.0)
        detected = c.of_type("question.detected")
        assert len({message["question_id"] for message in detected}) == 1
        assert all(message["question_type"] == "small_talk" for message in detected)
        assert all(message["pass"] == "fast" for message in c.of_type("answer.done"))


async def test_no_follow_card_on_a_turn_that_was_answered(env) -> None:
    # 2026-10-29: 15 of 18 follow cards came on turns whose answer was already on screen, mostly
    # restating it, each with its own fast and deep pass. A turn is answered once.
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("How did you scale the ledger?", capture_ms=0)
        q1 = await c.wait_type("question.detected", speculative=False)
        await c.wait_type("answer.done", question_id=q1["question_id"], pass_="fast")
        await c.say_me(
            "We split the ledger by account and moved the reads onto replicas behind a cache",
            capture_ms=2000, end_ms=5000,
        )  # fmt: skip
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        await c.wait_type("answer.done", question_id=q1["question_id"], pass_="deep")
        await asyncio.sleep(0.6)
        ids = {m["question_id"] for m in c.of_type("question.detected")}
        assert ids == {q1["question_id"]}
    assert not any("Question (follow)" in str(r.content) for r in requests_for(provider, "fast"))


async def test_the_detailed_answer_follows_the_chosen_style_and_the_shown_cues(env) -> None:
    # The Session tab's choice: paragraph from the start, then bullets mid-call. The deep pass
    # sees the talking points already on screen, so it goes beyond them.
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start(answer_style="paragraph")
        await c.say("How did you scale the ledger?", capture_ms=0)
        q1 = await c.wait_type("question.detected", speculative=False)
        await c.wait_type("answer.done", question_id=q1["question_id"], pass_="deep")
        await c.send({"type": "answer_style.set", "answer_style": "bullets"})
        await c.say("What did you change in the payout service?", capture_ms=8000)
        q2 = await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["question_id"] != q1["question_id"]
            )
        )
        await c.wait_type("answer.done", question_id=q2["question_id"], pass_="deep")
        await c.send({"type": "session.end"})
        await c.closed()
    first, second = [str(r.content) for r in requests_for(provider, "deep")][:2]
    assert prompts.DEEP_STYLES["paragraph"] in first
    assert prompts.DEEP_STYLES["bullets"] not in first
    assert prompts.DEEP_STYLES["bullets"] in second
    assert prompts.DEEP_STYLES["paragraph"] not in second
    assert "<shown_cues>\n- Led the payments migration [n:3f2a]" in first
    log = await session_log(env, c.session_id)
    assert {"kind": "answer_style", "answer_style": "bullets"}.items() <= next(
        e for e in log if e["kind"] == "answer_style"
    ).items()


async def test_a_reply_gets_its_detailed_answer_without_a_tap(env) -> None:
    # 2026-10-28: the HubSpot question went in as a Respond, which was not an automatic deep
    # type, so the detailed answer waited behind "Get the detailed answer".
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        ready = await c.start()
        assert "respond" in ready["deep_auto_types"]
        assert "follow" not in ready["deep_auto_types"]  # the client knows no such type
        await c.say("Remember to send the numbers by Friday", capture_ms=0)
        await c.wait(lambda m: m["type"] == "transcript.final" and "Friday" in m["text"])
        await c.send({"type": "question.force", "kind": "respond"})
        q = await c.wait_type("question.detected")
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="deep")


async def test_distinct_questions_after_a_pause_are_answered_separately(env) -> None:
    # A close follow-up is a new question even if the user has not started answering yet.
    # The earlier question remains in conversation context instead of being asked again.
    provider = ScriptedProvider("anthropic")
    env.providers = [provider]
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("What would you use to deploy fifty services on AWS?", capture_ms=0)
        q1 = await c.wait_type("question.detected", speculative=False)
        await c.wait_type("answer.done", question_id=q1["question_id"], pass_="fast")
        await c.say("And how would you watch them, which tool is your favorite?", capture_ms=2000)
        q2 = await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["question_id"] != q1["question_id"]
            )
        )
        assert q2["text"] == "And how would you watch them, which tool is your favorite?"
        await c.wait_type("answer.done", question_id=q2["question_id"], pass_="deep")
        # Once the user answers, the next question stands on its own again.
        await c.say_me("I'd use ECS with one pipeline per service", capture_ms=4000, end_ms=6000)
        await c.wait(lambda m: m["type"] == "transcript.final" and m["channel"] == "me")
        await c.say("What about the database?", capture_ms=7000)
        q3 = await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["text"] == "What about the database?"
            )
        )
        # And so does one asked long after the last.
        await c.say("How do you like to review pull requests?", capture_ms=20000)
        await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["text"] == "How do you like to review pull requests?"
            )
        )
        assert q3["question_id"] != q2["question_id"]
    deep = [str(r.content) for r in requests_for(provider, "deep")]
    assert any("Question (technical): And how would you watch them" in d for d in deep)


# 2026-10-29: a session outlived its interview by an hour (the next call started 7.2 minutes
# later), and one computer sent no mic speech for two interviews without anyone noticing.


async def test_an_interview_ends_soon_after_the_goodbye(env) -> None:
    settings = env.settings(idle_end_after_close_s=0.6)
    async with GatewayServer(env.services(settings)) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("Great talking with you, have a wonderful afternoon. Bye bye", capture_ms=0)
        await c.wait(lambda m: m["type"] == "transcript.final" and "Bye" in m["text"])
        code = await c.closed(timeout=4.0)
        assert code == 1000
        session = gw.manager.sessions.get(c.session_id)
        assert session is None or session.ending


async def test_no_early_end_without_a_goodbye_or_outside_an_interview(env) -> None:
    settings = env.settings(idle_end_after_close_s=0.6)
    async with GatewayServer(env.services(settings)) as gw:
        talk = ProtocolClient(gw.url)
        await talk.start()
        await talk.say("Let me look at your resume for a moment", capture_ms=0)
        await talk.wait(lambda m: m["type"] == "transcript.final" and "resume" in m["text"])
        standup = ProtocolClient(gw.url, token="token-b")
        await standup.start(mode="standup")
        await standup.say("Thanks everyone, bye", capture_ms=0)
        await standup.wait(lambda m: m["type"] == "transcript.final" and "bye" in m["text"])
        await asyncio.sleep(1.6)
        assert talk.close_code is None
        assert standup.close_code is None


async def test_the_badge_says_when_the_mic_is_not_heard(env) -> None:
    settings = env.settings(mic_silent_warn_s=0.15)
    async with GatewayServer(env.services(settings)) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("So tell me about the payments platform you ran", capture_ms=0)
        await c.say("And what was the hardest part of it", capture_ms=3000)
        warn = await c.wait(lambda m: m["type"] == "status" and "microphone" in m["message"])
        assert (warn["component"], warn["state"]) == ("stt", "degraded")
        await c.say_me("The hardest part was the ledger cutover", capture_ms=6000, end_ms=7000)
        ok = await c.wait(lambda m: m["type"] == "status" and m["state"] == "ok"
                          and "microphone" in m["message"])  # fmt: skip
        assert ok["component"] == "stt"


async def test_the_end_line_counts_the_whole_call_across_a_resume(env, monkeypatch, caplog) -> None:
    # 2026-10-29: two deploys resumed live sessions on new gateway tasks, and their end lines
    # said 0 questions and 0 detector calls.
    import logging

    from copilot_gateway import session as session_mod

    monkeypatch.setattr(session_mod, "TOTALS_SAVE_S", 0.1)
    async with GatewayServer(env.services()) as gw1:
        c = ProtocolClient(gw1.url)
        await c.start()
        await c.send({"type": "question.force", "text": "What did you build?"})
        await c.wait_type("answer.done", pass_="fast")
        await asyncio.sleep(0.8)  # the totals reach the live state
        await c.drop()
        await gw1.manager.shutdown()
    caplog.set_level(logging.INFO, logger="copilot_gateway.session")
    async with GatewayServer(env.services()) as gw2:
        c.url = gw2.url
        await c.resume()
        await c.send({"type": "question.force", "text": "And what changed after?"})
        q = await c.wait(lambda m: m["type"] == "question.detected" and "after" in m["text"])
        await c.wait_type("answer.done", question_id=q["question_id"], pass_="fast")
        await c.send({"type": "session.end"})
        await c.closed()
    ended = [r.getMessage() for r in caplog.records if "session ended:" in r.getMessage()]
    assert ended
    assert "questions=2" in ended[-1]


async def test_a_question_after_a_forced_one_stands_on_its_own(env) -> None:
    # The hotkey answers what was heard: it is not the other side's question going on, so the
    # next spoken question is not joined to it (the client core's dropped-socket test).
    async with GatewayServer(env.services()) as gw:
        c = ProtocolClient(gw.url)
        await c.start()
        await c.say("Tell me about a time you scaled a system?", capture_ms=0)
        q1 = await c.wait_type("question.detected", speculative=False)
        await c.wait_type("answer.done", question_id=q1["question_id"], pass_="fast")
        await c.send({"type": "question.force"})
        q2 = await c.wait(
            lambda m: m["type"] == "question.detected" and m["question_id"] != q1["question_id"]
        )
        await c.wait_type("answer.done", question_id=q2["question_id"], pass_="fast")
        await c.say("What is a system you designed?", capture_ms=1500)
        await c.wait(
            lambda m: (
                m["type"] == "question.detected"
                and not m["speculative"]
                and m["text"] == "What is a system you designed?"
            )
        )
