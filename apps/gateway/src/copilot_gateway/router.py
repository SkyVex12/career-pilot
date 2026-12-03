"""Model routes for the gateway's jobs (ARCHITECTURE.md, "Models and routing", "Failure modes").

Failure row "Bedrock throttling or errors": retry once through the `us.` cross-region profile,
then the direct Anthropic API. Generalised: the first configured provider gets two routes (the
primary model id, then its retry id), each later provider one. Any provider can be used
alone, so Stage 0 can start with only one set of credentials.

OpenAI routes take their model and reasoning effort per job from settings
(`COPILOT_OPENAI_<JOB>_MODEL`, `..._REASONING`); the Claude-only settings (between_tools
thinking, effort, `fallbacks: "default"`, Priority) never reach them.
The detector's, the fast pass's and the deep pass's second OpenAI route (the hedge and the
retry) runs on OpenAI's own Priority tier (`openai_detector_retry_tier`,
`openai_fast_retry_tier`, `openai_deep_retry_tier`), so a slow spell on the first does not
stall both. All three hedge (`detector_hedge_ms`, `fast_hedge_ms`, `deep_hedge_ms`): with no
first token by then, the second route starts alongside the first.
"""

from collections.abc import Sequence
from dataclasses import replace
from typing import Any, Literal

from copilot_core.llm import (
    AttemptHook,
    FallbackHook,
    LLMProvider,
    ModelRouter,
    Route,
)
from copilot_core.model_routes import PROFILES
from copilot_core.providers import make_providers, openai_generation_params
from copilot_gateway.config import Settings, fastest_deep_tier
from copilot_gateway.detector import DecisionsRoute

Family = Literal["haiku", "sonnet"]
# "summary" is the call's rolling summary (conversation memory): background, on the cheapest
# family, like the detector. "deep_light" is the detailed answer of a question that needs no
# expert reasoning (`deep_routing`): the fast pass's model and settings. "screen" and
# "screen_code" are coding mode's two passes (copilot_core.screen) on the fast and deep models:
# routes of their own because images make the first token slower (2026-11-18: 3 to 4.5 s on
# gpt-6-luna with one 1568 x 882 shot, past the fast pass's 3 s), so they get longer
# first-token timeouts and no hedge (a second request at 1.2 s would double every shot).
JOBS: dict[str, Family] = {
    "detector": "haiku", "fast": "haiku", "deep": "sonnet", "summary": "haiku",
    "deep_light": "haiku", "screen": "haiku", "screen_code": "sonnet",
}  # fmt: skip
# The job whose OpenAI model and reasoning a gateway job uses.
OPENAI_JOB = {"deep_light": "fast", "screen": "fast", "screen_code": "deep"}
SERVER_FALLBACK_BETA = "server-side-fallback-2026-07-01"


def _model_ids(settings: Settings, provider: str, job: str, family: Family) -> tuple[str, str]:
    if provider == "openai":
        if job == "adaptive_expert":
            expert = settings.adaptive_expert_route
            if expert is None:
                raise ValueError("The adaptive expert route is not configured")
            return expert.model, expert.model
        model, _ = settings.openai_route(OPENAI_JOB.get(job, job))
        if job == "screen_code" and settings.screen_code_model:
            model = settings.screen_code_model
        return model, model
    if provider == "bedrock":
        if family == "haiku":
            primary = settings.bedrock_haiku_model
            return primary, settings.bedrock_haiku_retry_model or primary
        primary = settings.bedrock_sonnet_model
        return primary, settings.bedrock_sonnet_retry_model or primary
    model = settings.haiku_model if family == "haiku" else settings.sonnet_model
    return model, model


def _managed_tier(settings: Settings, job: str) -> str | None:
    if job in ("screen", "deep_light"):
        job = "fast"
    elif job == "screen_code" and not settings.screen_code_model:
        job = "deep"
    elif job == "summary" and not settings.openai_summary_model:
        job = "detector"
    return settings.managed_openai_tiers.get(job)


