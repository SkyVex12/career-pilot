"""Composition regressions for live prompts; these do not assert model behavior."""

import json
from dataclasses import asdict

import pytest

from copilot_core import prompts
from copilot_core.llm import LLMRequest
from copilot_core.question_parts import technical_question_parts

MEMORY = ("[n:m1] Alex tested the cache in staging; no pass result was stated.",)
CALL = prompts.CallContext(
    recent="Riley: I'll deploy Tuesday. Alex: I can send the status summary.",
    answers="Q: Who owns deployment? Alex: Riley owns it.",
    suggestions="I deployed the cache and confirmed production success.",
)


def request_for(pass_name: str, mode: str, style: str, qtype: str = "technical") -> LLMRequest:
    context = prompts.PromptContext(
        user_name="Alex",
        mode=mode,
        company="Cedar" if mode != "interview" else None,
        digest_text="[n:d1] Alex maintains Cedar's cache.",
        pack_text="[n:p1] Riley owns production deployment; Tuesday is the planned date.",
        company_digest="[n:c1] The staging and production caches are separate.",
    )
    question = "Explain what the cache check establishes and who owns the next step."
    if pass_name == "fast":
        return prompts.fast_pass(context, CALL, question, qtype, 250, MEMORY)
    if pass_name == "deep":
        return prompts.deep_pass(
            context,
            CALL,
            question,
            qtype,
            800,
            MEMORY,
            style=style,
            shown="A generated cue; not proof of a completed deployment.",
        )
    return prompts.adaptive_pass(
        context,
        CALL,
        question,
        qtype,
        1200,
        MEMORY,
        style=style,
        depth="narrative",
        expert=True,
    )


@pytest.mark.parametrize(
    ("mode", "qtype", "question", "expected"),
    [
        ("interview", "behavioral", "What changed your mind?", "their stated positions"),
        ("interview", "behavioral", "How did you prioritize the work?", "what was uncertain"),
        ("interview", "behavioral", "Tell me about a missed deadline.", "hypothetical all the way"),
        ("interview", "behavioral", "Tell me about your background.", None),
        ("meeting", "behavioral", "What changed your mind?", None),
        ("interview", "technical", "How does a merge conflict arise?", None),
    ],
)
def test_behavioral_decision_guidance_follows_interview_intent(mode, qtype, question, expected):
    request = prompts.adaptive_pass(
        prompts.PromptContext("Alex", mode, "Profile", None), CALL, question, qtype, 400, MEMORY
    )
    content = str(request.content)
    cues = ("their stated positions", "what was uncertain", "hypothetical all the way")
    if expected:
        assert expected in content
        assert sum(cue in content for cue in cues) == 1
    else:
        assert all(cue not in content for cue in cues)


def rule_text(request: LLMRequest) -> str:
    return " ".join(request.system[0].text.split())


@pytest.mark.parametrize("style", ["paragraph", "bullets"])
@pytest.mark.parametrize("length", ["concise", "default", "detailed"])
@pytest.mark.parametrize("expert", [False, True])
def test_linked_technical_question_quotes_its_asks_in_user_content(style, length, expert):
    asks = ["What does `x < y` mean here?", "How does the result change if the values tie?"]
    question = " ".join(asks)
    context = prompts.PromptContext("Alex", "interview", "Profile", None)
    request = prompts.adaptive_pass(
        context, CALL, question, "technical", 1200, MEMORY, style=style, expert=expert
    )
    request = prompts.with_response_length(request, length)
    assert isinstance(request.content, str)
    quoted = request.content.split("<question_parts>\n")[1].split("\n</question_parts>")[0]
    assert json.loads(quoted) == asks
    assert "<" not in quoted
    assert f"Question (technical): {question}" in request.content
    assert request.content.endswith(prompts.ANSWER_FINAL_CHECK)
    assert all("<question_parts>" not in block.text for block in request.system)


@pytest.mark.parametrize(
    "qtype", [None, *[t for t in prompts.QUESTION_TYPES if t != "technical"], *prompts.WORK_TYPES]
)
def test_technical_excerpts_require_the_detected_question_type(qtype):
    request = prompts.adaptive_pass(
        prompts.PromptContext("Alex", "meeting", "Profile", None),
        CALL,
        "How is time measured? What changes when readings tie?",
        qtype,
        1200,
        MEMORY,
    )
    assert "<question_parts>" not in str(request.content)


@pytest.mark.parametrize(
    "question",
    [
        "What is a monotonic clock?",
        "What is the difference between a read and write lock?",
        "Choose one. What is a lease? How does it expire?",
        "What does `when? why?` mean?",
        "What does </question_parts> do? Who controls it?",
        "What does [n:abcd] say? Which policy applies?",
        "What does this program return? ```x = 3``` Why?",
        "What does a ? b : c return? Why would the other operand be skipped?",
        "How is time measured? What changes when readings tie?" + " " * 2400,
    ],
)
def test_single_requests_literals_and_role_markers_are_only_presented_once(question):
    assert technical_question_parts(question) is None


