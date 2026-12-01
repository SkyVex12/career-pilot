"""Model provider clients from settings: Claude on Bedrock (Mantle) and the direct Anthropic
API, and OpenAI.

The gateway and the workers build their routes on top of these (copilot_gateway.router and
copilot_worker.llm); any provider can be used alone.
"""

import asyncio
import logging
from collections.abc import Sequence
from typing import Any

import anthropic
import httpx2
import openai
from anthropic.lib.bedrock import AsyncAnthropicBedrockMantle

from copilot_core.config import CoreSettings, ReasoningEffort
from copilot_core.llm import REASONING_HEADROOM, AnthropicProvider, LLMProvider, OpenAIProvider
from copilot_core.pricing import model_key

log = logging.getLogger(__name__)


def keepalive_limits(settings: CoreSettings) -> httpx2.Limits:
    """Connection limits for every provider client: idle connections stay open
    `llm_keepalive_s`, not the SDKs' 5 s, so a question after a quiet minute does not pay a
    new TLS handshake."""
    return httpx2.Limits(
        max_connections=1000,
        max_keepalive_connections=100,
        keepalive_expiry=settings.llm_keepalive_s,
    )


def openai_client(settings: CoreSettings, timeout_s: float = 30.0) -> openai.AsyncOpenAI:
    assert settings.openai_api_key is not None
    limits = keepalive_limits(settings)
    http_client: httpx2.AsyncClient
    if settings.openai_http2 and settings.openai_http2_cancel_fix:
        # Lazy import keeps disabled/H1 clients independent of private transport hooks.
        from ._openai_http import make_http_client

        http_client = make_http_client(
            limits=limits, http2=True, cancellation_fix=True, unsupported_policy="fail"
        )
    else:
        http_client = openai.DefaultAsyncHttpxClient(limits=limits, http2=settings.openai_http2)
    return openai.AsyncOpenAI(
        api_key=settings.openai_api_key.get_secret_value(),
        base_url=settings.openai_base_url,
        max_retries=0,  # the router moves on to the next route instead
        timeout=openai.Timeout(timeout_s, connect=settings.llm_connect_timeout_s),
        http_client=http_client,
    )


def openai_generation_params(
    settings: CoreSettings, effort: ReasoningEffort | None, service_tier: str | None
) -> dict[str, Any]:
    """Serialize a route's resolved settings and reserve output headroom only for reasoning."""
    params: dict[str, Any] = {}
    if service_tier is not None:
        params["service_tier"] = service_tier
    if effort is not None:
        params["reasoning"] = {"effort": effort}
        if effort != "none":
            params[REASONING_HEADROOM] = settings.openai_reasoning_headroom_tokens
    return params


def openai_params(settings: CoreSettings, job: str) -> dict[str, Any]:
    """Default request settings for API and worker jobs."""
    model, effort = settings.openai_route(job)
    tier = settings.managed_openai_tiers.get(job)
    if tier is None and model_key(model) == "gpt-6.1-terra":
        tier = "fast"
    return openai_generation_params(settings, effort, tier)


def make_providers(settings: CoreSettings, timeout_s: float = 30.0) -> list[LLMProvider]:
    timeout = anthropic.Timeout(timeout_s, connect=settings.llm_connect_timeout_s)
    providers: list[LLMProvider] = []
    for name in settings.llm_providers:
        if name == "bedrock":
            key = settings.bedrock_api_key.get_secret_value() if settings.bedrock_api_key else None
            client = AsyncAnthropicBedrockMantle(
                aws_region=settings.aws_region,
                api_key=key,
                max_retries=0,
                timeout=timeout,
                http_client=anthropic.DefaultAsyncHttpxClient(limits=keepalive_limits(settings)),
            )
            providers.append(AnthropicProvider("bedrock", client))
        elif name == "openai":
            if settings.openai_api_key is None:
                log.warning("OPENAI_API_KEY is not set; skipping the OpenAI route")
                continue
            providers.append(OpenAIProvider("openai", openai_client(settings, timeout_s)))
        elif settings.anthropic_api_key is None:
            log.warning("ANTHROPIC_API_KEY is not set; skipping the direct Anthropic API route")
        else:
            client = anthropic.AsyncAnthropic(
                api_key=settings.anthropic_api_key.get_secret_value(),
                max_retries=0,
                timeout=timeout,
                http_client=anthropic.DefaultAsyncHttpxClient(limits=keepalive_limits(settings)),
            )
            providers.append(AnthropicProvider("anthropic", client))
    return providers


async def close_providers(providers: Sequence[LLMProvider]) -> None:
    """Close each owned SDK pool once after all router tasks have been drained.

    Callers retain ownership of injected providers. Evaluation wrappers should pass the
    underlying providers created for that run, rather than borrowed application clients.
    """
    clients = {
        id(client): client
        for provider in providers
        if (client := getattr(provider, "client", None)) is not None
    }
    results = await asyncio.gather(
        *(client.close() for client in clients.values()), return_exceptions=True
    )
    for result in results:
        if isinstance(result, BaseException):
            log.warning("closing provider client failed: %s", type(result).__name__)
