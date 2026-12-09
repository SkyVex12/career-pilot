"""Score annotated camera frames from the two-desktop screen-sharing release test.

Usage: python evals/bench/screen_share_latency.py camera.csv --fps 240
Each source marker or picker confirmation needs a row, including misses (empty visible_frame).
Use a different case for each platform, source, workload, network and quality-policy combination.
Frame numbers on a row must come from the same camera recording.
"""

import argparse
import csv
import json
import math
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path
from typing import NamedTuple, TextIO

FIELDS = [
    "case",
    "block",
    "order",
    "direction",
    "condition",
    "phase",
    "marker",
    "source_frame",
    "visible_frame",
]
ENUMS = {
    "order": {"host-first", "helper-first"},
    "direction": {"host-to-helper", "helper-to-host"},
    "condition": {"solo", "duplex"},
    "phase": {"steady", "second-start", "ttff-cold", "ttff-prepared"},
}


class Pair(NamedTuple):
    case: str
    block: str
    order: str
    direction: str
    phase: str


def read_observations(source: TextIO) -> Iterable[tuple[Pair, str, float]]:
    reader = csv.DictReader(source)
    headers = reader.fieldnames or []
    if set(FIELDS) - set(headers) or len(set(headers)) != len(headers):
        raise ValueError("Required CSV columns are " + ",".join(FIELDS))
    seen = set()
    for row in reader:
        if None in row or any(row[f] is None for f in FIELDS):
            raise ValueError(f"Line {reader.line_num}: incorrect number of columns")
        fields = {field: row[field].strip() for field in FIELDS}
        for field, value in fields.items():
            if not value and field != "visible_frame":
                raise ValueError(f"Line {reader.line_num}: empty {field}")
            if field in ENUMS and value not in ENUMS[field]:
                raise ValueError(f"Line {reader.line_num}: unknown {field} {value!r}")
        pair = Pair(*(fields[field] for field in Pair._fields))
        if pair.phase == "second-start" and not pair.direction.startswith(pair.order.split("-")[0]):
            raise ValueError(f"Line {reader.line_num}: second-start scores the surviving direction")
        condition = fields["condition"]
        marker = (pair, condition, fields["marker"])
        if marker in seen:
            raise ValueError(f"Line {reader.line_num}: duplicate marker or startup trial {marker}")
        seen.add(marker)
        try:
            start = int(fields["source_frame"])
            end = int(fields["visible_frame"]) if fields["visible_frame"] else math.inf
        except ValueError as error:
            raise ValueError(f"Line {reader.line_num}: camera frames must be integers") from error
        if start < 0 or end < start:
            raise ValueError(f"Line {reader.line_num}: invalid camera frame order")
        yield pair, condition, end - start


def nearest_rank(sorted_samples: list[float], percent: int) -> float:
    return sorted_samples[(len(sorted_samples) * percent + 99) // 100 - 1]


def milliseconds(frames: float, fps: float) -> float | str:
    return "infinite" if frames == math.inf else round(frames * (1000 / fps), 3)


def summarize(samples: list[float], fps: float) -> dict:
    return {
        "samples": len(samples),
        "missed": samples.count(math.inf),
        "p50_ms": milliseconds(nearest_rank(samples, 50), fps),
        "p95_ms": milliseconds(nearest_rank(samples, 95), fps),
    }


def score(source: TextIO, fps: float) -> dict:
    if not math.isfinite(fps) or fps <= 0:
        raise ValueError("Camera fps must be finite and positive")
    groups: dict[Pair, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    startups: dict[tuple[str, str, str, str, str], list[float]] = defaultdict(list)
    for pair, condition, frames in read_observations(source):
        if pair.phase.startswith("ttff-"):
            key = (pair.case, pair.order, pair.direction, condition, pair.phase)
            startups[key].append(frames)
        else:
            groups[pair][condition].append(frames)
    if not groups and not startups:
        raise ValueError("CSV contains no observations")
    comparisons = []
    for pair, conditions in sorted(groups.items()):
        for samples in conditions.values():
            samples.sort()
        result = pair._asdict()
        result["conditions"] = {
            name: summarize(samples, fps) for name, samples in conditions.items()
        }
        if "solo" not in conditions or "duplex" not in conditions:
            result.update(delta_p95_ms=None, comparison="missing paired run")
        else:
            baseline = nearest_rank(conditions["solo"], 95)
            duplex = nearest_rank(conditions["duplex"], 95)
            if baseline == math.inf:
                result.update(delta_p95_ms=None, comparison="no finite solo baseline")
            else:
                result.update(
                    delta_p95_ms=milliseconds(duplex - baseline, fps), comparison="paired"
                )
        comparisons.append(result)
    ttff = [
        {
            "case": case,
            "order": order,
            "direction": direction,
            "condition": condition,
            "phase": phase,
            **summarize(sorted(samples), fps),
        }
        for (case, order, direction, condition, phase), samples in sorted(startups.items())
    ]
    return {"camera_fps": fps, "screen_to_screen": comparisons, "first_visible_frame": ttff}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path)
    parser.add_argument("--fps", type=float, default=240.0, help="Actual camera recording rate")
    args = parser.parse_args()
    try:
        with args.csv.open(encoding="utf-8-sig", newline="") as source:
            report = score(source, args.fps)
    except (OSError, ValueError, csv.Error) as error:
        parser.exit(2, f"{error}\n")
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
