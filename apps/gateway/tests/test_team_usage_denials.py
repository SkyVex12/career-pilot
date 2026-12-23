"""Wallet-specific interview denials without live services or a database."""

from unittest.mock import Mock

import asyncpg
import httpx2
import pytest

from copilot_gateway.ruby_usage import Billing, UsageDenied, UsageUnavailable

LIMIT = "Your team member spending limit has been reached for this billing period."
RENEWAL = "Renew the Team subscription to use team Rubies."
TEAM = {"workspace_id": "north", "actor_kind": "user"}
SPONSORED = {**TEAM, "sponsorship_id": "grant"}


@pytest.mark.parametrize(
    ("path", "source", "status", "detail", "message"),
    [
        ("reserve", TEAM, 402, LIMIT, "team spending limit"),
        ("reserve", TEAM, 402, "private detail", "No team interview time"),
        ("reserve", TEAM, 402, None, "No team interview time"),
        ("reserve", TEAM, 402, RENEWAL, "Team renewal required"),
        ("reserve", SPONSORED, 402, LIMIT, "No team interview time"),
        ("reserve", SPONSORED, 402, RENEWAL, "No team interview time"),
        ("reserve", {}, 402, LIMIT, "Ruby balance"),
        ("commit", TEAM, 402, LIMIT, "Ruby balance"),
        ("reserve", TEAM, 403, LIMIT, "Team billing access ended"),
        ("reserve", TEAM, 401, LIMIT, "temporarily unavailable"),
        ("reserve", {}, 403, LIMIT, "temporarily unavailable"),
    ],
)
async def test_reservation_denial_is_scoped(path, source, status, detail, message):
    calls = []

    def denied(request):
        calls.append(request)
        if detail is None:
            return httpx2.Response(status, text="private detail")
        return httpx2.Response(status, json={"detail": detail})

    billing = Billing(Mock(spec=asyncpg.Pool))
    async with httpx2.AsyncClient(
        base_url="https://hub.invalid/", transport=httpx2.MockTransport(denied)
    ) as client:
        billing.http = client
        with pytest.raises(UsageDenied, match=message) as refusal:
            await billing.call(path, body={"user_id": "member", **source})
    assert "private detail" not in str(refusal.value)
    assert isinstance(refusal.value, UsageUnavailable) == (message == "temporarily unavailable")
    assert len(calls) == 1
