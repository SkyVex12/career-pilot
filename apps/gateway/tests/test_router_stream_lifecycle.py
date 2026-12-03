from copilot_gateway.config import Settings
from copilot_gateway.router import build_router


def test_gateway_router_bounds_legacy_stream_stalls() -> None:
    settings = Settings.model_construct(
        answer_architecture="legacy_dual", adaptive_stream_idle_timeout_s=0.125
    )
    assert build_router(settings, providers=[]).stream_idle_timeout_s == 0.125


def test_gateway_router_uses_existing_default_idle_budget() -> None:
    settings = Settings.model_construct()
    assert build_router(settings, providers=[]).stream_idle_timeout_s == 30.0