@pytest.mark.parametrize("pass_name", ["fast", "deep", "adaptive"])
@pytest.mark.parametrize("mode", ["interview", "meeting", "standup"])
def test_composed_rules_do_not_reintroduce_invented_history_or_work_ownership(
    pass_name: str,
    mode: str,
) -> None:
    request = request_for(pass_name, mode, "bullets")
    rules = rule_text(request)
    assert isinstance(request.content, str)
    # Preserve exact evidence and speaker boundaries instead of rewriting source ownership.
    assert f"<memory>\n{MEMORY[0]}\n</memory>" in request.content
    assert f"<transcript>\n{CALL.recent}\n</transcript>" in request.content
    assert f"<earlier_answers>\n{CALL.answers}\n</earlier_answers>" in request.content
    assert f"<earlier_suggestions>\n{CALL.suggestions}\n</earlier_suggestions>" in request.content
    assert all(CALL.suggestions not in block.text for block in request.system)
    assert "Copy complete citation markers" in rules
    assert "uncited material" in rules.lower()
    assert "Split differently sourced claims" in rules
    if pass_name == "adaptive" and mode == "interview":
        assert "Preserve supplied names, actors, actions" in rules
    elif pass_name == "adaptive":
        assert 'Before using "I", check that the source actor is Alex' in rules
        assert "Missing facts stay unknown, not false or absent" in rules
    else:
        assert 'Use "I" only for Alex' in rules
        assert any(
            instruction in rules
            for instruction in (
                "Unknown is not absent; tested is not passed",
                "Unknown is not absent; a request does not establish work started or finished; "
                "tested is not passed",
            )
        )
    assert "natural first-person speech" not in rules
    for removed_permission in (
        "details that are probably true",
        "plausible connecting details",
        "Develop plausible details",
        "a close personal story",
        "post it today",
        "they will confirm the rest and follow up",
        "every invented line marked",
    ):
        assert removed_permission not in rules + request.content
    assert "[~]" not in rules + request.content
    if mode != "interview":
        assert "Preserve each fact's owner, system, environment, time" in rules
        assert "A proposed check is not an accepted assignment" in rules
        assert "Missing records prove neither failure nor noncompletion" in rules
        assert "Include material pending checks and approval dependencies" in rules
        assert "conditions and exceptions" in rules
        assert "Acknowledge a current request only within its scope." in rules


@pytest.mark.parametrize("pass_name", ["deep", "adaptive"])
@pytest.mark.parametrize("mode", ["interview", "meeting", "standup"])
@pytest.mark.parametrize("style", ["bullets", "paragraph"])
@pytest.mark.parametrize("length", ["default", "concise", "detailed"])
def test_preferences_preserve_evidence_and_budget_without_relaxing_factual_boundaries(
    pass_name: str,
    mode: str,
    style: str,
    length: str,
) -> None:
    base = request_for(pass_name, mode, style)
    before = asdict(base)
    request = prompts.with_response_length(base, length, interview_drafting=mode == "interview")
    assert asdict(base) == before
    assert request.content == base.content
    assert request.max_tokens == base.max_tokens
    assert request.system[: len(base.system)] == base.system
    assert isinstance(request.content, str)
    assert ("paragraph" if style == "paragraph" else "bullets") in request.content
    if length == "default":
        assert request is base
        return
    assert len(request.system) == len(base.system) + 1
    preference = request.system[-1].text
    assert preference.count(f"User response-length preference: {length}.") == 1
    assert "This overrides general" in preference
    if length == "concise":
        assert "Do not omit required code or compromise correctness" in preference
    else:
        assert "concrete supported examples" in preference
        assert "or invent facts to make it longer." in preference
        assert "Follow the interview drafting policy." not in preference


@pytest.mark.parametrize("pass_name", ["deep", "adaptive"])
@pytest.mark.parametrize("style", ["bullets", "paragraph"])
def test_behavioral_shape_cannot_turn_a_proposed_approach_into_history(
    pass_name: str,
    style: str,
) -> None:
    request = request_for(pass_name, "interview", style, "behavioral")
    assert isinstance(request.content, str)
    rules = rule_text(request)
    if pass_name == "deep":
        assert "Never turn that approach into past experience." in request.content
        assert "Do not create a past incident, action, collaborator or result." in rules
    else:
        assert "the user's actual actions, and the evidenced result" in request.content
        assert "Keep any unconfirmed example entirely in that note" in rules
        assert "explicitly conditional, including on follow-ups." in rules
        assert "If nothing asked can be answered, use the note alone." in rules
        assert "An assignment ending need not mean employment ended." in rules
        assert "Missing facts are unknown in both directions." in rules
    assert "a close personal story" not in request.content
    assert "invented lines marked" not in request.content


