import json
from collections.abc import AsyncIterator

from copilot_evals.benchdata import BENCH_DIR, EvidenceSource, load_script
from copilot_evals.detector_eval import Case, cases, eval_model


def test_project_routing_replays_independent_contexts_for_the_same_followup():
    benchmark = cases(load_script(BENCH_DIR / "project_routing.toml"), "Morgan Reed")
    assert {c.id: c.expected_source for c in benchmark} == {
        "general": "regular",
        "project": "project",
        "project_followup": "project",
        "general_followup": "regular",
        "answered_in_meeting": "regular",
        "verify_against_record": "project",
        "implementation_explained": "regular",
        "implementation_file_missing": "project",
        "locate_private_check": "project",
        "follow_internal_name": "project",
        "already_named_screen_action": "regular",
        "private_ui_location": "project",
    }
    assert all(c.should_fire and "Morgan" in c.turns for c in benchmark)
    project, general = benchmark[2:4]
    assert project.text == general.text == "How does that work?"
    assert "private Finch" in project.transcript
    assert "for training" in general.transcript
    assert "Finch" not in general.transcript
    explained, missing_file = benchmark[6:8]
    assert explained.transcript == missing_file.transcript
    assert all(c.expected_source is None for c in cases(load_script(), "Alex Rivera"))


async def test_route_metrics_count_effective_sends_and_flag_missing_source_separately():
    rows: list[tuple[str, EvidenceSource | None, dict[str, str]]] = [
        ("false-send", "regular", {"answer": "technical", "source": "project"}),
        ("regular", "project", {"answer": "technical", "source": "regular"}),
        ("unknown-project", "project", {"answer": "technical"}),
        ("unknown-regular", "regular", {"answer": "technical"}),
        ("no-card", "project", {"answer": "none"}),
        ("correct", "project", {"answer": "technical", "source": "project"}),
        ("unlabeled", None, {"answer": "technical"}),
    ]
    benchmark = [Case(key, key, "", True, None, expected_source=source) for key, source, _ in rows]
    results = iter(payload for _, _, payload in [*rows, *rows, rows[-1]])

    class RecordedResponses:
        async def stream(self, *_args: object) -> AsyncIterator[str]:
            yield json.dumps(next(results))

    report = await eval_model(RecordedResponses(), "example-model", benchmark, 2, "Alex", None)
    assert report["errors"] == 0
    assert report["misses"] == {"no-card": 2}
    assert report["project_routing"] == {
        "scored": 12,
        "false_project_sends": {"false-send": 2},
        "missed_project_lookups": {"regular": 2, "unknown-project": 2, "no-card": 2},
        "absent_source": {"unknown-project": 2, "unknown-regular": 2},
    }
    legacy = await eval_model(
        RecordedResponses(), "example-model", [benchmark[-1]], 1, "Alex", None
    )
    assert legacy["accuracy"] == 1
    assert "project_routing" not in legacy
