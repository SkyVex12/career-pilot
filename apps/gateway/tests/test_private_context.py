"""Private source refresh and sticky sharing policy on the live answer path."""

import time
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock

import httpx2

from copilot_core.ids import uuid7
from copilot_gateway.auth import Principal
from copilot_gateway.session import Session, SessionInfo, SessionManager


async def test_private_context_is_revalidated_and_never_kept_after_source_removal(env, monkeypatch):
    svc = env.services(env.settings(personal_ai_api_url="https://api.example.com"))
    info = SessionInfo("interview", None, None, "test", "test", True, datetime.now(UTC))
    session = Session(
        svc, SessionManager(svc), uuid7(), Principal(env.user_a, "Alex", None), info, None, None
    )
    session.account_id = env.user_a
    session.account_token = "token-a"
    await svc.store.take_lease(session.sid, svc.task_id)
    request = httpx2.Request("GET", "https://api.example.com/v1/personal-ai/live-context")
    http = MagicMock()
    http.get = AsyncMock(
        side_effect=[
            httpx2.Response(
                200,
                request=request,
                json={"briefs": [{"id": "v1", "content": "Private sourced progress"}]},
            ),
            httpx2.Response(200, request=request, json={"briefs": []}),
            httpx2.ConnectError("unavailable"),
        ]
    )
    http.__aenter__ = AsyncMock(return_value=http)
    http.__aexit__ = AsyncMock(return_value=None)
    monkeypatch.setattr(httpx2, "AsyncClient", MagicMock(return_value=http))
    first = await session.private_memory()
    assert "Private sourced progress" in first[0]
    assert session.private_context_account_id == str(env.user_a)
    assert session.seatdesk.fold.sharing is False
    assert session.state_fields()["private_context_account_id"] == str(env.user_a)
    assert (await session.private_memory()) == []  # deleted or revoked, not a cached copy
    assert (await session.private_memory()) == []  # API failure is not stale evidence
    assert session.private_context_account_id == str(env.user_a)  # History stays private
    assert http.get.await_count == 3
    assert http.get.await_args.kwargs["headers"]["x-copilot-profile"] == str(env.user_a)
    assert "account_token" not in session.state_fields()


async def test_private_response_cannot_cross_account_transfer_during_fetch(env, monkeypatch):
    svc = env.services(env.settings(personal_ai_api_url="https://api.example.com"))
    session = Session(
        svc,
        SessionManager(svc),
        uuid7(),
        Principal(env.user_a, "Alex", None),
        SessionInfo("interview", None, None, "test", "test", True, datetime.now(UTC)),
        None,
        None,
    )
    session.account_id, session.account_token = env.user_a, "token-a"
    await svc.store.take_lease(session.sid, svc.task_id)

    async def transferred(*args, **kwargs):
        session.account_id = env.user_b
        return httpx2.Response(
            200,
            request=httpx2.Request("GET", "https://api.example.com"),
            json={"briefs": [{"id": "secret-a", "content": "Account A private context"}]},
        )

    http = MagicMock()
    http.get = AsyncMock(side_effect=transferred)
    http.__aenter__ = AsyncMock(return_value=http)
    http.__aexit__ = AsyncMock(return_value=None)
    monkeypatch.setattr(httpx2, "AsyncClient", MagicMock(return_value=http))
    assert await session.private_memory() == []
    assert session.private_context_account_id is None
    assert not session.private_context_versions


async def test_repeated_departure_question_fetches_current_owner_correction(env, monkeypatch):
    from copilot_gateway.answer import Question
    from copilot_gateway.conversation import Line
    from copilot_gateway.testing import Reply, ScriptedProvider

    # A call resumed after an update can contain an older generated guess.
    draft = "If true, you could say: I wanted a broader role."
    spoken = "My appointment ended on the agreed date."
    corrected = "[user_report] My fixed-term appointment ended."
    provider = ScriptedProvider(
        "openai", lambda _job, req: Reply([spoken if corrected in str(req.content) else draft])
    )
    env.providers = [provider]
    svc = env.services(
        env.settings(
            llm_providers=["openai"],
            openai_detector_model="gpt-6-luna",
            openai_fast_model="gpt-6-luna",
            openai_deep_model="gpt-6.2-sol",
            answer_architecture="adaptive_on_demand",
            adaptive_technical_legacy=False,
            deep_pass_auto=False,
            personal_ai_api_url="https://api.example.com",
        )
    )
    application = uuid7()
    session = Session(
        svc,
        SessionManager(svc),
        uuid7(),
        Principal(env.user_a, "Alex", None),
        SessionInfo("interview", application, None, "test", "test", True, datetime.now(UTC)),
        None,
        None,
    )
    session.account_id, session.account_token = env.user_a, "owner-token"
    await svc.store.take_lease(session.sid, svc.task_id)
    guessed = "[inference] Compensation might have been the reason."
    http = MagicMock()
    http.__aenter__ = AsyncMock(return_value=http)
    http.__aexit__ = AsyncMock(return_value=None)
    url = "https://api.example.com/v1/personal-ai/live-context"
    http.get = AsyncMock(
        side_effect=[
            httpx2.Response(
                200,
                request=httpx2.Request("GET", url),
                json={"briefs": [{"id": version, "content": text}]},
            )
            for version, text in (("first", guessed), ("corrected", corrected))
        ]
    )
    monkeypatch.setattr(httpx2, "AsyncClient", MagicMock(return_value=http))

    for turn in range(2):
        if turn == 1:
            session.conv.add(Line("me", 100, 1100, spoken))
        q = Question(
            qid=uuid7(),
            text="Why did you leave your previous employer?",
            qtype="other",
            confidence=1,
            addressed=True,
            speculative=False,
            forced=False,
            t0=time.monotonic(),
            detector_ms=1,
            match=None,
            depth="light",
        )
        session.answers.add(q)
        session.answers.confirm(q.qid, q.text, 0)
        await session.answers.wait_idle()
        assert q.fast_text.strip() == (draft if turn == 0 else spoken)
    assert len(provider.requests) == 2
    initial, latest = (str(req.content) for _, req in provider.requests)
    assert guessed in initial
    assert corrected not in initial
    assert corrected in latest
    assert guessed not in latest
    assert f"Alex: {spoken}" in latest.split("<transcript>")[1].split("</transcript>")[0]
    if draft in latest:
        assert draft in latest.split("<earlier_suggestions>")[1].split("</earlier_suggestions>")[0]
    assert session.private_context_versions == ("corrected",)
    for call in http.get.await_args_list:
        assert call.kwargs["params"]["job_id"] == str(application)
