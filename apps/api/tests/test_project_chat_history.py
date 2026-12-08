"""Real API, account-scoped keys, shared profiles and late updates to Project AI history."""

from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest

from copilot_api.testing import Api
from copilot_core import profiles
from copilot_core.auth import Principal
from copilot_core.db import user_tx

pytestmark = pytest.mark.stack
BASE = "/v1/project-chat-history"


async def connector(api, headers):
    result = await api.client.post(
        "/v1/work-connectors",
        headers=headers,
        json={"label": "Office", "project_label": "Cedar", "agent": "codex"},
    )
    assert result.status_code == 201, result.text
    return result.json()["id"]


def exchange(cid):
    return {
        "connectorId": cid,
        "turnId": str(uuid4()),
        "jobId": str(uuid4()),
        "revision": 1,
        "writer": str(uuid4()),
        "attempt": 0,
        "startedAt": int(datetime.now(UTC).timestamp() * 1000),
        "source": "user",
        "agent": "Codex",
        "project": "Cedar",
        "question": "Where is the private rollout?",
        "status": "completed",
        "answer": "Route Cedar traffic through the east pool.",
    }


async def put(api, headers, sid, turn, standalone=True):
    return await api.client.put(
        f"{BASE}/{sid}/turns/{turn['turnId']}",
        headers=headers,
        json={"destination": "server", "standalone": standalone, "turn": turn},
    )


async def test_archive_cross_device_order_and_deletion(api: Api):
    uid, owner = api.user()
    oid, other = api.user()
    cid = await connector(api, owner)
    assert (await api.client.get(BASE)).status_code == 401
    assert (await api.client.get(BASE, headers=other)).json() == {"groups": []}
    person = str(uuid4())
    workspace = await profiles.ensure(api.svc.pool, Principal(uid, "Owner", None), person, "Work")
    await profiles.ensure(api.svc.pool, Principal(oid, "Colleague", None), person, "Work")
    auth = {**owner, "x-copilot-profile": str(workspace)}
    guest = {**other, "x-copilot-profile": str(workspace)}
    sid = uuid4()
    done = exchange(cid)
    turn = {**done, "status": "queued", "answer": None}
    url = f"{BASE}/{sid}/turns/{turn['turnId']}"
    no_consent = await api.client.put(url, headers=auth, json={"standalone": True, "turn": turn})
    assert no_consent.status_code == 422
    assert (await put(api, guest, sid, turn)).status_code == 404
    running = {**turn, "status": "running", "answer": "Route", "revision": 3}
    for version in [turn, running, {**running, "answer": "R", "revision": 7}, done, done, running]:
        r = await put(api, auth, sid, version)
        assert r.status_code == 204, r.text
    assert (await api.client.get(BASE, headers=owner)).json() == {"groups": []}
    assert (await api.client.get(BASE, headers=guest)).json() == {"groups": []}
    assert (await api.client.get(f"{BASE}/{sid}", headers=guest)).json() == {"turns": []}
    api.svc.crypto.forget(uid)
    result = await api.client.get(f"{BASE}/{sid}", headers=auth)
    assert "no-store" in result.headers["cache-control"]
    assert [t["answer"] for t in result.json()["turns"]] == [done["answer"]]
    [group] = (await api.client.get(BASE, headers=auth)).json()["groups"]
    assert (group["sessionId"], group["question"], group["count"]) == (
        str(sid),
        turn["question"],
        1,
    )
    row = await api.admin.fetchrow("select * from app.project_chat_turns where session_id=$1", sid)
    assert row
    assert turn["question"].encode() not in row["snapshot_enc"]
    assert await api.admin.fetchval(
        "select 1 from app.account_keys where account_id=$1 and version=$2", uid, row["key_version"]
    )
    async with user_tx(api.svc.pool, workspace, actor_account_id=oid) as conn:
        assert not await conn.fetch("select * from app.project_chat_turns")
    # Shared workspace readers cannot open or decide the originating account's suggestion.
    company = await api.client.post("/v1/employers", headers=auth, json={"name": "Cedar Labs"})
    assert company.status_code == 201, company.text
    proposed = await api.client.post(
        url + "/knowledge",
        headers=auth,
        json={
            "employerId": company.json()["id"],
            "connectorId": cid,
        },
    )
    assert proposed.status_code == 200, proposed.text
    pid = proposed.json()["proposalId"]
    params = {"employer_id": company.json()["id"]}
    assert (await api.client.get("/v1/proposals", headers=guest, params=params)).json() == {
        "proposals": []
    }
    assert (await api.client.post(f"/v1/proposals/{pid}/approve", headers=guest)).status_code == 404
    for group_id in (sid, uuid4()):
        assert (await api.client.delete(f"{BASE}/{group_id}", headers=auth)).status_code == 204
        assert (await put(api, auth, group_id, done)).status_code == 204
        assert (await api.client.get(f"{BASE}/{group_id}", headers=auth)).json() == {"turns": []}