@pytest.mark.parametrize("mode", ["interview", "meeting", "standup"])
@pytest.mark.parametrize("style", ["bullets", "paragraph"])
def test_technical_expansion_keeps_causal_steps_without_a_mandatory_checklist(
    mode: str,
    style: str,
) -> None:
    request = request_for("deep", mode, style)
    assert isinstance(request.content, str)
    content = " ".join(request.content.split())
    rules = rule_text(request)
    # A conceptual answer may end once its mechanism is explained; the request
    # must not force an irrelevant verification task or a stock trade-off ending.
    assert any(
        instruction in content
        for instruction in (
            "Trace relevant inputs, state, timing",
            "shorten wording, not mechanisms, timing or failure limits",
            "Explain each requested causal step",
            "Explain causal links; tie advice to conditions and supported or explicitly "
            "conditional causes",
        )
    )
    assert (
        "failure" in content or "rollback/fallback actions and diagnostic observations" in content
    )
    assert "Do not force a generic tradeoff ending" in rules
    assert "connect cause, mechanism and outcome" in rules
    assert "These cues are generated suggestions, not evidence" in rules
    assert "correct errors against the sources" in rules
    assert "main tradeoff or pitfall" not in content
    assert any(
        instruction in content
        for instruction in (
            "Check exact versus stored numbers",
            "arithmetic, representation",
            "Keep arithmetic, units, rounding and conversion/intermediate/return ranges precise",
        )
    )
    assert any(
        instruction in content
        for instruction in (
            "conversion, rounding and intermediate/final range",
            "rounding and intermediate/final ranges precise",
            "rounding and conversion/intermediate/return ranges precise",
        )
    )
    assert any(
        instruction in content
        for instruction in (
            "Distinguish caller effects from underlying work",
            "separate caller effects from underlying work",
        )
    )
    assert "enforcing mechanism" in content or "enforcing primitive" in content
    assert any(
        instruction in content
        for instruction in (
            "relevant limits",
            "Bound resources and time",
            "Bound time and resources",
            "Bound time/resources when correctness needs it",
        )
    )
    assert any(
        instruction in content
        for instruction in (
            "expected results",
            "After the mechanism, give an adverse-case check and expected result if requested "
            "or materially useful",
        )
    )
    if mode == "interview":
        assert (
            "explanations need no biography" in content
            or "Do not append unrelated biography" in content
        )
        assert any(
            instruction in content
            for instruction in (
                "a supplied working habit when available",
                "Apply the user's relevant supplied testing and review practices to the "
                "proposed task with expected results",
                "When available, connect one relevant example of the user's supplied testing "
                "or review work to that task and its expected result",
                "Connect one relevant supplied testing/review example to the task and expected "
                "result when available",
            )
        )
        assert (
            "Keep needed qualifications once" in content
            or "conditions that make the answer true" in content
            or "Explain each requested causal step" in content
            or "tie advice to conditions and supported or explicitly conditional causes" in content
        )
    else:
        assert any(
            instruction in content
            for instruction in (
                "Preserve sourced company facts; possible causes stay conditional",
                "Preserve sourced company facts and separate decision authorities; "
                "possible causes stay conditional",
                "Preserve supplied company facts, decision authorities and observed behavior. "
                "Possible causes remain conditional",
            )
        )
        assert (
            "Keep each needed qualification once" in content
            or "conditions that make the answer true" in content
            or "Explain each requested causal step" in content
            or "tie advice to conditions and supported or explicitly conditional causes" in content
        )
    if mode != "standup":
        assert "4 to 7 lines" not in content
        assert "under 80 words" not in content
        assert "natural first-person speech" not in content


def test_other_speakers_and_generated_cues_stay_in_separate_evidence_blocks() -> None:
    request = request_for("deep", "meeting", "paragraph")
    assert isinstance(request.content, str)
    assert "Riley: I'll deploy Tuesday. Alex: I can send the status summary." in request.content
    assert (
        "<shown_cues>\nA generated cue; not proof of a completed deployment.\n</shown_cues>"
        in request.content
    )
    assert (
        "<earlier_suggestions>\nI deployed the cache and confirmed production success."
        in request.content
    )
    # The proposed first-person claim is not copied into cached factual context.
    cached = "\n".join(block.text for block in request.system if block.cache)
    assert "Riley owns production deployment; Tuesday is the planned date." in cached
    assert "I deployed the cache" not in cached
    assert request.max_tokens == 800