def job_params(settings: Settings, provider: str, job: str) -> dict[str, Any]:
    if job == "adaptive_expert":
        expert = settings.adaptive_expert_route
        if expert is None:
            raise ValueError("The adaptive expert route is not configured")
        if provider == "openai":
            return openai_generation_params(settings, expert.reasoning, expert.service_tier)
        # Non-OpenAI fallback providers retain the existing deep-family policy.
        job = "deep"
    if provider == "openai":
        model, effort = settings.openai_route(OPENAI_JOB.get(job, job))
        tier = {
            "fast": settings.openai_fast_service_tier,
            "deep_light": settings.openai_fast_service_tier,
            "deep": settings.openai_deep_service_tier,
        }.get(job)
        if job == "screen_code":
            # Resolve the actual screen model; an explicit deep-tier override still wins.
            model = settings.screen_code_model or model
            tier = (
                settings.openai_deep_service_tier
                if "openai_deep_service_tier" in settings.model_fields_set
                else fastest_deep_tier(model)
            )
            if settings.screen_code_reasoning is not None:
                effort = settings.screen_code_reasoning
            elif settings.managed_screen_code_inherit_no_effort:
                effort = None
            elif settings.screen_code_model and fastest_deep_tier(model) == "fast":
                effort = "none"
        return openai_generation_params(settings, effort, _managed_tier(settings, job) or tier)
    params: dict[str, Any] = {}
    if job == "deep":
        # Sonnet 5.5 rejects thinking {type: "disabled"}; `between_tools` is its lowest
        # setting. Sonnet 5.5 has no Priority Tier, so the deep pass never sets service_tier.
        params["thinking"] = {"type": settings.deep_pass_thinking}
        params["output_config"] = {"effort": settings.deep_pass_effort}
        if provider == "anthropic":
            # Server-side refusal fallback; Claude API only (Bedrock: see build_routes).
            params["extra_headers"] = {"anthropic-beta": SERVER_FALLBACK_BETA}
            params["extra_body"] = {"fallbacks": "default"}
    if job == "fast" and provider == "anthropic":
        # Priority Tier is a direct-API flag for the Haiku fast pass only.
        params["service_tier"] = "auto" if settings.fast_pass_priority else "standard_only"
    return params


def _screen_primary(settings: Settings, route: Route) -> Route:
    """Use the vision model on the default primary route and retain the quick retry."""
    if (
        settings.screen_terra_fast
        and route.provider.name == "openai"
        and route.model == "gpt-6-luna"
        and "fast" not in settings.managed_openai_routes
    ):
        vision = PROFILES["terra-fast"]
        return replace(
            route,
            model=vision.model,
            params=openai_generation_params(settings, "none", vision.service_tier),
        )
    return route