async def test_opted_in_device_project_history_without_pairing(api: Api):
    _, owner = api.user()
    _, guest = api.user()
    sid, cid = uuid4(), uuid4()
    turn = exchange(str(cid))
    url = f"{BASE}/{sid}/turns/{turn['turnId']}"
    assert (await put(api, owner, sid, turn)).status_code == 404
    result = await api.client.put(
        url,
        headers=owner,
        json={"destination": "server", "standalone": True, "localAgent": True, "turn": turn},
    )
    assert result.status_code == 204, result.text
    [saved] = (await api.client.get(f"{BASE}/{sid}", headers=owner)).json()["turns"]
    assert saved["answer"] == turn["answer"]
    assert (await api.client.get(f"{BASE}/{sid}", headers=guest)).json() == {"turns": []}
    assert not await api.admin.fetchval("select 1 from app.work_connectors where id=$1", cid)
    company = await api.client.post("/v1/employers", headers=owner, json={"name": "Cedar"})
    result = await api.client.post(
        url + "/knowledge", headers=owner, json={"employerId": company.json()["id"]}
    )
    assert result.status_code == 200, result.text


async def test_review_and_correct_answered_evidence(api: Api):
    _, auth = api.user()
    cid = await connector(api, auth)
    eid = (await api.client.post("/v1/employers", headers=auth, json={"name": "Fernhill"})).json()[
        "id"
    ]
    sid = uuid4()
    turn = exchange(cid)
    url = f"{BASE}/{sid}/turns/{turn['turnId']}/knowledge"
    assert (
        await put(api, auth, sid, {**turn, "status": "running", "answer": "Route"})
    ).status_code == 204
    assert (await api.client.post(url, headers=auth, json={"employerId": eid})).status_code == 409
    assert (await put(api, auth, sid, turn)).status_code == 204
    assert (await api.client.post(url, headers=auth, json={})).status_code == 422

    async def propose(target=None):
        resp = await api.client.post(
            url, headers=auth, json={"employerId": eid, "targetNodeId": target}
        )
        assert resp.status_code == 200, resp.text
        return resp.json()["proposalId"]

    pid = await propose()
    assert await propose() == pid
    row = await api.admin.fetchrow("select * from app.memory_proposals where id=$1", UUID(pid))
    assert row
    assert turn["answer"] not in row["payload"]
    proposals = (
        await api.client.get("/v1/proposals", headers=auth, params={"employer_id": eid})
    ).json()["proposals"]
    [p] = proposals
    assert p["source"]["origin"] == "manual"
    assert p["action"] == "create"
    assert p["summary"] == turn["answer"]
    assert not await api.admin.fetchval(
        "select exists(select from app.memory_nodes where employer_id=$1)", UUID(eid)
    )
    accepted = await api.client.post(f"/v1/proposals/{pid}/approve", headers=auth)
    assert accepted.status_code == 200, accepted.text
    node = accepted.json()["node_id"]
    correct = await propose(node)
    fixed = await api.client.post(
        f"/v1/proposals/{correct}/approve",
        headers=auth,
        json={"summary": "Cedar uses the east pool."},
    )
    assert fixed.status_code == 200
    assert fixed.json()["node_id"] == node
    assert (
        await api.admin.fetchval("select summary from app.memory_nodes where id=$1", UUID(node))
        == "Cedar uses the east pool."
    )
    another = exchange(cid)
    assert (await put(api, auth, sid, another)).status_code == 204
    stale = (
        await api.client.post(
            f"{BASE}/{sid}/turns/{another['turnId']}/knowledge",
            headers=auth,
            json={"employerId": eid, "targetNodeId": node},
        )
    ).json()["proposalId"]
    await api.client.patch(f"/v1/memory/{node}", headers=auth, json={"summary": "Updated by hand."})
    assert (
        await api.client.post(f"/v1/proposals/{stale}/approve", headers=auth)
    ).status_code == 409
    # A second attempt replaces the citation. Any pending review using that answer is retired.
    retry = {**another, "attempt": 1, "jobId": str(uuid4()), "status": "queued", "answer": None}
    assert (await put(api, auth, sid, retry)).status_code == 204
    assert not await api.admin.fetchval(
        "select exists(select from app.memory_proposals where id=$1)", UUID(stale)
    )
    assert (await api.client.delete(f"{BASE}/{sid}", headers=auth)).status_code == 204
    assert not await api.admin.fetchval(
        "select exists(select from app.memory_proposals where id=$1)", UUID(stale)
    )
    assert (
        await api.admin.fetchval("select title from app.memory_nodes where id=$1", UUID(node))
        == turn["question"]
    )


