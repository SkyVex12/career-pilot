from unittest.mock import AsyncMock, Mock

from copilot_core.model_routes import apply_model_routes
from copilot_worker.config import WorkerSettings
from copilot_worker.context import Ctx
from copilot_worker.llm import build_router


async def test_job_snapshots_keep_clients_and_durable_queue_across_policy_changes():
    base = WorkerSettings(
        env="test",
        openai_pack_model="gpt-6.1-terra",
        openai_extract_model="gpt-6.1-terra",
        openai_job_model="gpt-6.1-terra",
        openai_postcall_model="gpt-6.1-terra",
    )
    provider = Mock()
    provider.name = "openai"
    policy = Mock()
    policy.settings_for = AsyncMock(
        side_effect=[
            apply_model_routes(base, {"pack": "sol-ultrafast", "extract": "terra-standard"}),
            base,
        ]
    )
    ctx = Ctx(
        settings=base,
        pool=Mock(),
        system_pool=Mock(),
        valkey=Mock(),
        queue=Mock(),
        store=Mock(),
        crypto=Mock(),
        router=build_router(base, [provider]),
        model_policy=policy,
        model_providers=[provider],
    )
    first = await ctx.for_job()
    second = await ctx.for_job()
    assert second is ctx
    assert first.queue is ctx.queue
    assert first.dispatcher is ctx.dispatcher
    for job in ("pack", "worklog"):
        route = first.router.routes[job][0]
        assert route.provider is provider
        assert (route.model, route.params["service_tier"]) == ("gpt-6.2-sol", "ultrafast")
        assert second.router.routes[job][0].model == "gpt-6.1-terra"
    for job in ("extract", "knowledge"):
        assert first.router.routes[job][0].params["service_tier"] == "default"
    assert policy.settings_for.await_count == 2
    policy.settings_for.assert_awaited_with(base, ctx.pool)
