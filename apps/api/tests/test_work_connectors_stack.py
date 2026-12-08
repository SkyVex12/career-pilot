"""The two laptops communicate through the product API and a disposable migrated database."""

import asyncio
from uuid import UUID, uuid4

import pytest

from copilot_api.testing import Api
from copilot_core.db import user_tx

pytestmark = [pytest.mark.stack, pytest.mark.asyncio(loop_scope="session")]
BASE = "/v1/work-connectors"


async def enroll(api, owner, label):
    response = await api.client.post(
        BASE, headers=owner, json={"label": label, "project_label": "Demo", "agent": "codex"}
    )
    assert response.status_code == 201, response.text
    connector = response.json()
    device = {"Authorization": "Bearer " + connector["device_token"]}
    return BASE + "/" + connector["id"], device


async def test_offline_queue_limit_and_agent_failure_recovery(api: Api):
    _, owner = api.user("relay-offline")
    path, device = await enroll(api, owner, "Offline laptop")
    queue = path + "/questions"
    assert (await api.client.get(BASE, headers=owner)).json()["connectors"][0]["online"] is False
    too_long = {"id": str(uuid4()), "question": "x" * 4001}
    assert (await api.client.post(queue, headers=owner, json=too_long)).status_code == 422
    for number in range(8):
        item = {"id": str(uuid4()), "question": f"Meeting question {number}"}
        assert (await api.client.post(queue, headers=owner, json=item)).status_code == 202
    waiting = {"id": str(uuid4()), "question": "Another meeting question"}
    assert (await api.client.post(queue, headers=owner, json=waiting)).status_code == 429
    claimed = (await api.client.post(path + "/poll", headers=device)).json()["job"]
    detail = queue + "/" + claimed["id"]
    failed = {"lease_token": claimed["lease_token"], "error": "Agent needs sign-in"}
    assert (
        await api.client.post(detail + "/complete", headers=device, json=failed)
    ).status_code == 204
    result = (await api.client.get(detail, headers=owner)).json()
    assert result["status"] == "failed"
    assert result["answer"] is None
    assert result["error"] == failed["error"]
    changed = {"lease_token": claimed["lease_token"], "answer": "A superseding result"}
    assert (
        await api.client.post(detail + "/complete", headers=device, json=changed)
    ).status_code == 409
    assert (await api.client.post(queue, headers=owner, json=waiting)).status_code == 202


async def test_pair_ask_complete_revoke_and_account_privacy(api: Api):
    _, owner = api.user("relay-owner")
    _, other = api.user("relay-other")
    path, device = await enroll(api, owner, "Work laptop")
    other_path, other_device = await enroll(api, other, "Other laptop")
    second_path, second_device = await enroll(api, owner, "Second project")
    question = {"id": str(uuid4()), "question": "What changed in the billing project?"}
    question_path = path + "/questions/" + question["id"]
    posted = await api.client.post(path + "/questions", headers=owner, json=question)
    assert posted.status_code == 202, posted.text
    assert posted.json()["status"] == "queued"
    assert (
        await api.client.post(path + "/questions", headers=owner, json=question)
    ).json() == posted.json()
    reused = {**question, "question": "Another question"}
    assert (
        await api.client.post(path + "/questions", headers=owner, json=reused)
    ).status_code == 409
    assert (await api.client.get(question_path, headers=other)).status_code == 404
    assert (
        await api.client.post(path + "/questions", headers=other, json=question)
    ).status_code == 404
    for invalid in [owner, other_device, second_device]:
        assert (await api.client.post(path + "/poll", headers=invalid)).status_code == 401
    assert (await api.client.post(other_path + "/poll", headers=other_device)).json() == {
        "job": None
    }
    assert (await api.client.post(second_path + "/poll", headers=second_device)).json() == {
        "job": None
    }

    polls = await asyncio.gather(
        *(api.client.post(path + "/poll", headers=device) for _ in range(2))
    )
    jobs = [response.json()["job"] for response in polls]
    assert jobs.count(None) == 1
    job = next(job for job in jobs if job)
    assert job["id"] == question["id"]
    assert job["question"] == question["question"]
    connectors = (await api.client.get(BASE, headers=owner)).json()["connectors"]
    assert next(item for item in connectors if item["id"] == path.split("/")[-1])["online"]
    assert all("device_token" not in item for item in connectors)
    assert (await api.client.get(question_path, headers=owner)).json()["status"] == "running"
    result = {"lease_token": job["lease_token"], "answer": "The reconciliation job now retries."}
    for _ in range(2):
        assert (
            await api.client.post(question_path + "/complete", headers=device, json=result)
        ).status_code == 204
    assert (await api.client.get(question_path, headers=owner)).json() == {
        "id": question["id"],
        "status": "completed",
        "answer": result["answer"],
        "error": None,
    }
    row = await api.admin.fetchrow(
        "select * from app.work_connector_questions where id=$1", UUID(question["id"])
    )
    assert row is not None
    assert question["question"].encode() not in row["question_enc"]
    assert result["answer"].encode() not in row["result_enc"]
    other_account = await api.admin.fetchval(
        "select account_id from app.work_connectors where id=$1", UUID(other_path.split("/")[-1])
    )
    # A shared profile must not expose the profile owner's privately paired machines.
    async with user_tx(api.svc.pool, row["account_id"], actor_account_id=other_account) as conn:
        assert not await conn.fetchval(
            "select 1 from app.work_connectors where id=$1", row["connector_id"]
        )
        assert not await conn.fetchval(
            "select 1 from app.work_connector_questions where id=$1", UUID(question["id"])
        )
    assert (await api.client.delete(path, headers=owner)).status_code == 204
    assert (await api.client.post(path + "/poll", headers=device)).status_code == 401
    assert (await api.client.get(question_path, headers=owner)).status_code == 404


async def test_reclaim_and_expire_incomplete_questions(api: Api):
    _, owner = api.user("relay-expiration")
    path, device = await enroll(api, owner, "Test laptop")
    question_id = uuid4()
    url = path + "/questions/" + str(question_id)
    created = await api.client.post(
        path + "/questions",
        headers=owner,
        json={"id": str(question_id), "question": "Project status?"},
    )
    assert created.status_code == 202, created.text
    first = (await api.client.post(path + "/poll", headers=device)).json()["job"]
    await api.admin.execute(
        "update app.work_connector_questions set lease_until=now()-interval '1 second' where id=$1",
        question_id,
    )
    second = (await api.client.post(path + "/poll", headers=device)).json()["job"]
    assert first["id"] == second["id"]
    assert first["lease_token"] != second["lease_token"]
    stale = {"lease_token": first["lease_token"], "answer": "late result"}
    assert (await api.client.post(url + "/complete", headers=device, json=stale)).status_code == 409
    await api.admin.execute(
        "update app.work_connector_questions set expires_at=now()-interval '1 second' where id=$1",
        question_id,
    )
    assert (await api.client.get(url, headers=owner)).json()["status"] == "expired"
    assert (await api.client.post(path + "/poll", headers=device)).json() == {"job": None}
    latest = {"lease_token": second["lease_token"], "error": "agent unavailable"}
    assert (
        await api.client.post(url + "/complete", headers=device, json=latest)
    ).status_code == 409
