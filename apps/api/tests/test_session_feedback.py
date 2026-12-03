"""Post-session helpfulness votes, their ownership, and the staff-only report."""

import asyncio
import hashlib
import json
from datetime import UTC, datetime
from uuid import uuid4

import asyncpg
import httpx2
import pytest

from copilot_api.testing import Api
from copilot_core.auth import Principal
from copilot_core.careeros import CareerOsClient

pytestmark = pytest.mark.stack


async def test_host_votes_after_answers_are_flushed_and_only_staff_reads_them(
    api: Api, monkeypatch
) -> None:
    host, host_auth = api.user()
    member, member_auth = api.user()
    for headers in (host_auth, member_auth):
        assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    # The host ran a session in a shared workspace owned by somebody else.
    await api.admin.execute(
        "insert into app.profiles(id,user_id,career_os_user_id,name) values($1,$2,$3,'Shared')",
        member, host, f"shared-{member}",
    )  # fmt: skip
    await api.admin.execute(
        "insert into app.workspace_memberships(workspace_id,account_id,role)"
        " values($1,$2,'editor')",
        member, host,
    )  # fmt: skip
    shared = {**host_auth, "X-Copilot-Profile": str(member)}
    sid, qid = uuid4(), uuid4()
    now = datetime.now(UTC)
    await api.admin.execute(
        "insert into app.sessions(id,user_id,created_by_account_id,mode,admission_state,"
        " store_transcript,started_at) values($1,$2,$3,'standup','closing',false,$4)",
        sid, member, host, now,
    )  # fmt: skip
    session = f"/v1/sessions/{sid}"
    vote = session + "/answer-helpfulness"
    assert (await api.client.put(vote, json={"rating": "yes"})).status_code == 401
    for credentials in (host_auth, member_auth):
        assert (
            await api.client.put(vote, headers=credentials, json={"rating": "yes"})
        ).status_code == 404
    waiting = await api.client.put(vote, headers=shared, json={"rating": "yes"})
    assert waiting.status_code == 409
    assert waiting.headers["retry-after"] == "3"
    await api.admin.execute(
        "update app.sessions set ended_at=$2,admission_state='ended' where id=$1", sid, now
    )
    assert (await api.client.put(vote, headers=shared, json={"rating": "yes"})).status_code == 422
    await api.admin.execute(
        "insert into app.questions(id,user_id,session_id,type,addressed_to_user,"
        " speculative_kept,detected_at)"
        " values($1,$2,$3,'other',true,false,$4)", qid, member, sid, now,
    )  # fmt: skip
    await api.admin.execute(
        "insert into app.answers(id,question_id,user_id,pass,model,tier,latency_ms)"
        " values($1,$2,$3,'fast','fixture','standard','{}')", uuid4(), qid, member,
    )  # fmt: skip
    assert (await api.client.put(vote, headers=shared, json={"rating": "yes"})).status_code == 422
    await api.admin.execute("update app.questions set speculative_kept=true where id=$1", qid)
    assert (
        await api.client.put(vote, headers=shared, json={"rating": "invalid"})
    ).status_code == 422
    assert (await api.client.put(vote, headers=shared, json={"rating": "no"})).status_code == 204
    assert (
        await api.client.put(vote, headers=shared, json={"rating": "partially"})
    ).status_code == 204
    saved = await api.admin.fetchrow(
        "select user_id,submitted_at from app.session_answer_feedback where session_id=$1", sid
    )
    assert saved is not None
    assert saved["user_id"] == member
    submitted = saved["submitted_at"]
    assert all(
        r.status_code == 204
        for r in await asyncio.gather(
            *(api.client.put(vote, headers=shared, json={"rating": "partially"}) for _ in range(2))
        )
    )
    assert (
        await api.admin.fetchval(
            "select submitted_at from app.session_answer_feedback where session_id=$1", sid
        )
        == submitted
    )
    # Votes cannot be read from a customer session, a customer transaction, or the survey URL.
    for path in (session, "/v1/sessions", vote):
        reply = await api.client.get(path, headers=shared)
        if path == vote:
            assert reply.status_code == 405
        else:
            assert reply.status_code == 200
            assert "partially" not in reply.text
            assert "answer_helpfulness" not in reply.text
    for sql in (
        "select * from app.session_answer_feedback",
        "select app.staff_session_answer_feedback()",
    ):
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            async with api.svc.tx(Principal(host, "", None)) as conn:
                await conn.fetch(sql)

    report_path = "/v1/admin/session-feedback"
    assert (await api.client.get(report_path, headers=shared)).status_code == 401
    report_ticket = "s" * 43
    issued = {report_ticket: hashlib.sha256(f"GET\n{report_path}\n".encode()).hexdigest()}

    def redeem(request: httpx2.Request) -> httpx2.Response:
        token = request.headers["Authorization"].removeprefix("Bearer ")
        signed = issued.pop(token, None)
        if signed and json.loads(request.content)["requestHash"] == signed:
            return httpx2.Response(200, json={"actor": "authorized-staff"})
        return httpx2.Response(401)

    monkeypatch.setattr(
        api.svc,
        "career_os",
        CareerOsClient("https://hub.test", transport=httpx2.MockTransport(redeem)),
    )
    monkeypatch.setattr(api.svc.settings, "career_os_sign_in", True)
    staff = {"X-HubRuby-Model-Route-Ticket": report_ticket}
    reply = await api.client.get(report_path, headers=staff)
    assert reply.status_code == 200, reply.text
    assert reply.headers["cache-control"] == "private, no-store"
    report = reply.json()
    assert report["counts"] == {"yes": 0, "no": 0, "partially": 1}
    assert report["days"] == 30
    assert len(report["recent"]) == 1
    [record] = report["recent"]
    assert set(record) == {"submitted_at", "mode", "rating"}
    assert record["mode"] == "meeting"
    assert record["rating"] == "partially"
    assert datetime.fromisoformat(record["submitted_at"]) == submitted
    assert (await api.client.get(report_path, headers=staff)).status_code == 401
    issued[report_ticket] = hashlib.sha256(b"GET\n/v1/admin/model-routes\n").hexdigest()
    assert (await api.client.get(report_path, headers=staff)).status_code == 401

    await api.admin.execute(
        "update app.session_answer_feedback set submitted_at=now()-interval '31 days'"
        " where session_id=$1",
        sid,
    )
    issued[report_ticket] = hashlib.sha256(f"GET\n{report_path}\n".encode()).hexdigest()
    assert (await api.client.get(report_path, headers=staff)).json() == {
        "days": 30,
        "counts": {"yes": 0, "partially": 0, "no": 0},
        "recent": [],
    }
    await api.admin.execute("delete from app.sessions where id=$1", sid)
    assert not await api.admin.fetchval(
        "select exists(select 1 from app.session_answer_feedback where session_id=$1)", sid
    )
