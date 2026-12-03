"""Resume evidence that must survive the worker's bounded projection into interview answers."""

import json
from datetime import UTC, datetime
from hashlib import sha256
from unittest.mock import AsyncMock
from uuid import UUID

import pytest

from copilot_core.packs import short_ids
from copilot_worker import memory


async def test_existing_memory_gets_a_new_stable_rebuild_key():
    conn = AsyncMock()
    changed_at = datetime(2023, 1, 1, tzinfo=UTC)
    node_id = UUID(int=12)
    conn.fetch.return_value = [{"id": node_id, "updated_at": changed_at}]
    owner, version = UUID(int=20), UUID(int=21)
    old_key = sha256(f"{node_id}:{changed_at.isoformat()};".encode()).hexdigest()[:16]
    new_key = await memory.memory_version(conn, owner, version)
    assert new_key != old_key
    assert await memory.memory_version(conn, owner, version) == new_key
    assert conn.fetch.call_args.args[1:] == (owner, version)
    assert await memory.memory_version(conn, owner) == new_key
    assert conn.fetch.call_args.args[1:] == (owner, None)
    conn.fetch.return_value[0]["updated_at"] = changed_at.replace(day=2)
    assert await memory.memory_version(conn, owner, version) != new_key


def node(number, kind, title, summary, body):
    return {"id": UUID(int=number), "kind": kind, "title": title, "summary": summary, "body": body}


def fixture_nodes():
    return [
        node(1, "role", "Venue assistant", "Supported event staff.", {}),
        node(
            2,
            "project",
            "Matinee move",
            "Move the performance indoors.",
            {"contribution": "Mapped the entrances.", "outcome": "Friday matinees stayed outside."},
        ),
        node(
            3,
            "story",
            "Queue tags",
            "Tried a separate line.",
            {
                "situation": "People queued twice.",
                "task": "Count returns; Jo owned the change.",
                "action": "Compared the two queues.",
                "result": "Recommended a single line.",
                "metrics": ["Nine repeat trips before the trial.", "Four during it."],
            },
        ),
        node(4, "skill", "Stage lighting", "Stage lighting", {}),
    ]


def render(nodes):
    digest = memory.render_digest("Mina", nodes, today="2022-02-02")
    assert digest is not None
    return digest


def test_explicit_project_outcome_and_story_assignment_and_measurements():
    nodes = fixture_nodes()
    digest = render(nodes)
    lines = digest.text.splitlines()
    project, story = (
        next(line for line in lines if title in line) for title in ("Matinee move", "Queue tags")
    )
    assert "Outcome: Friday matinees stayed outside." in project
    assert "Task: Count returns; Jo owned the change." in story
    assert "Metric: Nine repeat trips before the trial." in story
    assert "Metric: Four during it." in story
    assert "Count returns" not in project
    assert "Friday matinees" not in story
    ids = short_ids([n["id"] for n in nodes])
    assert digest.refs[ids[nodes[1]["id"]]].label == "Matinee move"
    assert digest.refs[ids[nodes[2]["id"]]].label == "Queue tags"
    assert render(nodes) == digest
    for n in nodes:
        n["body"] = json.dumps(n["body"])
    assert render(nodes) == digest


def test_complete_fields_use_only_remaining_budget(monkeypatch):
    nodes = fixture_nodes()
    project, story = nodes[1]["body"], nodes[2]["body"]
    project.pop("outcome")
    story.pop("task")
    story.pop("metrics")
    previous = render(nodes)
    amount = "6 additional seats."
    monkeypatch.setattr(memory, "DIGEST_MAX_CHARS", len(previous.text) + len(" Metric: " + amount))
    project["outcome"] = "Many observations. " * 20
    story["task"] = "Long assignment. " * 20
    story["metrics"] = [amount]
    result = render(nodes)
    assert result.text.replace(" Metric: " + amount, "") == previous.text
    assert len(result.text) == memory.DIGEST_MAX_CHARS
    assert result.refs == previous.refs
    monkeypatch.setattr(memory, "DIGEST_MAX_CHARS", len(previous.text))
    assert render(nodes) == previous


@pytest.mark.parametrize("metrics", [None, "", [" ", None], {"number": "3"}])
def test_absent_and_legacy_detail_fields_are_optional(metrics):
    nodes = fixture_nodes()
    nodes[1]["body"].pop("outcome")
    story = nodes[2]["body"]
    story.pop("task")
    story.pop("metrics")
    previous = render(nodes)
    nodes[1]["body"]["outcome"] = "  "
    story.update(task=None, metrics=metrics)
    assert render(nodes) == previous


def test_two_stories_retain_qualifiers_and_supplemental_citations_cannot_expose_a_cut_node(
    monkeypatch,
):
    nodes = fixture_nodes()
    excluded = node(5, "story", "Outside the budget", "unabridged " * 400, {})
    nodes.append(excluded)
    ids = short_ids([n["id"] for n in nodes])
    id_text = "[" + ids[excluded["id"]] + "]"
    nodes[2]["body"]["metrics"] = ["About nine; never ten.", "About nine; never ten."]
    nodes[2]["body"]["task"] = "Compare a label containing " + id_text
    monkeypatch.setattr(memory, "DIGEST_MAX_CHARS", 1000)
    result = render(nodes)
    assert result.text.count("Metric: About nine; never ten.") == 1
    assert id_text in result.text
    assert ids[excluded["id"]] not in result.refs
    assert "Outside the budget" not in result.text
