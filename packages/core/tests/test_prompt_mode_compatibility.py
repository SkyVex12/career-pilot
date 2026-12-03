"""Regression checks for production prompt composition with synthetic call and profile data."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Literal

import pytest

from copilot_core import prompts
from copilot_core.llm import LLMRequest

BASE_SOURCE_SHA256 = "9011a3d0e302be357e7c4ce60008b027a038e4147efb0d8b32d935077c8a2289"
BASE_COMMIT = "5081d573dacf175de89cebc3c396d1dcccf066ec"
FIXTURE = Path(__file__).parent / "fixtures" / "prompt_mode_payloads_v1.json"
HISTORICAL_FIXTURE_SHA256 = "2e6713106121ddf22980660dc31acb8fd5c769d8966cc363c267de7527e72ccd"
SELECTED_PAYLOADS_SHA256 = "fc3356a9124ae6c0f72e6920261490a907630ada5391af6a5370fabe1fa214ee"
NEW_READINESS = (
    "Leave out file/test counts, routine commit bookkeeping, and the inner"
    " detail of a defect unless {user_name} is asked for exactly that. Keep"
    " unresolved review, approval, security, or other conditions when they"
    " change release readiness, the target date, or the next action; put these"
    " before a recap of completed work."
)
CALL = prompts.CallContext(
    recent="Jamie: I checked staging. Alex: I reviewed the cache behavior.",
    summary="Alex described cache maintenance; Jamie owns the staging check.",
    answers="Q: What did you do? Alex: I reviewed cache eviction settings.",
    suggestions="A previous generated suggestion claimed a rollout; it is not user evidence.",
)
MEMORY = ("[n:m1] Alex maintains the cache; independent review remains open.",)
QUESTION = "Describe the cache work and its next step."


@dataclass(frozen=True)
class Case:
    pass_name: Literal["fast", "deep", "adaptive"]
    mode: str
    company: str | None
    language: str = "en"
    depth: str = "standard"
    expert: bool = False
    style: str = "bullets"
    length: str = "default"

    @property
    def id(self) -> str:
        return ":".join(
            (
                self.pass_name,
                self.mode,
                "company" if self.company else "no-company",
                self.language,
                self.depth,
                "expert" if self.expert else "primary",
                self.style,
                self.length,
            )
        )


def cases() -> tuple[Case, ...]:
    result: list[Case] = []
    lengths = ("default", "concise", "detailed")

    def add(case: Case) -> None:
        result.append(replace(case, length=lengths[len(result) % len(lengths)]))

    for mode in ("interview", "standup", "meeting", "other"):
        for language in ("en", "es"):
            add(Case("fast", mode, "Cedar", language=language))
            for style in ("bullets", "paragraph"):
                add(Case("deep", mode, "Cedar", language=language, style=style))
    for mode in ("standup", "meeting", "other"):
        for depth in ("brief", "standard", "narrative", "expert"):
            for expert in (False, True):
                for style in ("bullets", "paragraph"):
                    add(Case("adaptive", mode, "Cedar", depth=depth, expert=expert, style=style))
    for mode in ("standup", "meeting"):
        for expert in (False, True):
            for style in ("bullets", "paragraph"):
                add(
                    Case(
                        "adaptive",
                        mode,
                        None,
                        language="es",
                        depth="narrative" if expert else "brief",
                        expert=expert,
                        style=style,
                    )
                )
    return tuple(result)


CASES = cases()


def approved_cases() -> tuple[Case, ...]:
    """Cover every builder, mode, preference, depth and expert path, including interviews."""
    result = {case.id: case for case in CASES}
    for mode in ("interview", "standup", "meeting", "other"):
        for language in ("en", "es"):
            for length in ("default", "concise", "detailed"):
                case = Case("fast", mode, "Cedar", language=language, length=length)
                result[case.id] = case
                for style in ("bullets", "paragraph"):
                    case = replace(case, pass_name="deep", style=style)
                    result[case.id] = case
        for depth in ("brief", "standard", "narrative", "expert"):
            for expert in (False, True):
                for style in ("bullets", "paragraph"):
                    for length in ("default", "concise", "detailed"):
                        case = Case(
                            "adaptive",
                            mode,
                            "Cedar",
                            depth=depth,
                            expert=expert,
                            style=style,
                            length=length,
                        )
                        result[case.id] = case
    for mode in ("standup", "meeting"):
        for expert in (False, True):
            for style in ("bullets", "paragraph"):
                for length in ("default", "concise", "detailed"):
                    case = Case(
                        "adaptive",
                        mode,
                        None,
                        language="es",
                        depth="narrative" if expert else "brief",
                        expert=expert,
                        style=style,
                        length=length,
                    )
                    result[case.id] = case
    return tuple(result.values())


CURRENT_CASES = approved_cases()


def context(case: Case) -> prompts.PromptContext:
    return prompts.PromptContext(
        user_name="Alex",
        mode=case.mode,
        digest_text="[n:d1] Alex maintained Cedar's Redis cache.",
        pack_text="[r:p1] Staff engineer role: reliable systems and mentoring.",
        company=case.company,
        role="Engineer",
        company_digest="[c:c1] Cedar requires independent release review.",
        spoken_language=case.language,
    )


def request_for(case: Case) -> LLMRequest:
    ctx = context(case)
    qtype = "standup_status" if case.mode == "standup" else "technical"
    if case.pass_name == "fast":
        request = prompts.fast_pass(ctx, CALL, QUESTION, qtype, 250, MEMORY)
    elif case.pass_name == "deep":
        request = prompts.deep_pass(
            ctx,
            CALL,
            QUESTION,
            qtype,
            800,
            MEMORY,
            shown="Existing legacy cue.",
            style=case.style,
        )
    else:
        request = prompts.adaptive_pass(
            ctx,
            CALL,
            QUESTION,
            qtype,
            1200,
            MEMORY,
            depth=case.depth,
            expert=case.expert,
            style=case.style,
        )
    return prompts.with_response_length(
        request, case.length, interview_drafting=case.mode == "interview"
    )


def fingerprint(value: object) -> str:
    encoded = json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def input_document() -> dict[str, object]:
    return {
        "cases": [asdict(case) for case in CASES],
        "contexts": [asdict(context(case)) for case in CASES],
        "call": asdict(CALL),
        "memory": MEMORY,
        "question": QUESTION,
        "max_tokens": {"fast": 250, "deep": 800, "adaptive": 1200},
        "legacy_shown": "Existing legacy cue.",
        "qtype": {"standup": "standup_status", "otherwise": "technical"},
    }


def test_original_fixture_keeps_its_registered_inputs() -> None:
    data: dict[str, Any] = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert fingerprint(data) == HISTORICAL_FIXTURE_SHA256
    assert data["schema_version"] == 1
    assert data["baseline_source_sha256"] == BASE_SOURCE_SHA256
    assert data["baseline_commit"] == BASE_COMMIT
    assert data["input_sha256"] == fingerprint(input_document())
    rows = data["payload_sha256"]
    assert isinstance(rows, dict)
    assert len(CASES) == 80
    assert len({case.id for case in CASES}) == 80
    assert set(rows) == {case.id for case in CASES}
    assert all(isinstance(key, str) and isinstance(value, str) for key, value in rows.items())


def test_selected_payloads_across_all_supported_settings() -> None:
    # A single digest pins the evaluated requests without storing full conversations.
    rows = {case.id: asdict(request_for(case)) for case in CURRENT_CASES}
    assert len(rows) == 288
    assert fingerprint(rows) == SELECTED_PAYLOADS_SHA256


@pytest.mark.parametrize("case", CURRENT_CASES, ids=lambda case: case.id)
def test_current_matrix_preserves_sources_preferences_and_budget(case: Case) -> None:
    request = request_for(case)
    ctx = context(case)
    expected_sources = [f"<digest>\n{ctx.digest_text}\n</digest>"]
    if ctx.at_work:
        expected_sources.append(f"<company_digest>\n{ctx.company_digest}\n</company_digest>")
    expected_sources.append(f"<session_pack>\n{ctx.pack_text}\n</session_pack>")
    source_end = 1 + len(expected_sources)
    assert [block.text for block in request.system[1:source_end]] == expected_sources
    assert all(block.cache for block in request.system[1:source_end])
    assert request.max_tokens == {"fast": 250, "deep": 800, "adaptive": 1200}[case.pass_name]
    assert request.json_schema is None
    assert isinstance(request.content, str)
    qtype = "standup_status" if case.mode == "standup" else "technical"
    assert request.content.count(f"Question ({qtype}): {QUESTION}") == 1
    final_check = prompts.ANSWER_FINAL_CHECK
    assert all(final_check not in block.text for block in request.system)
    if case.pass_name == "fast":
        assert final_check not in request.content
    else:
        # The silent instruction follows the question, requested shape and expert
        # guidance once; it must not be copied into evidence or length preferences.
        assert request.content.count(final_check) == 1
        assert request.content.endswith(final_check)
        before_check = request.content.removesuffix(final_check)
        assert f"Question ({qtype}): {QUESTION}" in before_check
        if case.pass_name == "adaptive":
            style_cue = "connected paragraphs" if case.style == "paragraph" else "bullets"
            assert style_cue in before_check
            assert prompts.ADAPTIVE_DEPTHS[case.depth] in before_check
        else:
            assert "Shape:" in before_check
        assert any(
            instruction in final_check
            for instruction in (
                "Check citations, actors, scope, time and certainty against exact entries",
                "Verify personal claims, supplied facts and citations: actor, action, "
                "status, scope and time",
                "Match supplied facts, personal claims and citations to their source actor, "
                "action, status, scope and time",
                "Match supplied facts and citations to exact entries, actors, status, "
                "scope, times and authorities",
                "Match facts/citations to exact entries, actors, stages, scope, time and authority",
            )
        )
        assert any(
            instruction in final_check
            for instruction in (
                "Keep required private notes",
                "Keep private notes and depth",
                "Preserve private notes and depth",
            )
        )
        assert "depth" in final_check
        assert any(
            instruction in final_check
            for instruction in ("Leave this check unspoken", "Keep this check unspoken")
        )
    assert f"<memory>\n{MEMORY[0]}\n</memory>" in request.content
    for tag, value in (
        ("transcript", CALL.recent),
        ("call_summary", CALL.summary),
        ("earlier_answers", CALL.answers),
        ("earlier_suggestions", CALL.suggestions),
    ):
        assert f"<{tag}>\n{value}\n</{tag}>" in request.content
    if case.pass_name == "deep":
        assert "<shown_cues>\nExisting legacy cue.\n</shown_cues>" in request.content
    else:
        assert "<shown_cues>" not in request.content
    assert all(CALL.suggestions not in block.text for block in request.system)
    assert all("{user_name}" not in block.text for block in request.system)
    if case.length == "default":
        assert len(request.system) == source_end
    else:
        assert len(request.system) == source_end + 1
        preference = request.system[-1]
        assert not preference.cache
        assert preference.text.count(f"User response-length preference: {case.length}.") == 1
        assert "preserving the requested format, evidence rules and correctness" in preference.text
    if case.pass_name == "adaptive" and case.mode == "standup" and case.company:
        assert request.system[0].text.count(NEW_READINESS.format(user_name="Alex")) == 1
