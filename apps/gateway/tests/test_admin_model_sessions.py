"""Administrator changes resolve once per live session, including a cross-task resume."""

import json
from unittest.mock import AsyncMock, Mock

import pytest

from copilot_core.model_routes import apply_model_routes
from copilot_gateway.router import build_routes
from copilot_gateway.testing import GatewayServer, ProtocolClient, ScriptedProvider


@pytest.mark.parametrize("initial", [{}, {"fast": "terra-standard"}])
async def test_new_session_picks_up_change_but_cross_task_resume_keeps_original(env, initial):
    provider = ScriptedProvider("openai")
    env.providers = [provider]
    profiles = dict(initial)
    policy = Mock()
    policy.settings_for = AsyncMock(
        side_effect=lambda base, pool: apply_model_routes(base, profiles)
    )
    settings = env.settings(
        openai_fast_model="gpt-6.1-terra",
        openai_fast_reasoning="none",
        openai_detector_model="test-detector",
        openai_deep_model="test-deep",
        answer_architecture="adaptive",
        adaptive_interview_grounding=False,
        openai_fast_service_tier="fast",
        llm_providers=["openai"],
    )
    first = env.services(settings, model_providers=[provider], model_policy=policy)
    second = env.services(settings, model_providers=[provider], model_policy=policy)
    async with GatewayServer(first) as a, GatewayServer(second) as b:
        client = ProtocolClient(a.url)
        await client.start()
        original = next(iter(a.manager.sessions.values()))
        assert json.loads(original.state_fields()["model_routes"]) == initial
        original_route = original.router.routes["fast"][0]
        assert original_route.provider is provider
        profiles["fast"] = "sol-ultrafast"

        await client.drop()
        client.url = b.url
        await client.resume()
        await client.send({"type": "question.force", "text": "How would you test this design?"})
        await client.wait_type("answer.done", pass_="fast")
        resumed = next(iter(b.manager.sessions.values()))
        assert resumed.router.routes["fast"][0] == original_route
        assert any(model == "gpt-6.1-terra" for _, model in provider.calls)
        policy.settings_for.assert_awaited_once_with(settings, None)

        fresh = ProtocolClient(b.url, token="token-b")
        await fresh.start()
        await fresh.send({"type": "question.force", "text": "How would you test this design?"})
        await fresh.wait_type("answer.done", pass_="fast")
        assert any(model == "gpt-6.2-sol" for _, model in provider.calls)
        assert original.router.routes["fast"][0] == original_route
        assert policy.settings_for.await_count == 2
        assert await second.for_session(restored={}) is second
        assert policy.settings_for.await_count == 2


def test_managed_tiers_apply_to_primary_retry_and_inherited_routes(env):
    base = env.settings(openai_summary_model=None, screen_code_model=None)
    settings = apply_model_routes(
        base,
        {
            "detector": "terra-standard",
            "fast": "sol-ultrafast",
            "deep": "sol-fast",
        },
    )
    routes = build_routes(settings, [ScriptedProvider("openai")])
    for jobs, tier in (
        (("detector", "summary"), "default"),
        (("fast", "screen", "deep_light"), "ultrafast"),
        (("deep", "screen_code"), "fast"),
    ):
        for job in jobs:
            assert [r.params["service_tier"] for r in routes[job]] == [tier, tier]


def test_deep_override_preserves_standalone_screen_model_with_omitted_effort(env):
    base = env.settings(
        openai_deep_model="custom-deep",
        openai_deep_reasoning=None,
        openai_detector_model="gpt-6.1-terra",
        openai_fast_model="gpt-6.1-terra",
        screen_code_model="custom-screen",
        screen_code_reasoning=None,
        openai_deep_service_tier="default",
        openai_deep_retry_tier="auto",
    )
    providers = [ScriptedProvider("openai")]
    original = build_routes(base, providers)["screen_code"]
    assert "reasoning" not in original[0].params
    settings = apply_model_routes(base, {"deep": "sol-ultrafast"})
    assert build_routes(settings, providers)["screen_code"] == original
    screen = apply_model_routes(base, {"deep": "sol-ultrafast", "screen_code": "terra-standard"})
    for route in build_routes(screen, providers)["screen_code"]:
        assert route.model == "gpt-6.1-terra"
        assert route.params["service_tier"] == "default"
