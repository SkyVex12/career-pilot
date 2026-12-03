"""Provider cleanup must not delay winner delivery or outlive its owning stream."""

import asyncio
from collections.abc import AsyncGenerator, Mapping
from typing import Any

import pytest

from copilot_core.llm import (
    AttemptEvent,
    LLMChunk,
    LLMDone,
    LLMRequest,
    LLMUsage,
    ModelRouter,
    Route,
    StreamIdleTimeoutError,
)

REQUEST = LLMRequest(system=[], content="question", max_tokens=32)


class ClosingProvider:
    name = "closing"

    def __init__(self) -> None:
        self.closing = asyncio.Event()
        self.release = asyncio.Event()
        self.closed = False

    async def stream(
        self, model: str, req: LLMRequest, params: Mapping[str, Any]
    ) -> AsyncGenerator[LLMChunk]:
        try:
            await asyncio.Event().wait()
            yield "unused"
        finally:
            self.closing.set()
            await self.release.wait()
            self.closed = True


class TextProvider:
    name = "text"

    def __init__(self, *, stall: bool = False, failure: Exception | None = None) -> None:
        self.stall = stall
        self.failure = failure
        self.calls = 0
        self.closed = False

    async def stream(
        self, model: str, req: LLMRequest, params: Mapping[str, Any]
    ) -> AsyncGenerator[LLMChunk]:
        self.calls += 1
        try:
            yield "ready"
            if self.stall:
                await asyncio.Event().wait()
            if self.failure:
                raise self.failure
            yield LLMDone(LLMUsage(output_tokens=1), "end_turn")
        finally:
            self.closed = True


async def test_hedge_delivers_winner_before_losing_cleanup_and_joins_on_close() -> None:
    loser, winner = ClosingProvider(), TextProvider()
    router = ModelRouter(
        {"fast": [Route(loser, "slow"), Route(winner, "fast")]},
        first_token_timeout_s=2,
        hedge_after_s={"fast": 0.001},
    )
    stream = router.stream("fast", REQUEST)
    first = asyncio.create_task(anext(stream))
    closing = None
    try:
        await asyncio.wait_for(loser.closing.wait(), 1)
        assert await asyncio.wait_for(asyncio.shield(first), 0.2) == "ready"
        assert not loser.closed
        done = await asyncio.wait_for(anext(stream), 0.2)
        assert isinstance(done, LLMDone)
        assert not loser.closed
        closing = asyncio.create_task(stream.aclose())
        await asyncio.sleep(0)
        assert not closing.done(), "the stream must own its unfinished loser cleanup"
    finally:
        loser.release.set()
        await asyncio.gather(first, return_exceptions=True)
        if closing is not None:
            await closing
        else:
            await stream.aclose()
    assert loser.closed
    assert winner.closed


async def test_cancellation_joins_losing_cleanup_and_closes_winner() -> None:
    loser, winner = ClosingProvider(), TextProvider(stall=True)
    router = ModelRouter(
        {"fast": [Route(loser, "slow"), Route(winner, "fast")]},
        first_token_timeout_s=2,
        hedge_after_s={"fast": 0.001},
    )
    received = asyncio.Event()

    async def consume() -> None:
        async for _ in router.stream("fast", REQUEST):
            received.set()

    consumer = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(loser.closing.wait(), 1)
        await asyncio.wait_for(received.wait(), 0.2)
        consumer.cancel()
        await asyncio.sleep(0)
        assert not consumer.done()
    finally:
        loser.release.set()
        if not consumer.cancelling():
            consumer.cancel()
        await asyncio.gather(consumer, return_exceptions=True)
    assert loser.closed
    assert winner.closed


async def test_stream_idle_timeout_closes_provider_without_retry_after_text() -> None:
    stalled, fallback = TextProvider(stall=True), TextProvider()
    events: list[AttemptEvent] = []
    router = ModelRouter(
        {"fast": [Route(stalled, "primary"), Route(fallback, "fallback")]},
        first_token_timeout_s=1,
        stream_idle_timeout_s=0.01,
        on_attempt=events.append,
    )
    stream = router.stream("fast", REQUEST)
    assert await anext(stream) == "ready"
    with pytest.raises(StreamIdleTimeoutError):
        await asyncio.wait_for(anext(stream), 1)
    assert stalled.closed
    assert fallback.calls == 0
    assert events[-1].status == "failed"
    assert events[-1].stage == "stream"
    assert events[-1].error_category == "stream_idle_timeout"


async def test_provider_timeout_is_not_misclassified_as_router_idle_timeout() -> None:
    provider = TextProvider(failure=TimeoutError("upstream timeout"))
    events: list[AttemptEvent] = []
    router = ModelRouter(
        {"fast": [Route(provider, "primary")]},
        first_token_timeout_s=1,
        stream_idle_timeout_s=0.1,
        on_attempt=events.append,
    )
    stream = router.stream("fast", REQUEST)
    assert await anext(stream) == "ready"
    with pytest.raises(TimeoutError, match="upstream timeout") as failed:
        await anext(stream)
    assert type(failed.value) is TimeoutError
    assert events[-1].error_category == "provider_timeout"


def test_core_idle_timeout_is_opt_in() -> None:
    assert ModelRouter({}, first_token_timeout_s=1).stream_idle_timeout_s is None


@pytest.mark.parametrize("timeout", [0, -1, float("inf"), float("-inf"), float("nan")])
def test_core_idle_timeout_must_be_finite_and_positive(timeout: float) -> None:
    with pytest.raises(ValueError, match="stream_idle_timeout_s"):
        ModelRouter({}, first_token_timeout_s=1, stream_idle_timeout_s=timeout)
