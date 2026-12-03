"""A completed turn decision may supply prompt wording without selecting a different route."""

import asyncio
from uuid import uuid4

import pytest

from copilot_gateway.detector import NAMED
from copilot_gateway.turn import Detection

from .test_adaptive_primary_retrieval import make_engine, question
from .test_turn_hidden_route_selection import QUESTION, Harness


async def test_read_only_type_follows_the_exact_current_owner_across_speech_end():
    env = Harness(speculative_start_ms=5000)
    try:
        env.start()
        _, decision = await env.request()
        qid = env.host.held[0][0]
        ready = env.turns.ready_prompt_type
        assert ready(qid, QUESTION) is None
        decision.set_result(Detection("answer", "coding", depth="deep"))
        assert ready(qid, QUESTION) == "coding"
        assert ready(uuid4(), QUESTION) is None
        assert ready(qid, QUESTION.lower()) is None
        env.turns.on_speech_end()
        assert ready(qid, QUESTION) == "coding"
        await asyncio.sleep(0)
        assert ready(qid, QUESTION) == "coding"
        assert not env.host.shown
        assert len(env.host.calls) == len(env.host.held) == 1
        env.final(QUESTION + " Under different constraints?")
        assert ready(qid, QUESTION) is None
        assert ready(qid, QUESTION + " Under different constraints?") is None
        env.turns.cancel()
        assert ready(qid, QUESTION) is None
    finally:
        await env.close()


@pytest.mark.parametrize(
    "result", ["wait", "none", "duplicate", "error", "named_fallback", "exception", "cancelled"]
)
async def test_ineligible_or_failed_decision_supplies_no_prompt_type(result):
    env = Harness()
    try:
        env.start()
        _, decision = await env.request()
        qid = env.host.held[0][0]
        if result == "exception":
            decision.set_exception(RuntimeError("synthetic detector failure"))
        elif result == "cancelled":
            decision.cancel()
        elif result == "named_fallback":
            decision.set_result(NAMED)
        elif result == "error":
            decision.set_result(Detection("answer", "coding", error="unavailable"))
        else:
            decision.set_result(Detection(result, "coding"))
        assert env.turns.ready_prompt_type(qid, QUESTION) is None
    finally:
        await env.close()


async def test_prompt_only_type_respects_hidden_selection_rollback():
    env = Harness(early_route_selection=False)
    try:
        env.start()
        _, decision = await env.request()
        decision.set_result(Detection("answer", "coding"))
        assert env.turns.ready_prompt_type(env.host.held[0][0], QUESTION) is None
    finally:
        await env.close()


async def test_ready_type_changes_only_prompt_and_exact_repeat_cache_identity(settings_factory):
    cache = {}

    async def get(key):
        return cache.get(key)

    async def put(qhash, value):
        cache[qhash] = value

    async def generate(kind, *, after_freeze=None):
        frozen, release_cache = asyncio.Event(), asyncio.Event()

        async def lookup(qhash):
            if after_freeze is not None:
                await release_cache.wait()
            return await get(qhash)

        engine, provider, events, _, _, _ = make_engine(settings_factory())
        engine.host.qa_get, engine.host.qa_put = lookup, put
        q = question(
            "How should we implement a JavaScript function to count repeated values?", "other"
        )
        q.held, q.speculative, q.forced = True, True, False

        def ready(qid, text):
            assert (qid, text) == (q.qid, q.text)
            frozen.set()
            return kind

        engine.host.ready_prompt_type = ready
        engine.add(q)
        try:
            await asyncio.wait_for(frozen.wait(), 1)
            if after_freeze is not None:
                kind = after_freeze
                release_cache.set()
            assert not events
            assert q.qtype == "other"
            assert q.depth is None
            engine.release(q.qid)
            engine.confirm(q.qid, q.text, 0)
            await engine.wait_idle()
            await asyncio.gather(*engine._background)
            assert [name for name, _ in events].count("AnswerDone") == 1
            return provider.calls, provider.requests, engine.stats["cache_hits"]
        finally:
            await engine.shutdown(within_s=1)

    generic_calls, generic, misses = await generate(None)
    typed_calls, typed, typed_misses = await generate("coding")
    assert misses == typed_misses == 0
    assert typed_calls == generic_calls
    assert len(typed) == len(generic) == 1
    generic_req, typed_req = generic[0][1], typed[0][1]
    assert typed_req.max_tokens == generic_req.max_tokens == 1200
    assert typed_req.system == generic_req.system
    assert "Question (unclassified)" in generic_req.content
    assert "Question (coding)" in typed_req.content
    assert "implementation directly usable" in typed_req.content
    assert await generate("coding") == ([], [], 1)
    assert await generate(None) == ([], [], 1)
    assert await generate(None, after_freeze="coding") == ([], [], 1)


@pytest.mark.parametrize("exit_turn", ["cancel", "speech_start", "takeover"])
async def test_retiring_an_exact_decision_ends_prompt_eligibility_immediately(exit_turn):
    env = Harness(speculative_start_ms=5000)
    try:
        env.start()
        _, decision = await env.request()
        qid = env.host.held[0][0]
        env.turns.on_speech_end()
        await asyncio.sleep(0)
        decision.set_result(Detection("answer", "coding"))
        assert env.turns.ready_prompt_type(qid, QUESTION) == "coding"
        if exit_turn == "cancel":
            env.turns.cancel()
        elif exit_turn == "speech_start":
            env.turns.on_speech_start()
        else:
            assert env.turns.take_over() == (qid, QUESTION, decision)
        assert env.turns.ready_prompt_type(qid, QUESTION) is None
        assert not env.host.shown
    finally:
        await env.close()
