import csv
import math
from io import StringIO

import pytest

from evals.bench.screen_share_latency import FIELDS, score


def camera_csv(rows):
    stream = StringIO()
    writer = csv.writer(stream)
    writer.writerow(FIELDS)
    writer.writerows(rows)
    stream.seek(0)
    return stream


def observation(marker, offset, condition="solo", phase="steady", **changes):
    row = {
        "case": "fixture",
        "block": "1",
        "order": "host-first",
        "direction": "host-to-helper",
        "condition": condition,
        "phase": phase,
        "marker": marker,
        "source_frame": 300,
        "visible_frame": "" if offset is None else 300 + offset,
        **changes,
    }
    return [row[name] for name in FIELDS]


def test_nearest_rank_paired_p95_uses_same_case_direction_block_and_phase():
    rows = [observation(i, i + 1) for i in range(20)]
    rows += [observation(i, i + 6, "duplex") for i in range(20)]
    rows += [
        observation(0, 800, "solo", direction="helper-to-host"),
        observation(0, 400, "duplex", case="stress"),
        observation(0, 200, "solo", block="2"),
        observation(0, 8, "duplex", phase="second-start"),
        observation(0, 5, "solo", phase="second-start"),
    ]
    runs = score(camera_csv(rows), 100)["screen_to_screen"]
    steady = next(run for run in runs if run["phase"] == "steady" and run["comparison"] == "paired")
    assert steady["conditions"]["solo"] == {
        "samples": 20,
        "missed": 0,
        "p50_ms": 100,
        "p95_ms": 190,
    }
    assert steady["delta_p95_ms"] == 50
    assert next(run for run in runs if run["phase"] == "second-start")["delta_p95_ms"] == 30
    assert sum(run["delta_p95_ms"] is None for run in runs) == 3


def test_misses_count_as_infinite_and_do_not_turn_a_failed_solo_baseline_into_a_gain():
    rows = [observation(i, 12) for i in range(19)] + [observation(19, None)]
    rows += [observation(i, 12, "duplex") for i in range(18)]
    rows += [observation(i, None, "duplex") for i in (18, 19)]
    rows += [observation(0, None, block="2"), observation(0, 1, "duplex", block="2")]
    first, second = score(camera_csv(rows), 240)["screen_to_screen"]
    assert first["conditions"]["solo"]["p95_ms"] == 50
    assert first["conditions"]["duplex"]["missed"] == 2
    assert first["delta_p95_ms"] == "infinite"
    assert second["delta_p95_ms"] is None
    assert second["comparison"] == "no finite solo baseline"


def test_startup_aggregates_trials_and_preserves_cold_prepared_and_duplex_boundaries():
    rows = [
        observation(1, 12, phase="ttff-cold"),
        observation(1, 72, phase="ttff-cold", block="2"),
        observation(1, 6, phase="ttff-prepared"),
        observation(1, None, "duplex", "ttff-prepared"),
    ]
    result = score(camera_csv(rows), 240)
    assert result["screen_to_screen"] == []
    cold = next(row for row in result["first_visible_frame"] if row["phase"] == "ttff-cold")
    assert (cold["samples"], cold["p50_ms"], cold["p95_ms"]) == (2, 50, 300)
    duplex = next(row for row in result["first_visible_frame"] if row["condition"] == "duplex")
    assert duplex["p95_ms"] == "infinite"


@pytest.mark.parametrize(
    ("rows", "fps", "message"),
    [
        ([], 240, "no observations"),
        ([observation(1, 20)] * 2, 240, "duplicate"),
        ([observation(1, -1)], 240, "invalid camera frame order"),
        (
            [observation(1, 0, order="helper-first", phase="second-start")],
            240,
            "surviving direction",
        ),
        ([observation(1, 10)], math.nan, "finite and positive"),
    ],
)
def test_unusable_measurements_are_rejected(rows, fps, message):
    with pytest.raises(ValueError, match=message):
        score(camera_csv(rows), fps)
