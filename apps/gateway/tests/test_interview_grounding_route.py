"""Selective personal grounding changes the model route, never the answer surface."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncGenerator, Mapping
from copy import deepcopy
from dataclasses import asdict
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from uuid import uuid4

import pytest
from copilot_evals.live_answer_replay import CONFIG_FIELDS
from copilot_evals.live_answer_variants import SETTINGS_FIELDS, load_variants

from copilot_core import prompts, screen
from copilot_core.llm import LLMDone, LLMRequest, LLMUsage
from copilot_gateway.adaptive import needs_interview_grounding
from copilot_gateway.answer import AnswerEngine, AnswerHost, Question, ScreenAsk
from copilot_gateway.config import Settings
from copilot_gateway.router import build_router

FAST = "gpt-6-luna"
EXPERT = "gpt-6.2-sol"


def expert_profile() -> dict[str, Any]:
    return {
        "model": EXPERT,
        "reasoning": "low",
        "service_tier": "fast",
        "retry_tier": "fast",
        "first_token_timeout_ms": 20000,
        "hedge_ms": None,
    }


def configured(settings_factory: Any, **changes: Any) -> Settings:
    return settings_factory(
        **{
            "llm_providers": ["openai"],
            "answer_architecture": "adaptive_on_demand",
            "adaptive_expert_route": expert_profile(),
            "adaptive_interview_grounding": True,
            "adaptive_technical_legacy": False,
            "adaptive_failure_recovery": False,
            "openai_detector_model": FAST,
            "openai_detector_reasoning": "none",
            "openai_fast_model": FAST,
            "openai_fast_reasoning": "none",
            "openai_deep_model": "gpt-6.1-sol",
            "openai_deep_reasoning": "low",
            "fast_hedge_ms": None,
            "deep_hedge_ms": None,
            "deep_pass_auto": False,
            **changes,
        }
    )


class Provider:
    name = "openai"

    def __init__(self) -> None:
        self.calls: list[tuple[str, LLMRequest, Mapping[str, Any]]] = []

    async def stream(
        self, model: str, req: LLMRequest, params: Mapping[str, Any]
    ) -> AsyncGenerator[str | LLMDone]:
        self.calls.append((model, req, deepcopy(params)))
        yield "The fixed-term project ended. "
        yield "I am now looking for a permanent role."
        yield LLMDone(LLMUsage(100, 15), "end_turn", "openai", model)


def make_engine(
    settings: Settings,
    *,
    mode: str = "interview",
    length: str = "default",
    style: str = "paragraph",
    cache: dict[str, Any] | None = None,
) -> tuple[AnswerEngine, Provider, list[Any], list[Any]]:
    provider = Provider()
    events: list[Any] = []
    logs: list[Any] = []
    cache = {} if cache is None else cache

    async def memory(text: str, pass_: str) -> tuple[list[str], dict[str, Any]]:
        return ["[n:fact] The candidate's fixed-term project ended."], {"memory_hits": 1}

    async def get(key: str) -> Any:
        return cache.get(key)

    async def put(key: str, value: Any) -> None:
        cache[key] = value

    host = SimpleNamespace(
        settings=settings,
        router=build_router(settings, [provider]),
        emit=lambda cls, **fields: events.append((cls.__name__, fields)),
        log_entry=logs.append,
        store_text=lambda: True,
        call_context=lambda: prompts.CallContext(recent="Them: Please explain your decision."),
        prompt_context=lambda: prompts.PromptContext(
            "Alex Rivera", mode, "Verified profile", "Verified source pack"
        ),
        refs=lambda: {},
        llm_status=lambda ok: None,
        cache_version=lambda: "grounding-fixture-v1",
        answer_style=lambda: style,
        response_length=lambda: length,
        cache_extra=lambda: {},
        memory_lines=memory,
        qa_get=get,
        qa_put=put,
    )
    return AnswerEngine(cast(AnswerHost, host)), provider, events, logs


def question(
    text: str = "Why did you leave your previous employer?",
    qtype: str = "other",
    **changes: Any,
) -> Question:
    return Question(
        **{
            "qid": uuid4(),
            "text": text,
            "qtype": qtype,
            "depth": "light",
            "confidence": 1.0,
            "addressed": True,
            "speculative": False,
            "forced": False,
            "t0": time.monotonic(),
            "detector_ms": 1,
            "match": None,
            **changes,
        }
    )


async def run(engine: AnswerEngine, q: Question, *, pass_: str | None = None) -> None:
    if pass_ is None:
        engine.add(q)
        engine.confirm(q.qid, q.text, 0)
    else:
        engine.questions[q.qid] = q
        engine.start_pass(q, pass_)
    await engine.wait_idle()
    if engine._background:
        await asyncio.gather(*engine._background)


@pytest.mark.parametrize(
    ("text", "qtype"),
    [
        ("Tell us about yourself.", "other"),
        ("Why did you leave your previous employer?", "other"),
        ("What was your contribution to the migration?", "technical"),
        ("Have you ever used Kafka?", "other"),
        ("You mentioned a production outage. What was the result?", "respond"),
        ("Please describe a difficult feedback conversation.", "behavioral"),
        ("What experience do you have with Kafka?", "other"),
        ("Have you deployed Terraform?", "technical"),
        ("Are you AWS certified?", "other"),
        ("Do you hold any certifications?", "other"),
        ("Where are you based?", "other"),
        ("When can you start?", "other"),
        ("What made you move on from your last employer?", "other"),
        ("Was leaving mainly about compensation?", "other"),
    ],
)
def test_personal_experience_and_claim_cues_are_recognized(text: str, qtype: str) -> None:
    assert needs_interview_grounding(text, qtype)


@pytest.mark.parametrize(
    ("text", "qtype"),
    [
        ("Can you hear me?", "small_talk"),
        ("What is a SQL index?", "technical"),
        ("Compare TCP and UDP.", "technical"),
        ("Implement stable_unique(values).", "coding"),
        ("Design a distributed notification service.", "system_design"),
    ],
)
def test_routine_and_impersonal_questions_keep_their_existing_route_cues(
    text: str, qtype: str
) -> None:
    assert not needs_interview_grounding(text, qtype)


@pytest.mark.parametrize("architecture", ["adaptive", "adaptive_hybrid", "adaptive_on_demand"])
@pytest.mark.parametrize(
    ("text", "qtype", "depth"),
    [
        ("Why did you leave your previous employer?", "other", "standard"),
        ("Tell us about yourself.", "other", "narrative"),
        ("Please describe a difficult feedback conversation.", "behavioral", "narrative"),
    ],
)
async def test_opt_in_changes_actual_route_and_retains_one_public_fast_pass(
    settings_factory: Any, architecture: str, text: str, qtype: str, depth: str
) -> None:
    engine, provider, events, logs = make_engine(
        configured(settings_factory, answer_architecture=architecture)
    )
    q = question(text, qtype)
    await run(engine, q)
    assert len(provider.calls) == 1
    assert provider.calls[0][0] == EXPERT
    assert q.plans["fast"].job == "fast"
    assert q.plans["fast"].depth == depth
    assert set(q.tasks) == {"fast"}
    answer = next(row for row in logs if row["kind"] == "answer")
    assert answer["request_job"] == "adaptive_expert"
    assert answer["pass"] == "fast"
    assert {row["pass"] for name, row in events if name in {"AnswerDelta", "AnswerDone"}} == {
        "fast"
    }
    assert len([row for name, row in events if name == "AnswerDone"]) == 1


@pytest.mark.parametrize("length", ["concise", "default", "detailed"])
@pytest.mark.parametrize("style", ["bullets", "paragraph"])
async def test_every_preference_keeps_identical_prompt_bytes_budget_and_plan(
    settings_factory: Any, length: str, style: str
) -> None:
    calls = []
    plans = []
    for enabled in (False, True):
        engine, provider, _, _ = make_engine(
            configured(settings_factory, adaptive_interview_grounding=enabled),
            length=length,
            style=style,
        )
        q = question()
        await run(engine, q)
        calls.append(provider.calls[0])
        plans.append(q.plans["fast"])
    assert [call[0] for call in calls] == [FAST, EXPERT]
    assert calls[0][1] == calls[1][1]
    serialized = [json.dumps(asdict(call[1]), ensure_ascii=False).encode() for call in calls]
    assert serialized[0] == serialized[1]
    assert plans[0] == plans[1]
    assert calls[0][1].max_tokens == calls[1][1].max_tokens


@pytest.mark.parametrize("length", ["concise", "default", "detailed"])
@pytest.mark.parametrize("style", ["bullets", "paragraph"])
@pytest.mark.parametrize(
    ("source", "speech", "asked"),
    [
        pytest.param(
            "My fixed term ended as scheduled. Renewal wasn't offered.",
            "",
            "Why did the role end, and was that your choice?",
            id="employer-choice",
        ),
        pytest.param(
            "My team was eliminated.",
            "Alex Rivera: I didn't resign for higher pay.",
            "Was the pay why you resigned?",
            id="corrected-premise",
        ),
        pytest.param(
            "I turned down the renewal because I wanted predictable hours.",
            "",
            "Why did you leave? Would you have been able to stay?",
            id="candidate-choice",
        ),
        pytest.param(
            "My client assignment ended, and I stayed on with the agency.",
            "",
            "What made you leave the agency?",
            id="continued-employment",
        ),
        pytest.param("My last day was June 12.", "", "Why did you leave?", id="unknown"),
        pytest.param(
            "My last day was June 12.",
            "",
            "When was your last day, and what made you leave?",
            id="known-date-unknown-motive",
        ),
        pytest.param(
            "My manager thought the commute was difficult.",
            "",
            "You mentioned the commute earlier. Was that why you left?",
            id="unconfirmed-theory",
        ),
        pytest.param(
            "My nine-month fixed-term agreement ended on its signed date.",
            "",
            "Was it your choice to move on from Chalk Bell after only nine months?",
            id="unrecorded-choice-at-contract-end",
        ),
        pytest.param(
            "When the guide was cancelled, the publisher offered me production work on another "
            "title. I declined and resigned because I wanted to keep editing.",
            "",
            "When the guide closed, did that mean Pine Ribbon let you go?",
            id="unnamed-actor",
        ),
    ],
)
async def test_automatic_departure_requests_keep_source_and_candidate_note_separate(
    settings_factory: Any, length: str, style: str, source: str, speech: str, asked: str
) -> None:
    engine, provider, _, _ = make_engine(configured(settings_factory), length=length, style=style)
    earlier = "I left because of the commute."
    engine.host.prompt_context = lambda: prompts.PromptContext(
        "Alex Rivera", "interview", source, "The prospective role offers more ownership."
    )
    engine.host.call_context = lambda: prompts.CallContext(recent=speech, suggestions=earlier)

    async def no_other_evidence(_text: str, _pass: str) -> tuple[list[str], dict[str, Any]]:
        return [], {}

    engine.host.memory_lines = no_other_evidence
    q = question(asked)
    await run(engine, q)
    assert len(provider.calls) == 1
    model, request, _ = provider.calls[0]
    assert model == EXPERT
    rules = " ".join(request.system[0].text.split())
    assert "lead with the stated cause" in rules
    assert "Leave an event's actor unnamed when the source does" in rules
    assert "name the decision maker or give a direct yes or no when established" in rules
    assert "give any known cause or answer a separate supported part of the question" in rules
    assert "Ask one neutral question about that point. Leave guessed alternatives out" in rules
    assert "one final, unbulleted paragraph starting with the literal 'Note to you:'" in rules
    assert "Keep any unconfirmed example entirely in that note" in rules
    assert "If nothing asked can be answered, use the note alone" in rules
    assert source in request.system[1].text
    assert "The prospective role offers more ownership." in request.system[2].text
    assert isinstance(request.content, str)
    # A fresh answer can discard an older draft. A retained draft must stay out of evidence.
    assert all(earlier not in block.text for block in request.system)
    previous_draft = f"<earlier_suggestions>\n{earlier}\n</earlier_suggestions>"
    assert earlier not in request.content.replace(previous_draft, "")
    assert f"<transcript>\n{speech or '(empty)'}\n</transcript>" in request.content
    assert asked in request.content


@pytest.mark.parametrize(
    ("changes", "mode", "text", "qtype"),
    [
        ({"adaptive_interview_grounding": False}, "interview", "Why did you leave?", "other"),
        ({"adaptive_expert_route": None}, "interview", "Why did you leave?", "other"),
        ({}, "meeting", "Why did you leave the project?", "other"),
        ({}, "standup", "Describe your work yesterday.", "behavioral"),
        ({}, "interview", "What is a SQL index?", "technical"),
        ({}, "interview", "Can you hear me?", "small_talk"),
        (
            {"adaptive_technical_legacy": True, "adaptive_interview_grounding": False},
            "interview",
            "Have you used Kafka?",
            "technical",
        ),
    ],
)
async def test_flag_profile_and_mode_bound_expert_grounding(
    settings_factory: Any, changes: dict[str, Any], mode: str, text: str, qtype: str
) -> None:
    engine, provider, _, logs = make_engine(configured(settings_factory, **changes), mode=mode)
    await run(engine, question(text, qtype))
    assert [call[0] for call in provider.calls] == [FAST]
    assert [row["request_job"] for row in logs if row["kind"] == "answer"] == ["fast"]


@pytest.mark.parametrize("question_time_gap", [0.0, 1.0])
async def test_existing_expert_and_explicit_expand_are_unchanged(
    settings_factory: Any, question_time_gap: float
) -> None:
    outcomes = []
    for enabled in (False, True):
        engine, provider, _, logs = make_engine(
            configured(
                settings_factory,
                answer_architecture="adaptive",
                adaptive_interview_grounding=enabled,
            )
        )
        # Windows monotonic time can advance only every 15.6 ms. Fix the chronology
        # so exact request comparisons receive the same prior cues in both flag runs;
        # cover both the tied-timestamp boundary and a genuinely later question.
        started = time.monotonic() - 2.0
        first = question(
            "Design a notification service.", "system_design", depth="deep", t0=started
        )
        await run(engine, first)
        followup = question("Where are you based?", t0=started + question_time_gap)
        await run(engine, followup, pass_="deep")
        assert len(engine._prior_cues(followup)) == int(question_time_gap > 0)
        assert bool(followup.snapshots["deep"].transcript.suggestions) is (question_time_gap > 0)
        assert len(provider.calls) == 2
        outcomes.append(provider.calls)
        assert [row["request_job"] for row in logs if row["kind"] == "answer"] == [
            "adaptive_expert",
            "adaptive_expert",
        ]
    assert outcomes[0] == outcomes[1]


@pytest.mark.parametrize("surface", ["screen", "screen_followup"])
async def test_screen_keeps_vision_jobs_and_spoken_followup_uses_adaptive_grounding(
    settings_factory: Any, surface: str
) -> None:
    outcomes = []
    for enabled in (False, True):
        engine, provider, _, logs = make_engine(
            configured(settings_factory, adaptive_interview_grounding=enabled)
        )
        q = question("You mentioned an implementation. Explain it.", "coding")
        if surface == "screen":
            q.screen = ScreenAsk((), "interview", None, "Python")
        else:
            engine.problem = screen.Problem(
                uuid4(),
                (),
                None,
                "Deduplicate values.",
                "def unique(values): ...",
                time.monotonic(),
            )
        await run(engine, q, pass_="fast")
        outcomes.append([request for _, request, _ in provider.calls])
        assert set(q.plans) == (set() if surface == "screen" else {"fast"})
        jobs = [row["request_job"] for row in logs if row["kind"] == "answer"]
        expected_spoken = "adaptive_expert" if enabled else "fast"
        assert jobs == (["screen", "screen_code"] if surface == "screen" else [expected_spoken])
    assert outcomes[0] == outcomes[1]


async def test_cache_entries_are_isolated_by_the_opt_in(settings_factory: Any) -> None:
    shared: dict[str, Any] = {}
    models = []
    cache_hits = []
    for enabled in (False, True, True, False):
        engine, provider, _, _ = make_engine(
            configured(settings_factory, adaptive_interview_grounding=enabled), cache=shared
        )
        await run(engine, question())
        models.extend(call[0] for call in provider.calls)
        cache_hits.append(engine.stats["cache_hits"])
    assert models == [FAST, EXPERT]
    assert cache_hits == [0, 0, 1, 1]


def test_runtime_setting_non_openai_default_and_explicit_false_override_environment(
    settings_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("COPILOT_ADAPTIVE_INTERVIEW_GROUNDING", raising=False)
    assert settings_factory().adaptive_interview_grounding is False
    monkeypatch.setenv("COPILOT_ADAPTIVE_INTERVIEW_GROUNDING", "true")
    enabled = settings_factory()
    assert enabled.adaptive_interview_grounding is True
    assert Settings.model_validate(enabled.model_dump()).adaptive_interview_grounding is True
    rollback = settings_factory(adaptive_interview_grounding=False)
    assert rollback.adaptive_interview_grounding is False


@pytest.mark.parametrize("explicit", [None, False, True])
def test_eval_manifest_freezes_opt_in_and_old_manifests_default_off(
    settings_factory: Any, tmp_path: Path, explicit: bool | None
) -> None:
    path = tmp_path / "variants.json"
    overrides = {} if explicit is None else {"adaptive_interview_grounding": explicit}
    path.write_text(
        json.dumps(
            {
                "schema": 1,
                "variants": [
                    {"label": "candidate", "architecture": "adaptive", "settings": overrides}
                ],
            }
        ),
        "utf-8",
    )
    settings = configured(settings_factory, adaptive_interview_grounding=True)
    variant = load_variants(path, settings, tmp_path)["candidate"]
    assert variant.settings.adaptive_interview_grounding is bool(explicit)
    assert "adaptive_interview_grounding" in SETTINGS_FIELDS
    assert "adaptive_interview_grounding" in CONFIG_FIELDS
    assert variant.identity(CONFIG_FIELDS)["settings"]["adaptive_interview_grounding"] is bool(
        explicit
    )
    assert settings.adaptive_interview_grounding is True


@pytest.mark.parametrize("architecture", ["adaptive", "adaptive_hybrid", "adaptive_on_demand"])
async def test_personal_technical_grounding_selects_model_within_the_adaptive_route(
    settings_factory: Any, architecture: str
) -> None:
    outcomes = []
    for enabled in (False, True):
        engine, provider, events, logs = make_engine(
            configured(
                settings_factory,
                answer_architecture=architecture,
                adaptive_technical_legacy=True,
                adaptive_interview_grounding=enabled,
            )
        )
        q = question("What experience do you have with Kafka?", "technical")
        await run(engine, q)
        outcomes.append((engine.strategy(q), provider.calls[0][0]))
        assert len(provider.calls) == 1
        assert {row["pass"] for name, row in events if name == "AnswerDone"} == {"fast"}
        expected_job = "adaptive_expert" if enabled else "fast"
        assert [row["request_job"] for row in logs if row["kind"] == "answer"] == [expected_job]
    assert outcomes == [(architecture, FAST), (architecture, EXPERT)]


@pytest.mark.parametrize("length", ["concise", "default", "detailed"])
@pytest.mark.parametrize("style", ["bullets", "paragraph"])
async def test_retired_settings_use_one_adaptive_technical_answer_in_every_preference(
    settings_factory: Any, length: str, style: str
) -> None:
    settings = configured(
        settings_factory,
        answer_architecture="legacy_dual",
        adaptive_technical_legacy=True,
        deep_pass_auto=True,
    )
    engine, provider, events, _ = make_engine(settings, length=length, style=style)
    q = question("How does a database index speed up a lookup?", "technical")
    await run(engine, q)
    assert engine.strategy(q) == "adaptive"
    assert [(plan.job, plan.depth) for plan in q.plans.values()] == [("fast", "standard")]
    assert [model for model, _, _ in provider.calls] == [FAST]
    assert [row["pass"] for name, row in events if name == "AnswerDone"] == ["fast"]

    assert engine.expand(q.qid)
    await engine.wait_idle()
    assert [model for model, _, _ in provider.calls] == [FAST, EXPERT]
    assert q.fast_text
    assert q.fast_text not in str(provider.calls[1][1].content)


@pytest.mark.parametrize(
    ("mode", "text"),
    [
        ("interview", "What is a SQL index?"),
        ("meeting", "What experience do you have with Kafka?"),
        ("standup", "Have you deployed Terraform?"),
    ],
)
async def test_general_technical_and_workplace_questions_use_adaptive_primary(
    settings_factory: Any, mode: str, text: str
) -> None:
    engine, provider, _, logs = make_engine(
        configured(settings_factory, adaptive_technical_legacy=True), mode=mode
    )
    q = question(text, "technical")
    await run(engine, q)
    assert engine.strategy(q) == "adaptive_on_demand"
    assert q.plans["fast"].job == "fast"
    assert [call[0] for call in provider.calls] == [FAST]
    assert [row["request_job"] for row in logs if row["kind"] == "answer"] == ["fast"]


@pytest.mark.parametrize(
    ("enabled", "text"),
    [(False, "Have you used Kafka?"), (True, "What is a SQL index?")],
)
def test_strategy_does_not_fetch_prompt_context_without_a_grounding_match(
    settings_factory: Any, enabled: bool, text: str
) -> None:
    engine, _, _, _ = make_engine(
        configured(
            settings_factory,
            adaptive_technical_legacy=True,
            adaptive_interview_grounding=enabled,
        )
    )

    def forbidden() -> prompts.PromptContext:
        pytest.fail("Disabled or irrelevant grounding must not fetch prompt context")

    engine.host.prompt_context = forbidden
    assert engine.strategy(question(text, "technical")) == "adaptive_on_demand"


@pytest.mark.parametrize("architecture", ["adaptive", "adaptive_hybrid", "adaptive_on_demand"])
async def test_personal_technical_without_expert_profile_uses_adaptive_fast(
    settings_factory: Any, architecture: str
) -> None:
    outcomes = []
    for enabled in (False, True):
        engine, provider, _, logs = make_engine(
            configured(
                settings_factory,
                answer_architecture=architecture,
                adaptive_technical_legacy=True,
                adaptive_interview_grounding=enabled,
                adaptive_expert_route=None,
            )
        )
        q = question("What experience do you have with Kafka?", "technical")
        assert engine.strategy(q) == architecture
        await run(engine, q)
        assert q.plans["fast"].job == "fast"
        outcomes.append(provider.calls)
        assert [row["request_job"] for row in logs if row["kind"] == "answer"] == ["fast"]
    assert outcomes[0] == outcomes[1]


def test_missing_expert_profile_does_not_fetch_prompt_context(settings_factory: Any) -> None:
    engine, _, _, _ = make_engine(
        configured(
            settings_factory,
            adaptive_technical_legacy=True,
            adaptive_interview_grounding=True,
            adaptive_expert_route=None,
        )
    )

    def forbidden() -> prompts.PromptContext:
        pytest.fail("Missing expert profile must not fetch prompt context")

    engine.host.prompt_context = forbidden
    assert engine.strategy(question("Have you used Kafka?", "technical")) == "adaptive_on_demand"


async def test_late_classification_keeps_dispatch_bound_to_the_cached_job(
    settings_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    shared: dict[str, Any] = {}
    settings = configured(
        settings_factory, answer_architecture="adaptive", adaptive_technical_legacy=True
    )
    engine, provider, _, _ = make_engine(settings, cache=shared)
    q = question("Can you hear me?", "other", held=True, speculative=True, confidence=0.0)
    cache_gate = asyncio.Event()
    key_built = asyncio.Event()
    slots: list[str] = []
    slot_arguments: list[tuple[Any, ...]] = []

    async def delayed_cache(key: str) -> Any:
        await cache_gate.wait()
        return shared.get(key)

    original_slot = engine._fresh_cache_slot

    def recorded_slot(*args: Any) -> str:
        slot = original_slot(*args)
        slots.append(slot)
        slot_arguments.append(args)
        key_built.set()
        return slot

    monkeypatch.setattr(engine.host, "qa_get", delayed_cache)
    monkeypatch.setattr(engine, "_fresh_cache_slot", recorded_slot)
    engine.add(q)
    await asyncio.wait_for(key_built.wait(), 3)
    # Mirror Session.release_question: classify while the cache I/O is still pending,
    # reconcile the unchanged strategy, then expose and confirm the held question.
    q.qtype = "small_talk"
    assert engine.reconcile_strategy(q) is q
    engine.release(q.qid)
    engine.confirm(q.qid, q.text, 0)
    cache_gate.set()
    await asyncio.wait_for(engine.wait_idle(), 3)
    if engine._background:
        await asyncio.gather(*engine._background)
    assert provider.calls[0][0] == EXPERT
    assert "Question (unclassified)" in str(provider.calls[0][1].content)
    assert q.qtype == "small_talk"
    assert slot_arguments[0][-1] == "adaptive_expert"
    # Same request bytes and global route configuration, but a different resolved job
    # must never share an answer cache identity.
    strategy, plan, slot, style, version, request, _ = slot_arguments[0]
    assert original_slot(strategy, plan, slot, style, version, request, "fast") != slots[0]

    other, other_provider, _, _ = make_engine(settings, cache=shared)
    second = question("Can you hear me?", "other", held=True, speculative=True, confidence=0.0)
    second_key_built = asyncio.Event()
    second_slots: list[str] = []
    other_slot = other._fresh_cache_slot

    def recorded_other_slot(*args: Any) -> str:
        slot = other_slot(*args)
        second_slots.append(slot)
        second_key_built.set()
        return slot

    monkeypatch.setattr(other, "_fresh_cache_slot", recorded_other_slot)
    other.add(second)
    await asyncio.wait_for(second_key_built.wait(), 3)
    assert (
        other._adaptive_job(
            second.plans["fast"].job, second.plans["fast"], second.snapshots["fast"], second.qtype
        )
        == "adaptive_expert"
    )
    other.release(second.qid)
    other.confirm(second.qid, second.text, 0)
    await asyncio.wait_for(other.wait_idle(), 3)
    if other._background:
        await asyncio.gather(*other._background)
    assert second_slots == slots
    assert other.stats["cache_hits"] == 1
    assert not other_provider.calls


@pytest.mark.parametrize(
    ("providers", "expected"),
    [
        (["openai"], True),
        (["anthropic"], False),
        (["openai", "anthropic"], False),
        (["anthropic", "openai"], False),
    ],
)
def test_grounding_default_is_limited_to_openai_only(
    settings_factory: Any, monkeypatch: pytest.MonkeyPatch, providers: list[str], expected: bool
) -> None:
    monkeypatch.delenv("COPILOT_ADAPTIVE_INTERVIEW_GROUNDING", raising=False)
    settings = settings_factory(llm_providers=providers)
    assert settings.adaptive_interview_grounding is expected
    assert Settings.model_validate(settings.model_dump()).adaptive_interview_grounding is expected


def test_openai_grounding_default_has_explicit_environment_and_constructor_rollbacks(
    settings_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("COPILOT_ADAPTIVE_INTERVIEW_GROUNDING", "false")
    assert settings_factory(llm_providers=["openai"]).adaptive_interview_grounding is False
    monkeypatch.setenv("COPILOT_ADAPTIVE_INTERVIEW_GROUNDING", "true")
    assert settings_factory(llm_providers=["openai"]).adaptive_interview_grounding is True
    settings = settings_factory(llm_providers=["openai"], adaptive_interview_grounding=False)
    assert settings.adaptive_interview_grounding is False
