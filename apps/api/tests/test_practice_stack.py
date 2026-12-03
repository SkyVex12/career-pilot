"""Practice persistence and idempotency with deterministic model fixtures."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest

from copilot_api.routes import ask, practice
from copilot_api.testing import Api
from copilot_core import practice as core

pytestmark = pytest.mark.stack


async def test_practice_lifecycle_and_isolation(api: Api, monkeypatch):
    account, headers = api.user()
    _, other = api.user()
    monkeypatch.setattr(ask, "retrieve", AsyncMock(return_value=[]))
    complete = AsyncMock(
        side_effect=[
            {
                "plan": ["Examples"],
                "question": "Describe your project",
                "question_kind": "experience",
            },
            {
                "feedback": {
                    "dimensions": dict.fromkeys(core.RUBRIC, 2),
                    "strengths": ["Example"],
                    "improvements": ["Explain your outcome"],
                    "excerpts": ["I built a cache"],
                    "uncertainty": [],
                    "suggested_wording": "I built a cache; [supply outcome].",
                },
                "question": "What was the main tradeoff?",
                "question_kind": "experience",
            },
        ]
    )
    monkeypatch.setattr(practice, "complete", complete)
    setup = {"request_id": str(uuid4()), "topic": "Backend engineering"}
    response = await api.client.post("/v1/practice/sessions", headers=headers, json=setup)
    assert response.status_code == 202, response.text
    sid = response.json()["id"]
    path = f"/v1/practice/sessions/{sid}"
    current = (await api.client.get(path, headers=headers)).json()
    assert current["status"] == "answering"
    assert len(current["questions"]) == 1
    assert (await api.client.post("/v1/practice/sessions", headers=headers, json=setup)).json()[
        "id"
    ] == sid
    assert complete.await_count == 1
    body = {
        "request_id": str(uuid4()),
        "action": "answer",
        "question_id": current["current_question_id"],
        "answer": "I built a cache",
    }
    assert (await api.client.post(path + "/actions", headers=headers, json=body)).status_code == 202
    assert (await api.client.post(path + "/actions", headers=headers, json=body)).status_code == 202
    assert complete.await_count == 2
    current = (await api.client.get(path, headers=headers)).json()
    assert (
        current["questions"][0]["attempts"][0]["feedback"]["rubric_version"] == core.RUBRIC_VERSION
    )
    assert len(current["questions"]) == 2
    assert (await api.client.get(path, headers=other)).status_code == 404
    assert (await api.client.delete(path, headers=other)).status_code == 404
    sealed = await api.admin.fetchval(
        "select state_enc from app.practice_sessions where id=$1", UUID(sid)
    )
    assert b"I built a cache" not in bytes(sealed)
    assert (await api.client.delete(path, headers=headers)).status_code == 204
    assert (
        await api.admin.fetchval(
            "select count(*) from app.practice_operations where user_id=$1", account
        )
        == 0
    )


async def test_unified_history_filters_pages_and_protects_account_private_mocks(
    api: Api, monkeypatch
):
    owner, headers = api.user()
    member, member_headers = api.user()
    for auth in (headers, member_headers):
        assert (await api.client.get("/v1/me", headers=auth)).status_code == 200
    await api.admin.execute(
        "insert into app.profiles(id,user_id,career_os_user_id,name) values($1,$2,$3,'Shared')",
        owner, member, f"shared-{owner}",
    )  # fmt: skip
    await api.admin.execute(
        "insert into app.workspace_memberships(workspace_id,account_id,role)"
        " values($1,$2,'editor')",
        owner, member,
    )  # fmt: skip
    role_id = uuid4()
    await api.admin.execute(
        "insert into app.applications(id,user_id,role,company,jd_text)"
        " values($1,$2,'Engineer','Planets','')", role_id, owner,
    )  # fmt: skip
    monkeypatch.setattr(ask, "retrieve", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        practice,
        "complete",
        AsyncMock(
            return_value={
                "plan": ["Teamwork"],
                "question": "Describe a team project.",
                "question_kind": "experience",
            }
        ),
    )

    async def start(auth, topic, **setup):
        result = await api.client.post(
            "/v1/practice/sessions",
            headers=auth,
            json={"topic": topic, "request_id": str(uuid4()), **setup},
        )
        assert result.status_code == 202, result.text
        return result.json()["id"]

    shared = {**member_headers, "X-Copilot-Profile": str(owner)}
    finished = await start(headers, "Systems design", application_id=str(role_id))
    paused = await start(headers, "Leadership")
    members_shared = await start(shared, "Member in shared workspace")
    members_own = await start(member_headers, "Member's own workspace")
    for sid, action in [(finished, "finish"), (paused, "pause")]:
        result = await api.client.post(
            f"/v1/practice/sessions/{sid}/actions",
            headers=headers,
            json={"request_id": str(uuid4()), "action": action},
        )
        assert result.status_code == 202, result.text
    # The independent session tables can contain identical UUIDs and timestamps.
    at = datetime(2026, 11, 20, tzinfo=UTC)
    await api.admin.execute(
        "update app.practice_sessions set created_at=$1 where id=any($2::uuid[])",
        at, [UUID(finished), UUID(paused)],
    )  # fmt: skip
    await api.admin.execute(
        "insert into app.sessions(id,user_id,mode,started_at,ended_at,store_transcript)"
        " values($1,$2,'meeting',$3,$3,false)", UUID(finished), owner, at,
    )  # fmt: skip
    decrypt = AsyncMock(wraps=api.svc.crypto.decrypt)
    monkeypatch.setattr(api.svc.crypto, "decrypt", decrypt)

    async def history(auth=headers, **params):
        response = await api.client.get("/v1/sessions", headers=auth, params=params)
        assert response.status_code == 200, response.text
        return response

    legacy = (await history()).json()["sessions"]
    assert [(s["id"], s["mode"]) for s in legacy] == [(finished, "meeting")]
    decrypt.assert_not_awaited()
    for order in ("newest", "oldest"):
        selection = {"include_mock": "true", "limit": 1, "include_counts": "true", "order": order}
        seen = []
        cursor = None
        while True:
            decrypt.reset_mock()
            response = await history(**selection, **({"cursor": cursor} if cursor else {}))
            page = response.json()
            assert response.headers["Cache-Control"] == "private, no-store"
            (row,) = page["sessions"]
            assert decrypt.await_count == int(row["mode"] == "mock_interview")
            if row["mode"] == "mock_interview" and row["id"] == finished:
                assert row["title"] == "Systems design"
                assert (row["job_id"], row["company"], row["job_title"]) == (
                    str(role_id),
                    "Planets",
                    "Engineer",
                )
                assert row["ended_at"]
                assert row["practice_status"] == "finished"
                assert row["elapsed_seconds"] >= 0
                assert row["billed_seconds"] == 0
            seen.append((row["id"], row["mode"]))
            if not cursor:
                assert page["counts"] == {"total": 3, "active": 1, "completed": 2}
                for auth, more in ((shared, selection), (headers, {"order": order})):
                    assert (
                        await api.client.get(
                            "/v1/sessions",
                            headers=auth,
                            params={**more, "cursor": page["next_cursor"]},
                        )
                    ).status_code == 422
            else:
                assert "counts" not in page
            cursor = page["next_cursor"]
            if not cursor:
                break
        expected = [(finished, "meeting"), (finished, "mock_interview"), (paused, "mock_interview")]
        assert seen == sorted(expected, reverse=order == "newest")

    active = (await history(kind="mock_interview", state="active")).json()["sessions"]
    assert [(s["id"], s["practice_status"], s["ended_at"]) for s in active] == [
        (paused, "paused", None)
    ]
    completed = (await history(kind="mock_interview", state="completed")).json()["sessions"]
    assert [s["id"] for s in completed] == [finished]
    for auth, expected_id in [(shared, members_shared), (member_headers, members_own)]:
        assert [
            s["id"] for s in (await history(auth, kind="mock_interview")).json()["sessions"]
        ] == [expected_id]
    assert (
        await api.client.delete(f"/v1/practice/sessions/{paused}", headers=headers)
    ).status_code == 204
    fresh = (await history(include_mock="true", include_counts="true")).json()
    assert fresh["counts"] == {"total": 2, "active": 0, "completed": 2}
