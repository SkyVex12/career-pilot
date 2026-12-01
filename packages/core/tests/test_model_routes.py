from contextlib import asynccontextmanager
from typing import cast
from unittest.mock import AsyncMock
from uuid import uuid4

import asyncpg
import pytest
from pydantic import ValidationError

from copilot_core.config import CoreSettings
from copilot_core.model_routes import (
    ModelRoutePolicy,
    ModelRouteUpdate,
    RouteState,
    apply_model_routes,
    describe_routes,
)
from copilot_core.providers import openai_params


@pytest.mark.parametrize(
    "invalid",
    [
        {"overrides": {"typo": "terra-fast"}},
        {"overrides": {"deep": "arbitrary-model"}},
        {"expected_revision": True},
        {"expected_revision": -1},
        {"reason": "  "},
        {"reason": "x" * 501},
        {"actor": "supplied-by-browser"},
    ],
)
def test_rejects_invalid_edits(invalid):
    payload = {
        "expected_revision": 0,
        "reason": "Restore previous profile",
        "request_id": uuid4(),
        "overrides": {},
    }
    with pytest.raises(ValidationError):
        ModelRouteUpdate(**(payload | invalid))


def test_new_snapshots_preserve_base_and_separate_speed_from_model():
    base = CoreSettings(openai_pack_model="gpt-6.1-terra", openai_job_model="gpt-6-luna")
    assert apply_model_routes(base, {}) is base
    new = apply_model_routes(base, {"pack": "terra-standard", "job": "sol-ultrafast"})
    assert openai_params(base, "pack") == {"reasoning": {"effort": "none"}, "service_tier": "fast"}
    assert openai_params(new, "pack") == {
        "reasoning": {"effort": "none"},
        "service_tier": "default",
    }
    assert new.openai_route("job") == ("gpt-6.2-sol", "low")
    assert openai_params(new, "job")["service_tier"] == "ultrafast"
    assert base.openai_route("job")[0] == "gpt-6-luna"


def test_describe_uses_published_defaults_and_live_parent_override():
    base = CoreSettings(
        model_route_deployment={
            "models": {
                "deep": "gpt-6.1-terra",
                "fast": "unknown-deployment",
                "detector": "gpt-6-luna",
            },
            "reasoning": {"detector": "none"},
            "profiles": {"expert": "terra-fast"},
            "inherits": {"screen_code": "deep", "summary": "detector"},
        }
    )
    state = RouteState(revision=7, overrides={"deep": "sol-ultrafast"})
    view = describe_routes(state, base)
    defaults = {route["id"]: route["default_profile"] for route in view["routes"]}
    assert (view["revision"], view["overrides"]) == (7, {"deep": "sol-ultrafast"})
    parents = {route["id"]: route["inherits_from"] for route in view["routes"]}
    assert (parents["screen_code"], parents["summary"], parents["deep"]) == (
        "deep",
        "detector",
        None,
    )
    assert defaults["screen_code"] == "sol-ultrafast"
    assert defaults["deep"] == defaults["expert"] == "terra-fast"
    assert defaults["detector"] == defaults["summary"] == "luna-standard"
    assert defaults["fast"] is None
    assert {p["id"] for p in view["profiles"]} >= {"sol-ultrafast", "terra-fast", "terra-standard"}


async def test_policy_refresh_reset_and_transient_unavailability():
    class Pool:
        def __init__(self):
            self.conn = AsyncMock()

        @asynccontextmanager
        async def acquire(self):
            yield self.conn

    pool = Pool()
    base = CoreSettings(openai_deep_model="gpt-6-luna")
    policy = ModelRoutePolicy()
    pool.conn.fetchrow.side_effect = [
        {"revision": 1, "overrides": {"deep": "terra-fast"}},
        {"revision": 2, "overrides": {}},
        {"revision": 3, "overrides": {"deep": "sol-ultrafast"}},
        OSError("database unavailable"),
    ]
    db_pool = cast(asyncpg.Pool, pool)
    original = await policy.settings_for(base, db_pool)
    assert await policy.settings_for(base, db_pool) is base
    assert (await policy.settings_for(base, db_pool)).openai_deep_model == "gpt-6.2-sol"
    assert (await policy.settings_for(base, db_pool)).openai_deep_model == "gpt-6.2-sol"
    assert original.openai_deep_model == "gpt-6.1-terra"
