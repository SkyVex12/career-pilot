"""The tracker loads application and interview summaries together, including older cache state."""

import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, Mock
from uuid import UUID

import fakeredis.aioredis
import pytest

from copilot_api.deps import Services
from copilot_api.routes import applications
from copilot_core import keys, pack_operations
from copilot_core.auth import Principal


@pytest.mark.parametrize("collection", ["applications", "interviews"])
@pytest.mark.parametrize("count", [0, 75])
async def test_catalog_batches_pack_reads_without_changing_metadata(
    collection: str, count: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    uid = UUID(int=1000)
    user = Principal(uid, "Candidate", None)
    ids = [UUID(int=i + 1) for i in range(count)]
    prefix = "job" if collection == "applications" else "interview"
    contexts = [f"{prefix}:{item}" for item in ids]
    pack_ids = [None if i == 0 else str(ids[2] if i == 3 else item) for i, item in enumerate(ids)]
    index = dict(zip(contexts, pack_ids, strict=True))
    durable: dict[str, str] = {}
    values: dict[str, bytes] = {}
    if count:
        durable = {contexts[1]: "done", contexts[2]: "running"}
        for i in (2, 3, 4):
            attempt = pack_operations.operation(uid, str(ids[i]))
            values[pack_operations.pointer(uid, contexts[i])] = attempt.encode()
            if i != 4:  # an expired attempt returns to idle
                values[attempt] = b"queued"
        values[keys.pack(uid, ids[2])] = json.dumps(
            {
                "pack_id": str(ids[2]),
                "user_id": str(uid),
                "mode": "interview",
                "built_at": "2026-11-12T15:00:00Z",
                "digest_version": "1",
                "context": {"round": "technical"},
                "resume_version_id": str(ids[5]),
                "prepared_answers": [{"question": "When?", "talking_points": ["Yesterday"]}],
                "ranked_stories": [
                    {
                        "node_id": str(ids[6]),
                        "short_id": "R1",
                        "title": "Example",
                        "one_liner": "Shipped",
                    }
                ],
            }
        ).encode()

    valkey = fakeredis.aioredis.FakeRedis()
    if count:
        await valkey.mset(values)
        await valkey.hset(keys.pack_index(uid), mapping={c: p for c, p in index.items() if p})
    cache = SimpleNamespace(
        get=Mock(wraps=valkey.get),
        mget=Mock(wraps=valkey.mget),
        hmget=Mock(wraps=valkey.hmget),
    )
    rows = [
        {
            "id": item,
            "job_id": item,
            "round": "technical",
            "starts_at": datetime.now(UTC),
            "pack_id": pack_id,
            "rv": None,
            "company": "Example",
            "role": "Engineer",
            "stage": "applied",
            "session_setup_eligible": True,
            "url": None,
            "source_site": None,
            "note": None,
            "created_at": None,
            "updated_at": None,
            "career_os_application_id": None,
            "tracker_board_id": None,
            "tracker_list_id": None,
        }
        for item, pack_id in zip(ids, pack_ids, strict=True)
    ]

    async def fetch(statement: str, *_args: Any) -> list[dict[str, Any]]:
        if "from app.operations" in statement:
            return [{"context": c, "status": s} for c, s in durable.items()]
        assert "from app.applications a" in statement or "from app.interviews i" in statement
        return rows

    @asynccontextmanager
    async def tx(_user: Principal):
        yield SimpleNamespace(fetch=fetch)

    monkeypatch.setattr(applications, "recover_calendar_selections", AsyncMock())
    svc = cast(Services, SimpleNamespace(valkey=cache, tx=tx))
    if collection == "applications":
        result = await applications.list_applications(svc, user, user)
    else:
        result = await applications.list_interviews(svc, user)
    actual = result[collection]
    assert [item["id"] for item in actual] == list(map(str, ids))
    if count and collection == "applications":
        cache.hmget.assert_called_once_with(keys.pack_index(uid), contexts)
    else:
        cache.hmget.assert_not_called()
    cache.get.assert_not_called()
    assert cache.mget.call_count == (5 if count else 0)  # two state reads and three pack batches
    if not count:
        return

    assert all(len(call.args[0]) <= 32 for call in cache.mget.call_args_list[2:])
    assert len({key for call in cache.mget.call_args_list[2:] for key in call.args[0]}) == 73
    assert actual[0]["pack"]["availability"] == "missing"
    assert actual[1]["pack"]["availability"] == "expired"
    assert actual[1]["pack"]["operation_state"] == "succeeded"
    assert actual[2]["pack"] == {
        "pack_id": str(ids[2]),
        "operation_state": "running",
        "availability": "current",
        "available": True,
        "built_at": "2026-11-12T15:00:00Z",
        "round": "technical",
        "prepared_answers": 1,
        "ranked_stories": 1,
        "resume_version_id": str(ids[5]),
    }
    assert actual[3]["pack"] == {**actual[2]["pack"], "operation_state": "queued"}
    assert actual[4]["pack"]["operation_state"] == "idle"

    states = {contexts[1]: "succeeded", contexts[2]: "running"}
    for item, context in zip(actual, contexts, strict=True):
        assert item["pack"] == await applications.pack_info(
            svc, uid, index[context], context, operation_state=states.get(context)
        )
    assert cache.get.call_count == 149  # preceding per-row implementation on the same data