async def test_ended_meeting_late_delivery_and_retention(api: Api):
    uid, auth = api.user()
    cid = await connector(api, auth)
    eid = UUID(
        (await api.client.post("/v1/employers", headers=auth, json={"name": "Fernhill"})).json()[
            "id"
        ]
    )
    sid, other = uuid4(), uuid4()
    for session, allowed in ((sid, True), (other, False)):
        await api.admin.execute(
            """insert into app.sessions (id,user_id,created_by_account_id,mode,store_transcript,
                 started_at,ended_at,employer_id,project_evidence_allowed)
               values ($1,$2,$2,'meeting',true,now(),now(),$3,$4)""",
            session,
            uid,
            eid,
            allowed,
        )
    turn = exchange(cid)
    assert (await put(api, auth, uuid4(), turn, False)).status_code == 409
    for session in (sid, other):
        for status in ("running", "completed", "completed"):
            response = await put(api, auth, session, {**turn, "status": status}, False)
            assert response.status_code == 204, response.text
    tasks = api.take("session.project_evidence")
    assert [job["payload"]["session_id"] for job in tasks] == [str(sid)]
    proposal = await api.client.post(
        f"{BASE}/{sid}/turns/{turn['turnId']}/knowledge", headers=auth, json={}
    )
    assert proposal.status_code == 200, proposal.text
    assert (await api.client.delete(f"{BASE}/{sid}", headers=auth)).status_code == 204
    assert len(api.take("session.project_evidence")) == 1
    assert (await api.client.delete(f"{BASE}/{sid}", headers=auth)).status_code == 204
    assert not api.take("session.project_evidence")
    await api.admin.execute("delete from app.sessions where id=any($1::uuid[])", [sid, other])
    assert not await api.admin.fetchval(
        "select exists(select from app.project_chat_groups where session_id=any($1::uuid[]))",
        [sid, other],
    )
    assert (await put(api, auth, other, turn, False)).status_code == 409
    assert (await api.client.get(f"{BASE}/{other}", headers=auth)).json() == {"turns": []}
