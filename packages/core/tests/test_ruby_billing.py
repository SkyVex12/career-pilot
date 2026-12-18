"""The wallet and gateway report readiness independently of customer traffic."""

import asyncio
from functools import partial
from types import SimpleNamespace

import httpx2
import pytest

from copilot_core import ruby_billing


@pytest.mark.parametrize("channel", ["wallet", "usage"])
async def test_connection_retries_and_handles_shutdown(monkeypatch, channel):
    waits: list[int] = []

    async def pause(delay: int):
        waits.append(delay)
        if len(waits) == 3:
            raise asyncio.CancelledError

    def receive(request):
        assert request.method == "POST"
        assert str(request.url) == f"https://hub.example/v1/xruby/billing/connections/{channel}"
        assert request.headers["Authorization"] == f"Bearer {channel}-test"
        if not waits:
            return httpx2.Response(503)
        if len(waits) == 1:
            return httpx2.Response(200, json={"channel": "other", "verified": True})
        return httpx2.Response(200, json={"channel": channel, "verified": True})

    monkeypatch.setattr(ruby_billing, "asyncio", SimpleNamespace(sleep=pause))
    monkeypatch.setattr(
        httpx2, "AsyncClient", partial(httpx2.AsyncClient, transport=httpx2.MockTransport(receive))
    )
    with pytest.raises(asyncio.CancelledError):
        await ruby_billing.report_connection("https://hub.example/", channel + "-test", channel)
    assert waits == [15, 15, 60]


async def test_connection_requires_configured_https_service():
    with pytest.raises(ValueError, match="Invalid CoRuby billing connection"):
        await ruby_billing.report_connection("http://hub.example", "fixture", "wallet")
    with pytest.raises(ValueError, match="Invalid CoRuby billing connection"):
        await ruby_billing.report_connection("https://hub.example", " ", "usage")
    with pytest.raises(ValueError, match="Invalid CoRuby billing connection"):
        await ruby_billing.report_connection("https://hub.example", "fixture", "other")