def build_routes(settings: Settings, providers: Sequence[LLMProvider]) -> dict[str, list[Route]]:
    routes: dict[str, list[Route]] = {}
    retry_tiers = {
        "detector": settings.openai_detector_retry_tier,
        "fast": settings.openai_fast_retry_tier,
        "deep": settings.openai_deep_retry_tier,
        "deep_light": settings.openai_fast_retry_tier,
        "screen": settings.openai_fast_retry_tier,
        "screen_code": settings.openai_deep_retry_tier,
    }
    screen_timeouts = {
        "screen": settings.screen_first_token_timeout_ms / 1000,
        "screen_code": settings.screen_code_first_token_timeout_ms / 1000,
    }
    jobs = dict(JOBS)
    expert = (
        settings.adaptive_expert_route if settings.answer_architecture != "legacy_dual" else None
    )
    if expert is not None:
        jobs["adaptive_expert"] = "sonnet"
        retry_tiers["adaptive_expert"] = expert.retry_tier
    for job, family in jobs.items():
        job_routes: list[Route] = []
        for i, provider in enumerate(providers):
            primary, retry = _model_ids(settings, provider.name, job, family)
            params = job_params(settings, provider.name, job)
            timeout = screen_timeouts.get(job)
            if job == "adaptive_expert" and provider.name == "openai":
                assert expert is not None
                timeout = (
                    expert.first_token_timeout_ms / 1000
                    if expert.first_token_timeout_ms is not None
                    else None
                )
            elif timeout is None and provider.name == "openai":
                timeout = settings.openai_first_token_timeout_s(OPENAI_JOB.get(job, job))
            primary_route = Route(provider, primary, params, first_token_timeout_s=timeout)
            job_routes.append(
                _screen_primary(settings, primary_route)
                if job == "screen" and i == 0
                else primary_route
            )
            if i == 0:
                retry_params = params
                tier = _managed_tier(settings, job) or retry_tiers.get(job)
                if provider.name == "openai" and tier:
                    retry_params = {**params, "service_tier": tier}
                job_routes.append(
                    Route(provider, retry, retry_params, first_token_timeout_s=timeout)
                )
            if (
                job in ("deep", "adaptive_expert")
                and provider.name == "bedrock"
                and settings.bedrock_refusal_model
            ):
                # What `fallbacks: "default"` does on the direct API: a refused Sonnet 5.5
                # request reruns on Sonnet 5 with thinking off.
                refusal_params = {
                    "thinking": {"type": "disabled"},
                    "output_config": {"effort": settings.deep_pass_effort},
                }
                job_routes.append(
                    Route(provider, settings.bedrock_refusal_model, refusal_params, True)
                )
        routes[job] = job_routes
    if settings.adaptive_failure_recovery:
        # The recovery job has one provider invocation and no router hedge/retry.
        # Do not inherit the direct API's server-side refusal-fallback opt-in.
        first = next(iter(routes.get("deep", [])), None)
        routes["answer_recovery"] = []
        if first is not None and not first.refusal_only:
            params = dict(first.params)
            if first.provider.name == "anthropic":
                body: dict[str, Any] = dict(params.pop("extra_body", {}))
                body.pop("fallbacks", None)
                if body:
                    params["extra_body"] = body
                headers: dict[str, str] = dict(params.pop("extra_headers", {}))
                beta = ",".join(
                    value.strip()
                    for value in headers.get("anthropic-beta", "").split(",")
                    if value.strip() and value.strip() != SERVER_FALLBACK_BETA
                )
                headers.pop("anthropic-beta", None)
                if beta:
                    headers["anthropic-beta"] = beta
                if headers:
                    params["extra_headers"] = headers
            routes["answer_recovery"] = [replace(first, params=params)]
    return routes


def build_router(
    settings: Settings,
    providers: Sequence[LLMProvider] | None = None,
    on_fallback: FallbackHook | None = None,
    on_attempt: AttemptHook | None = None,
) -> ModelRouter:
    providers = make_providers(settings) if providers is None else providers
    hedges = {
        "detector": settings.detector_hedge_ms,
        "fast": settings.fast_hedge_ms,
        "deep": settings.deep_hedge_ms,
        "deep_light": settings.fast_hedge_ms,
    }
    if settings.answer_architecture != "legacy_dual" and settings.adaptive_expert_route is not None:
        hedges["adaptive_expert"] = settings.adaptive_expert_route.hedge_ms
    return ModelRouter(
        build_routes(settings, providers),
        first_token_timeout_s=settings.first_token_timeout_ms / 1000,
        on_fallback=on_fallback,
        on_attempt=on_attempt,
        hedge_after_s={job: ms / 1000 for job, ms in hedges.items() if ms} or None,
    )


def decisions_route(settings: Settings, router: ModelRouter) -> DecisionsRoute | None:
    """The detector's Decisions API route (`detector_api` "decisions"): the OpenAI provider
    of the detector's routes, if there is one that can decide; else None, and the detector
    asks on its routes as before."""
    if settings.detector_api != "decisions":
        return None
    provider = next(
        (
            r.provider
            for r in router.routes.get("detector", [])
            if r.provider.name == "openai" and hasattr(r.provider, "decide")
        ),
        None,
    )
    if provider is None:
        return None
    hedge = settings.decisions_hedge_ms
    return DecisionsRoute(
        provider=provider,  # pyright: ignore[reportArgumentType]
        model=settings.decisions_model,
        hedge_s=hedge / 1000 if hedge else None,
        timeout_s=settings.decisions_timeout_ms / 1000,
    )
