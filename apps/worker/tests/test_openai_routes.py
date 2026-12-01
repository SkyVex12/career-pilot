"""Worker requests and retries through the OpenAI SDK, with a local test transport."""

import json
from typing import Any

import httpx2
import openai
import pytest

from copilot_core.llm import AllRoutesFailedError, LLMRequest, OpenAIProvider, SystemBlock
from copilot_worker.llm import build_router
from copilot_worker.testing import FIXTURES, worker_settings


@pytest.mark.parametrize("job", ["extract", "knowledge", "job", "pack", "worklog", "postcall"])
async def test_terra_fast_worker_request_and_retry(job: str) -> None:
    settings = worker_settings(
        llm_providers=["openai"],
        openai_extract_model="gpt-6.1-terra",
        openai_extract_reasoning=None,
        openai_job_model="gpt-6.1-terra",
        openai_job_reasoning="none",
        openai_pack_model="gpt-6.1-terra",
        openai_pack_reasoning="none",
        openai_postcall_model="gpt-6.1-terra",
        openai_postcall_reasoning="none",
    )
    requests: list[dict[str, Any]] = []

    async def respond(request: httpx2.Request) -> httpx2.Response:
        requests.append(json.loads(await request.aread()))
        if len(requests) == 1:
            return httpx2.Response(503, json={"error": {"message": "temporarily unavailable"}})
        return httpx2.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=(FIXTURES / "openai" / "job.sse").read_bytes(),
        )

    http = openai.DefaultAsyncHttpxClient(transport=httpx2.MockTransport(respond))
    async with openai.AsyncOpenAI(api_key="fixture", http_client=http, max_retries=0) as client:
        router = build_router(settings, [OpenAIProvider("openai", client)])
        request = LLMRequest([SystemBlock("Read this record.")], "Test record", max_tokens=500)
        with pytest.raises(AllRoutesFailedError):
            await router.complete(job, request)
        # A worker retry re-enters the same job after its first attempt failed.
        answer, _ = await router.complete(job, request)

    assert answer
    assert len(requests) == 2
    for body in requests:
        assert body["model"] == "gpt-6.1-terra"
        assert body["service_tier"] == "fast"
        assert body["reasoning"] == {"effort": "none"}
        assert body["max_output_tokens"] == request.max_tokens
