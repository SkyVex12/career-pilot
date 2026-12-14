"""The two laptops communicate through the product API and a disposable migrated database."""

import asyncio
import json
from datetime import datetime
from uuid import UUID, uuid4

import pytest
from fastapi import Request
from httpx2 import Response

from copilot_api import work_connector_wake as wake
from copilot_api.testing import Api
from copilot_core.crypto import DecryptError
from copilot_core.db import user_tx

pytestmark = [pytest.mark.stack, pytest.mark.asyncio(loop_scope="session")]
BASE = "/v1/work-connectors"


async def enroll(api, owner, label, **settings):
    response = await api.client.post(
        BASE,
        headers=owner,
        json={"label": label, "project_label": "Demo", "agent": "codex", **settings},
    )
    assert response.status_code == 201, response.text
    connector = response.json()
    device = {"Authorization": "Bearer " + connector["device_token"]}
    return BASE + "/" + connector["id"], device


async def test_remote_tool_approval_wakes_both_laptops_and_scopes_each_decision(
    api: Api, monkeypatch
):
    uid, owner = api.user("approval-owner")
    _, stranger = api.user("approval-stranger")
    path, device = await enroll(api, owner, "Agent laptop")
    question_id = uuid4()
    url = f"{path}/questions/{question_id}"
    challenge_url = url + "/approval"
    decision_url = challenge_url + "/decision"
    question = {"id": str(question_id), "question": "Check our tracker", "delivery": "memory"}
    assert (
        await api.client.post(
            path + "/questions?interactive_approvals=true", headers=owner, json=question
        )
    ).status_code == 202
    lease = (await api.client.post(path + "/poll", headers=device)).json()["job"]["lease_token"]
    request = {
        "approval_id": str(uuid4()),
        "lease_token": lease,
        "server": "tracker",
        "tool": "get_issue",
        "grant_scope": "0123456789abcdef" * 4,
    }
    decision = {"approval_id": request["approval_id"], "decision": "allow"}
    pending = {**decision, "decision": "pending"}
    view = (await api.client.get(url + "?watch=true", headers=owner)).json()
    assert "pending_approval" not in view
    for bad_fields in (
        {"arguments": {"id": 12}},
        {"server": "bad\nserver"},
        {"tool": "x" * 97},
        {"tool": "api/key"},
        {"grant_scope": "AB" * 32},
        {"grant_scope": "a" * 63},
        {"grant_scope": "x" * 64},
    ):
        bad = await api.client.post(challenge_url, headers=device, json=request | bad_fields)
        assert bad.status_code == 422
    assert (await api.client.post(challenge_url, headers=owner, json=request)).status_code == 401
    assert (
        await api.client.post(
            challenge_url, headers=device, json=request | {"lease_token": str(uuid4())}
        )
    ).status_code == 409
    assert (await api.client.post(decision_url, headers=owner, json=decision)).status_code == 409
    assert (await api.client.post(decision_url, headers=stranger, json=decision)).status_code == 404
    assert (await api.client.post(decision_url, headers=device, json=decision)).status_code == 401
    assert (
        await api.client.post(
            decision_url, headers=owner, json=decision | {"decision": "allow_session"}
        )
    ).status_code == 422

    entered = asyncio.Event()
    original_wait = wake.wait

    async def observe(*args):
        entered.set()
        return await original_wait(*args)

    monkeypatch.setattr(wake, "wait", observe)
    monkeypatch.setattr(api, "process_accepted_work", False)
    async with asyncio.TaskGroup() as group:
        read = group.create_task(
            api.client.get(url, headers=owner, params={"watch": True, "after": view["revision"]})
        )
        await asyncio.wait_for(entered.wait(), 3)
        created = await api.client.post(challenge_url, headers=device, json=request)
        assert created.json() == pending
        assert created.headers["Cache-Control"] == "no-store"
        snapshot = (await asyncio.wait_for(read, 2)).json()
    assert snapshot["pending_approval"] == {
        k: request[k] for k in ("approval_id", "server", "tool", "grant_scope")
    }
    assert snapshot["revision"] != view["revision"]
    assert "lease_token" not in snapshot
    assert (await api.client.get(url, headers=stranger)).status_code == 404
    assert (
        await api.client.post(challenge_url, headers=device, json=request | {"tool": "edit_issue"})
    ).status_code == 409
    for rebound in (
        request | {"grant_scope": "ab" * 32},
        {k: v for k, v in request.items() if k != "grant_scope"},
    ):
        assert (
            await api.client.post(challenge_url, headers=device, json=rebound)
        ).status_code == 409
    assert (
        await api.client.post(
            decision_url, headers=owner, json=decision | {"grant_scope": request["grant_scope"]}
        )
    ).status_code == 422
    second = request | {"approval_id": str(uuid4())}
    assert (await api.client.post(challenge_url, headers=device, json=second)).status_code == 409
    record = await api.admin.fetchrow(
        "select approval_enc,approval_key_version from app.work_connector_questions "
        "where account_id=$1 and id=$2",
        uid,
        question_id,
    )
    assert record is not None
    assert record["approval_key_version"] == 0
    assert len(record["approval_enc"]) == 24

    entered.clear()
    async with asyncio.TaskGroup() as group:
        waiting = group.create_task(
            api.client.post(challenge_url + "?wait=true", headers=device, json=request)
        )
        await asyncio.wait_for(entered.wait(), 3)
        accepted = await api.client.post(decision_url, headers=owner, json=decision)
        assert accepted.json() == decision
        assert accepted.headers["Cache-Control"] == "no-store"
        assert (await asyncio.wait_for(waiting, 2)).json() == decision
    assert (await api.client.post(decision_url, headers=owner, json=decision)).json() == decision
    assert (await api.client.post(challenge_url, headers=device, json=request)).json() == decision
    assert "pending_approval" not in (await api.client.get(url, headers=owner)).json()
    assert (
        await api.client.post(decision_url, headers=owner, json=decision | {"decision": "deny"})
    ).status_code == 409
    assert (await api.client.post(challenge_url, headers=device, json=second)).json()[
        "decision"
    ] == "pending"
    assert (await api.client.post(challenge_url, headers=device, json=request)).status_code == 409
    assert (await api.client.post(decision_url, headers=owner, json=decision)).status_code == 409
    denial = {"approval_id": second["approval_id"], "decision": "deny"}
    assert (await api.client.post(decision_url, headers=owner, json=denial)).json() == denial
    assert (await api.client.post(challenge_url, headers=device, json=second)).json() == denial
    completed = await api.client.post(
        url + "/complete", headers=device, json={"lease_token": lease, "answer": "Done"}
    )
    assert completed.status_code == 204
    assert (await api.client.post(decision_url, headers=owner, json=denial)).status_code == 409
    assert (await api.client.post(challenge_url, headers=device, json=second)).status_code == 409


async def test_remote_tool_approval_expires_with_lease_and_rechecks_revocation(api: Api):
    _, owner = api.user("approval-lease")
    path, device = await enroll(api, owner, "Agent laptop")
    question_id = uuid4()
    url = f"{path}/questions/{question_id}"
    assert (
        await api.client.post(
            path + "/questions?interactive_approvals=true",
            headers=owner,
            json={"id": str(question_id), "question": "Test"},
        )
    ).status_code == 202
    lease = (await api.client.post(path + "/poll", headers=device)).json()["job"]["lease_token"]
    request = {
        "approval_id": str(uuid4()),
        "lease_token": lease,
        "server": "tracker",
        "tool": "read",
    }
    decision = {"approval_id": request["approval_id"], "decision": "allow"}
    assert (await api.client.post(url + "/approval", headers=device, json=request)).json()[
        "decision"
    ] == "pending"
    assert (
        "grant_scope" not in (await api.client.get(url, headers=owner)).json()["pending_approval"]
    )
    assert (
        await api.client.post(
            url + "/approval", headers=device, json=request | {"grant_scope": "ab" * 32}
        )
    ).status_code == 409
    await api.admin.execute(
        "update app.work_connector_questions set lease_until=now() where id=$1", question_id
    )
    assert "pending_approval" not in (await api.client.get(url, headers=owner)).json()
    assert (
        await api.client.post(url + "/approval/decision", headers=owner, json=decision)
    ).status_code == 409
    assert (
        await api.client.post(url + "/approval", headers=device, json=request)
    ).status_code == 409
    next_lease = (await api.client.post(path + "/poll", headers=device)).json()["job"][
        "lease_token"
    ]
    assert next_lease != lease
    assert "pending_approval" not in (await api.client.get(url, headers=owner)).json()
    assert (
        await api.client.post(
            url + "/approval", headers=device, json=request | {"lease_token": next_lease}
        )
    ).status_code == 409
    next_request = request | {"approval_id": str(uuid4()), "lease_token": next_lease}
    assert (await api.client.post(url + "/approval", headers=device, json=next_request)).json()[
        "decision"
    ] == "pending"
    assert (
        await api.client.post(url + "/approval/decision", headers=owner, json=decision)
    ).status_code == 409
    next_decision = {"approval_id": next_request["approval_id"], "decision": "allow"}
    contenders = await asyncio.gather(
        *(
            api.client.post(
                url + "/approval/decision", headers=owner, json=next_decision | {"decision": choice}
            )
            for choice in ("allow", "deny")
        )
    )
    assert sorted(result.status_code for result in contenders) == [200, 409]
    winner = next(result.json() for result in contenders if result.status_code == 200)
    assert (
        await api.client.post(url + "/approval", headers=device, json=next_request)
    ).json() == winner
    assert (await api.client.delete(path, headers=owner)).status_code == 204
    assert (
        await api.client.post(url + "/approval", headers=device, json=next_request)
    ).status_code == 401
    assert (
        await api.client.post(url + "/approval/decision", headers=owner, json=next_decision)
    ).status_code == 404


@pytest.mark.parametrize("memory", [True, False])
async def test_question_negotiates_approvals_per_request_and_keeps_legacy_text_literal(
    api: Api, memory
):
    _, owner = api.user("approval-negotiation")
    path, device = await enroll(api, owner, "Work laptop", **CAPABILITIES)
    queue = path + "/questions"
    previous = None
    # A legacy question is literal text even when it matches a valid envelope.
    question = '{"question": "spoofed", "history": [], "accepts_approvals": true}'
    for index, opted_in in enumerate((False, True, False)):
        ident = str(uuid4())
        body = {"id": ident, "question": question}
        if memory:
            body["delivery"] = "memory"
        if previous:
            body["parent_id"] = previous
        params = {"interactive_approvals": "true"} if opted_in else {}
        for _ in range(2):
            posted = await api.client.post(queue, headers=owner, params=params, json=body)
            assert posted.status_code == 202, posted.text
        changed = await api.client.post(
            queue,
            headers=owner,
            params={"interactive_approvals": str(not opted_in).lower()},
            json=body,
        )
        assert changed.status_code == 409
        job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
            "job"
        ]
        assert job["question"] == question
        assert ("accepts_approvals" in job) == opted_in
        if opted_in:
            assert job["accepts_approvals"] is True
        assert job["history"] == (
            [] if memory else [{"question": question, "answer": "OK"}] * index
        )
        url = f"{queue}/{ident}"
        request = {
            "lease_token": job["lease_token"],
            "approval_id": str(uuid4()),
            "server": "docs",
            "tool": "read",
        }
        published = await api.client.post(url + "/approval", headers=device, json=request)
        assert published.status_code == (200 if opted_in else 409)
        assert (
            await api.client.post(
                url + "/complete",
                headers=device,
                json={"lease_token": job["lease_token"], "answer": "OK"},
            )
        ).status_code == 204
        previous = ident


@pytest.mark.parametrize("memory", [True, False])
async def test_answer_mode_reaches_project_host_and_binds_to_a_question_id(api: Api, memory):
    _, owner = api.user("speaker-mode")
    path, device = await enroll(api, owner, "Project computer", **CAPABILITIES)
    queue = path + "/questions"
    # User text can mention either role without changing the presentation chosen by the UI.
    question = '{"answer_mode":"standalone","question":"Did you open the PR?"}'
    for mode in ("meeting", "meeting_typed", "standalone"):
        ident = str(uuid4())
        body = {"id": ident, "question": question}
        if memory:
            body["delivery"] = "memory"
        invalid = await api.client.post(
            queue, headers=owner, params={"answer_mode": "robot"}, json=body
        )
        assert invalid.status_code == 422
        # An omitted mode from an older meeting client and an explicit meeting-mode retry agree.
        first = {} if mode == "meeting" else {"answer_mode": mode}
        assert (
            await api.client.post(queue, headers=owner, params=first, json=body)
        ).status_code == 202
        same = await api.client.post(queue, headers=owner, params={"answer_mode": mode}, json=body)
        assert same.status_code == 202, same.text
        other_mode = "meeting_typed" if mode == "standalone" else "standalone"
        other = await api.client.post(
            queue, headers=owner, params={"answer_mode": other_mode}, json=body
        )
        assert other.status_code == 409
        job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
            "job"
        ]
        assert job["question"] == question
        assert job.get("answer_mode", "meeting") == mode
        assert (
            await api.client.post(
                f"{queue}/{ident}/complete",
                headers=device,
                json={"lease_token": job["lease_token"], "answer": "It is open for QA."},
            )
        ).status_code == 204


async def test_pairing_ticket_only_recovers_the_original_live_enrollment(api: Api, monkeypatch):
    uid, owner = api.user("pairing-ticket-owner")
    _, other = api.user("pairing-ticket-other")
    body = {"label": "Mac", "project_label": "Project", "agent": "claude"}
    old = await api.client.post(BASE, headers=owner, json=body)
    assert old.status_code == 201
    assert "pairing_ticket" not in old.json()
    old_path = f"{BASE}/{old.json()['id']}"
    enrolled = await api.client.post(
        BASE, headers=owner, json={**body, "supports_pairing_ticket": True}
    )
    assert enrolled.status_code == 201
    assert enrolled.headers["Cache-Control"] == "no-store"
    new = enrolled.json()
    path = f"{BASE}/{new['id']}"
    ticket = new["pairing_ticket"]
    token = new["device_token"]
    request = {"pairing_ticket": ticket}
    assert ticket.startswith("wkpt1.")
    assert len(ticket) <= 512
    assert token not in ticket
    assert all(
        "pairing_ticket" not in c and "device_token" not in c
        for c in (await api.client.get(BASE, headers=owner)).json()["connectors"]
    )
    assert (await api.client.post(path + "/resume", json=request)).status_code == 401
    device = {"Authorization": f"Bearer {token}"}
    assert (
        await api.client.post(path + "/resume", headers=device, json=request)
    ).status_code == 401
    assert (
        await api.client.post(path + "/poll", headers={"Authorization": f"Bearer {ticket}"})
    ).status_code == 401

    async def inaccessible_key(*args, **kwargs):
        raise DecryptError("KMS temporarily unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(api.svc.crypto, "key", inaccessible_key)
        assert (
            await api.client.post(path + "/resume", headers=owner, json=request)
        ).status_code == 503

    # Rotate the current encryption key: an existing ticket still opens with its original DEK.
    _, wrapped = await api.svc.crypto.provider.generate_data_key(uid)
    await api.admin.execute(
        "insert into app.account_keys (account_id,version,encrypted_dek) values($1,2,$2)",
        uid,
        wrapped,
    )
    resumed = await api.client.post(path + "/resume", headers=owner, json=request)
    assert resumed.status_code == 200
    assert resumed.json() == {"device_token": token}
    assert resumed.headers["Cache-Control"] == "no-store"
    assert (await api.client.post(path + "/poll", headers=device)).status_code == 200

    async def rejected(url, headers, candidate):
        result = await api.client.post(
            url + "/resume", headers=headers, json={"pairing_ticket": candidate}
        )
        assert result.status_code == 404
        assert result.json() == {
            "detail": "This project connection is no longer available. Connect this project again."
        }
        assert result.headers["Cache-Control"] == "no-store"

    await rejected(path, other, ticket)
    await rejected(old_path, owner, ticket)
    await rejected(old_path, owner, old.json()["device_token"])
    await rejected(path, owner, ticket[:-2] + ("00" if ticket[-2:] != "00" else "ff"))
    await rejected(path, owner, "wkpt1.ffffffff" + ticket[14:])
    await rejected(path, owner, "wkpt1." + "00" * 262)
    await rejected(path, owner, "a" * 5000)

    # Even an authentic ticket loses its authority if the registered bearer hash changes.
    await api.admin.execute(
        "update app.work_connectors set device_token_hash=$2 where id=$1",
        UUID(new["id"]),
        b"replaced",
    )
    await rejected(path, owner, ticket)
    assert (await api.client.delete(path, headers=owner)).status_code == 204
    await rejected(path, owner, ticket)


async def test_submitted_revision_watches_claim_and_catches_up_to_partial_and_final(
    api: Api, monkeypatch
):
    _, owner = api.user("submit-watch")
    path, device = await enroll(api, owner, "Work laptop")
    question = {"id": str(uuid4()), "question": "Which file?", "delivery": "memory"}
    queue = path + "/questions"
    url = f"{queue}/{question['id']}"
    watch = {"watch": "true"}
    submitted = await api.client.post(queue, params=watch, headers=owner, json=question)
    assert submitted.status_code == 202, submitted.text
    queued = submitted.json()
    assert queued["status"] == "queued"
    replayed = await api.client.post(queue, params=watch, headers=owner, json=question)
    assert replayed.json() == queued

    entered = asyncio.Event()
    original = wake.wait

    async def observe(*args):
        entered.set()
        return await original(*args)

    monkeypatch.setattr(wake, "wait", observe)
    # Use the POST's revision directly: this first GET must wait for a change.
    async with asyncio.TaskGroup() as group:
        pending = group.create_task(
            api.client.get(url, params={**watch, "after": queued["revision"]}, headers=owner)
        )
        await asyncio.wait_for(entered.wait(), timeout=3)
        job = (await api.client.post(path + "/poll", headers=device)).json()["job"]
        running = (await asyncio.wait_for(pending, timeout=2)).json()
    assert running["status"] == "running"
    assert running["revision"] != queued["revision"]

    # Updates committed before the next watch opens must be returned immediately.
    entered.clear()
    lease = {"lease_token": job["lease_token"]}
    progressed = await api.client.post(
        url + "/progress", headers=device, json={**lease, "partial_answer": "src/"}
    )
    assert progressed.status_code == 204
    watched = await api.client.get(
        url, params={**watch, "after": running["revision"]}, headers=owner
    )
    partial = watched.json()
    assert partial["partial_answer"] == "src/"
    assert partial["revision"] != running["revision"]
    retry = await api.client.post(queue, params=watch, headers=owner, json=question)
    assert retry.status_code == 202
    assert retry.json() == partial
    completed = await api.client.post(
        url + "/complete", headers=device, json={**lease, "answer": "src/app.py"}
    )
    assert completed.status_code == 204
    watched = await api.client.get(
        url, params={**watch, "after": retry.json()["revision"]}, headers=owner
    )
    final = watched.json()
    assert final["status"] == "completed"
    assert final["answer"] == "src/app.py"
    assert final["revision"] != partial["revision"]
    assert not entered.is_set()


async def test_watch_wakes_on_completion_and_recovers_after_broker_failure(api: Api, monkeypatch):
    _, owner = api.user("question-watch")
    _, other = api.user("question-watch-other")
    path, device = await enroll(api, owner, "Work laptop")
    question_id = str(uuid4())
    url = f"{path}/questions/{question_id}"
    queued = await api.client.post(
        path + "/questions", headers=owner, json={"id": question_id, "question": "Why?"}
    )
    assert queued.status_code == 202
    assert "revision" not in queued.json()
    lease = (await api.client.post(path + "/poll", headers=device)).json()["job"]["lease_token"]
    current = (await api.client.get(url, params={"watch": True}, headers=owner)).json()
    assert current["status"] == "running"
    params = {"watch": True, "after": current["revision"]}

    async def unavailable(*args):
        return None

    with monkeypatch.context() as patch:
        patch.setattr(wake, "cursor", unavailable)
        fallback = await api.client.get(url, headers=owner, params=params)
        assert fallback.status_code == 200
        assert fallback.json()["status"] == "running"
        assert "revision" not in fallback.json()

    entered = asyncio.Event()
    original = wake.wait

    async def observed_wait(*args):
        entered.set()
        return await original(*args)

    monkeypatch.setattr(wake, "wait", observed_wait)
    assert (await api.client.get(url, headers=other, params=params)).status_code == 404
    assert not entered.is_set()
    async with asyncio.TaskGroup() as group:
        pending = group.create_task(api.client.get(url, headers=owner, params=params))
        await asyncio.wait_for(entered.wait(), timeout=3)
        failed = {"lease_token": lease, "error": "Account usage limit reached."}
        assert (
            await api.client.post(url + "/complete", headers=device, json=failed)
        ).status_code == 204
        result = await asyncio.wait_for(pending, timeout=2)
    assert result.json()["status"] == "failed"
    assert result.json()["revision"] != current["revision"]
    assert result.json()["error"] == failed["error"]
    entered.clear()
    terminal = await api.client.get(
        url, headers=owner, params={"watch": True, "after": result.json()["revision"]}
    )
    assert terminal.json() == result.json()
    assert not entered.is_set()


async def test_private_delivery_keeps_only_handles_in_postgres_and_works_after_parent_eviction(
    api: Api,
):
    uid, owner = api.user("private-delivery")
    path, device = await enroll(api, owner, "Work", **CAPABILITIES)
    private = api.svc.private_delivery
    assert private is not None
    ident = uuid4()
    text = "Where is the exclusively local marker?"
    url = f"{path}/questions/{ident}"
    question = {"id": str(ident), "question": text, "delivery": "memory"}
    posted = await api.client.post(path + "/questions", headers=owner, json=question)
    assert posted.status_code == 202, posted.text
    assert (
        await api.client.post(path + "/questions", headers=owner, json=question)
    ).json() == posted.json()
    info = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()["job"]
    assert info["question"] == text
    assert "context_summary" not in info
    lease = {"lease_token": info["lease_token"]}
    assert (
        await api.client.post(
            url + "/progress", headers=device, json={**lease, "partial_answer": "It lives"}
        )
    ).status_code == 204
    assert (await api.client.get(url, headers=owner)).json()["partial_answer"] == "It lives"
    saved = await api.admin.fetchrow(
        "select * from app.work_connector_questions where id=$1", ident
    )
    assert saved is not None
    assert saved["question_key_version"] == saved["partial_key_version"] == 0
    assert len(saved["question_enc"]) == len(saved["partial_enc"]) == 24
    ciphertext, version = await private.get(saved["question_enc"])
    async with user_tx(api.svc.pool, uid, actor_account_id=uid) as conn:
        envelope = await api.svc.crypto.decrypt(
            conn,
            uid,
            "work_connectors",
            f"{saved['connector_id']}:{ident}:question",
            ciphertext,
            version,
        )
    # Existing queued requests are compared byte-for-byte on replay.
    assert envelope == '{"question": "Where is the exclusively local marker?", "history": []}'
    final = "It lives in the configuration."
    assert (
        await api.client.post(url + "/complete", headers=device, json={**lease, "answer": final})
    ).status_code == 204
    assert (await api.client.get(url, headers=owner)).json()["answer"] == final
    saved = await api.admin.fetchrow(
        "select * from app.work_connector_questions where id=$1", ident
    )
    assert saved is not None
    assert saved["result_key_version"] == 0
    assert len(saved["result_enc"]) == 24
    for handle in [saved["question_enc"], saved["result_enc"]]:
        key = "body:" + handle.hex()
        assert 0 < await private.client.ttl(key) <= 600
        assert await api.svc.valkey.exists(key) == 0
        await private.client.delete(key)
    assert (await api.client.get(url, headers=owner)).json()["status"] == "expired"
    summary = "Earlier discussion of the integration " + "📁" * 2362
    assert len(summary) == 2400
    followup = {
        **question,
        "id": str(uuid4()),
        "parent_id": str(ident),
        "question": "Where exactly?",
        "history": [{"question": text, "answer": final}],
        "context_summary": summary,
    }
    queued = await api.client.post(path + "/questions", headers=owner, json=followup)
    assert queued.status_code == 202, queued.text
    assert "context_summary" not in queued.json()
    assert (await api.client.post(path + "/questions", headers=owner, json=followup)).json() == (
        queued.json()
    )
    for replacement in [None, "Different earlier discussion"]:
        changed = {**followup, "context_summary": replacement}
        reused = await api.client.post(path + "/questions", headers=owner, json=changed)
        assert reused.status_code == 409
    saved = await api.admin.fetchrow(
        "select question_enc, question_key_version from app.work_connector_questions where id=$1",
        UUID(followup["id"]),
    )
    assert saved is not None
    assert saved["question_key_version"] == 0
    handle = saved["question_enc"]
    assert len(handle) == 24
    ciphertext, _ = await private.get(handle)
    assert summary.encode() not in ciphertext
    assert 0 < await private.client.ttl("body:" + handle.hex()) <= 600
    info = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()["job"]
    assert info["history"] == followup["history"]
    assert info["context_summary"] == summary


async def test_compact_context_requires_memory_delivery_and_an_owned_completed_parent(api: Api):
    _, owner = api.user("context-summary-owner")
    _, other = api.user("context-summary-stranger")
    path, device = await enroll(api, owner, "Project", **CAPABILITIES)
    second_project, _ = await enroll(api, owner, "Other project", **CAPABILITIES)
    other_project, _ = await enroll(api, other, "Other account", **CAPABILITIES)
    queue = path + "/questions"
    parent = {"id": str(uuid4()), "question": "Earlier question", "delivery": "memory"}
    assert (await api.client.post(queue, headers=owner, json=parent)).status_code == 202
    followup = {**parent, "id": str(uuid4()), "parent_id": parent["id"], "context_summary": "AWS"}
    assert (await api.client.post(queue, headers=owner, json=followup)).status_code == 404
    job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()["job"]
    completed = await api.client.post(
        queue + "/" + parent["id"] + "/complete",
        headers=device,
        json={"lease_token": job["lease_token"], "answer": "Earlier answer"},
    )
    assert completed.status_code == 204
    for project, headers in [(path, other), (other_project, other), (second_project, owner)]:
        denied = await api.client.post(project + "/questions", headers=headers, json=followup)
        assert denied.status_code == 404
    for invalid in [
        {k: v for k, v in followup.items() if k != "delivery"},
        {k: v for k, v in followup.items() if k != "parent_id"},
        {**followup, "context_summary": "📁" * 2401},
        {**followup, "context_summary": "   "},
    ]:
        rejected = await api.client.post(queue, headers=owner, json=invalid)
        assert rejected.status_code == 422
    assert not await api.admin.fetchval(
        "select exists(select 1 from app.work_connector_questions where id=$1)",
        UUID(followup["id"]),
    )


async def test_live_discussion_is_private_question_input_and_does_not_enter_history(api: Api):
    _, owner = api.user("live-project-context")
    path, device = await enroll(api, owner, "Project", **CAPABILITIES)
    ident = uuid4()
    queue = path + "/questions"
    url = f"{queue}/{ident}"
    opening = "  You: Quill is our migration.\nTeammate: Contingency 是 "
    context = opening + "🟢" * (512_000 - len(opening) - 1) + "\n"
    body = {
        "id": str(ident),
        "question": "Is it ready?",
        "meeting_context": context,
        "delivery": "memory",
    }
    for mode, invalid in [
        ("standalone", body),
        ("meeting", {k: v for k, v in body.items() if k != "delivery"}),
        ("meeting", body | {"meeting_context": "  "}),
        ("meeting", body | {"meeting_context": "Private detail " * 40_000}),
    ]:
        rejected = await api.client.post(
            queue, headers=owner, params={"answer_mode": mode}, json=invalid
        )
        assert rejected.status_code == 422
        assert "Quill" not in rejected.text
        assert "Private detail" not in rejected.text
    invalid_unicode = await api.client.post(
        queue,
        headers=owner | {"Content-Type": "application/json"},
        content=json.dumps(body | {"meeting_context": "Private detail \ud800"}),
    )
    assert invalid_unicode.status_code == 422
    assert "Private detail" not in invalid_unicode.text
    posted = await api.client.post(queue, headers=owner, json=body)
    assert posted.status_code == 202
    assert "Quill" not in posted.text
    assert (await api.client.post(queue, headers=owner, json=body)).json() == posted.json()
    changed = await api.client.post(queue, headers=owner, json=body | {"meeting_context": "Other"})
    assert changed.status_code == 409
    stored = await api.admin.fetchrow(
        "select question_enc,question_key_version from app.work_connector_questions where id=$1",
        ident,
    )
    assert stored is not None
    assert stored["question_key_version"] == 0
    assert len(stored["question_enc"]) == 24
    job = (
        await api.client.post(
            path + "/poll?accepts_meeting_context=true", headers=device, json=CAPABILITIES
        )
    ).json()["job"]
    assert job["question"] == "Is it ready?"
    assert job["meeting_context"] == context
    assert job["history"] == []
    done = await api.client.post(
        url + "/complete", headers=device, json={"lease_token": job["lease_token"], "answer": "Yes"}
    )
    assert done.status_code == 204
    assert "Quill" not in (await api.client.get(url, headers=owner)).text
    # Even a legacy client that requests server-built ancestry gets only the visible exchange.
    follow = {"id": str(uuid4()), "parent_id": str(ident), "question": "What next?"}
    assert (await api.client.post(queue, headers=owner, json=follow)).status_code == 202
    job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()["job"]
    assert "meeting_context" not in job
    assert job["history"] == [{"question": "Is it ready?", "answer": "Yes"}]


async def test_legacy_host_reports_its_context_limitation_and_can_claim_the_next_question(api: Api):
    _, owner = api.user("legacy-project-context")
    path, device = await enroll(api, owner, "Old computer", **CAPABILITIES)
    ident = str(uuid4())
    queue = path + "/questions"
    question = {"id": ident, "question": "Is it ready?", "meeting_context": "Private discussion."}
    assert (
        await api.client.post(queue, headers=owner, json=question | {"delivery": "memory"})
    ).status_code == 202
    refused = await api.client.post(path + "/poll?wait=true", headers=device, json=CAPABILITIES)
    assert refused.json()["job"] is None
    assert "Private discussion" not in refused.text
    view = (await api.client.get(f"{queue}/{ident}", headers=owner)).json()
    assert view["status"] == "failed"
    assert "Update CoRuby on the project computer" in view["error"]
    next_question = {"question": "Describe this project.", "id": str(uuid4())}
    assert (await api.client.post(queue, headers=owner, json=next_question)).status_code == 202
    job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()["job"]
    assert job["question"] == next_question["question"]


async def test_private_delivery_refuses_a_persistent_store(api: Api, monkeypatch):
    _, owner = api.user("private-fail-closed")
    path, _ = await enroll(api, owner, "Work")
    private = api.svc.private_delivery
    assert private is not None

    async def persistent_config(*args):
        return {"save": "300 1", "appendonly": "yes", "slowlog-log-slower-than": "-1"}

    monkeypatch.setattr(private.client, "config_get", persistent_config)
    ident = uuid4()
    response = await api.client.post(
        path + "/questions",
        headers=owner,
        json={"id": str(ident), "question": "Private case", "delivery": "memory"},
    )
    assert response.status_code == 503
    assert (
        await api.admin.fetchval(
            "select count(*) from app.work_connector_questions where id=$1", ident
        )
        == 0
    )


async def test_device_presence_during_idle_wait_and_busy_lease(api: Api, monkeypatch):
    _, owner = api.user("presence-owner")
    _, other = api.user("presence-new-account")
    path, device = await enroll(api, owner, "Work")
    connector_id = UUID(path.split("/")[-1])
    _, other_device = await enroll(api, other, "Other")

    async def connector():
        response = await api.client.get(BASE, headers=owner)
        assert response.status_code == 200
        return response.json()["connectors"][0]

    assert (await connector())["last_seen_at"] is None
    entered, resume = asyncio.Event(), asyncio.Event()

    async def controlled_wait(*args):
        entered.set()
        await resume.wait()
        return True

    monkeypatch.setattr(wake, "wait", controlled_wait)
    question = {"id": str(uuid4()), "question": "Which service builds the reports?"}
    async with asyncio.TaskGroup() as group:
        poll = group.create_task(api.client.post(path + "/poll?wait=true", headers=device))
        try:
            await asyncio.wait_for(entered.wait(), timeout=3)
            # A second connection must see an idle device before the blocked poll returns.
            idle = await connector()
            assert idle["online"]
            assert datetime.fromisoformat(idle["last_seen_at"]).utcoffset() is not None
            posted = await api.client.post(path + "/questions", headers=owner, json=question)
            assert posted.status_code == 202
        finally:
            resume.set()
    assert poll.result().json()["job"]["id"] == question["id"]
    await api.admin.execute(
        "update app.work_connectors set last_seen_at=now()-interval '60 seconds' where id=$1",
        connector_id,
    )
    busy = await connector()
    assert busy["online"]
    await api.admin.execute(
        "update app.work_connector_questions set lease_until=now()-interval '1 second' where id=$1",
        UUID(question["id"]),
    )
    assert (await connector())["online"] is False
    assert (await api.client.post(path + "/poll", headers=other_device)).status_code == 401
    assert (await connector())["last_seen_at"] == busy["last_seen_at"]
    other_list = (await api.client.get(BASE, headers=other)).json()["connectors"]
    assert all(row["id"] != str(connector_id) for row in other_list)
    assert (await api.client.post(path + "/poll", headers=device)).status_code == 200
    reconnected = await connector()
    assert reconnected["online"]
    assert datetime.fromisoformat(reconnected["last_seen_at"]) > datetime.fromisoformat(
        busy["last_seen_at"]
    )


async def test_authenticated_private_delivery_failure_keeps_heartbeat_but_rolls_back_lease(
    api: Api,
    monkeypatch,
):
    _, owner = api.user("presence-relay-error")
    path, device = await enroll(api, owner, "Work", **CAPABILITIES)
    ident = uuid4()
    response = await api.client.post(
        path + "/questions",
        headers=owner,
        json={"id": str(ident), "question": "Which job renews tokens?", "delivery": "memory"},
    )
    assert response.status_code == 202
    private = api.svc.private_delivery
    assert private is not None

    async def disconnected(*args):
        raise OSError("test delivery service offline")

    with monkeypatch.context() as patch:
        patch.setattr(private.client, "get", disconnected)
        failed = await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)
    assert failed.status_code == 503
    presence = (await api.client.get(BASE, headers=owner)).json()["connectors"][0]
    assert presence["online"]
    assert presence["last_seen_at"]
    row = await api.admin.fetchrow(
        "select status,lease_token from app.work_connector_questions where id=$1",
        ident,
    )
    assert row is not None
    assert tuple(row) == ("queued", None)
    recovered = await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)
    assert recovered.json()["job"]["id"] == str(ident)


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
        "model": None,
        "effort": None,
        "partial_answer": None,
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
    late_progress = {"lease_token": second["lease_token"], "partial_answer": "Too late"}
    assert (
        await api.client.post(url + "/progress", headers=device, json=late_progress)
    ).status_code == 409
    expired = (await api.client.get(url, headers=owner)).json()
    assert expired["status"] == "expired"
    assert expired["partial_answer"] is None
    assert (await api.client.post(path + "/poll", headers=device)).json() == {"job": None}
    latest = {"lease_token": second["lease_token"], "error": "agent unavailable"}
    assert (
        await api.client.post(url + "/complete", headers=device, json=latest)
    ).status_code == 409


CAPABILITIES = {"supports_model_settings": True, "supports_streaming": True}


async def test_model_defaults_overrides_capability_negotiation_and_retries(api: Api):
    _, owner = api.user("relay-options")
    _, other = api.user("relay-options-other")
    path, device = await enroll(
        api, owner, "Work", **CAPABILITIES, model="gpt-6.2-sol", effort="low"
    )
    queue = path + "/questions"
    question = {"id": str(uuid4()), "question": "Where are the retries?"}
    model = "gpt-6.2-sol"
    wrong = await api.client.post(queue, headers=owner, json={**question, "model": "sonnet"})
    assert wrong.status_code == 422
    assert (await api.client.patch(path, headers=other, json={"effort": "high"})).status_code == 404
    response = await api.client.post(queue, headers=owner, json=question)
    assert response.status_code == 202, response.text
    assert (response.json()["model"], response.json()["effort"]) == (model, "low")
    updated = await api.client.patch(path, headers=owner, json={"effort": "medium"})
    assert updated.status_code == 200, updated.text
    assert updated.json() == {"model": model, "effort": "medium"}
    row = (await api.client.get(BASE, headers=owner)).json()["connectors"][0]
    assert (row["model"], row["effort"], row["supports_streaming"]) == (model, "medium", True)
    # Retrying a request with inherited defaults preserves the original answers and settings.
    assert (await api.client.post(queue, headers=owner, json=question)).json() == response.json()
    assert (
        await api.client.post(queue, headers=owner, json={**question, "effort": "high"})
    ).status_code == 409

    # A downgraded work laptop cannot silently run a queued pinned question on another model.
    assert (await api.client.post(path + "/poll", headers=device)).json() == {"job": None}
    row = (await api.client.get(BASE, headers=owner)).json()["connectors"][0]
    assert row["supports_streaming"] is False
    assert row["supports_model_settings"] is False
    failed = await api.client.post(
        queue, headers=owner, json={**question, "id": str(uuid4()), "model": model}
    )
    assert failed.status_code == 409
    restored = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
        "job"
    ]
    assert restored["model"] == model
    assert restored["effort"] == "low"
    assert restored["history"] == []
    done = {"lease_token": restored["lease_token"], "answer": "In retry.rs"}
    assert (
        await api.client.post(queue + "/" + question["id"] + "/complete", headers=device, json=done)
    ).status_code == 204

    # Explicit null overrides each saved default independently, requesting the CLI setting.
    no_effort = {**question, "id": str(uuid4()), "effort": None}
    response = await api.client.post(queue, headers=owner, json=no_effort)
    assert (response.json()["model"], response.json()["effort"]) == (model, None)
    explicit = {**question, "id": str(uuid4()), "model": None, "effort": None}
    response = await api.client.post(queue, headers=owner, json=explicit)
    assert response.json()["model"] is None
    assert response.json()["effort"] is None
    legacy, _ = await enroll(api, owner, "Older laptop")
    assert (
        await api.client.post(
            legacy + "/questions", headers=owner, json={**question, "effort": "high"}
        )
    ).status_code == 409


async def test_stream_snapshots_are_private_monotonic_and_lease_scoped(api: Api):
    _, owner = api.user("relay-stream")
    _, stranger = api.user("relay-stream-other")
    path, device = await enroll(api, owner, "Stream", **CAPABILITIES)
    _, wrong_device = await enroll(api, stranger, "Other")
    question_id = uuid4()
    key = str(question_id)
    url = path + "/questions/" + key
    assert (
        await api.client.post(
            path + "/questions", headers=owner, json={"id": key, "question": "How?"}
        )
    ).status_code == 202

    async def poll():
        return (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
            "job"
        ]

    job = await poll()

    def frame(text):
        return {"lease_token": job["lease_token"], "partial_answer": text}

    async def update(text):
        return await api.client.post(url + "/progress", headers=device, json=frame(text))

    prefix = "  A streaming answer "
    assert (await update("x" * 16001)).status_code == 422
    assert (
        await api.client.post(url + "/progress", headers=wrong_device, json=frame(prefix))
    ).status_code == 401
    assert (await update(prefix)).status_code == 204
    assert (await update(prefix)).status_code == 204
    assert (await update(prefix + "continues")).status_code == 204
    assert (await update(prefix)).status_code == 204
    assert (await update("conflicting text")).status_code == 409
    detail = (await api.client.get(url, headers=owner)).json()
    assert detail["status"] == "running"
    assert detail["partial_answer"] == prefix + "continues"
    assert detail["answer"] is None
    assert (await api.client.get(url, headers=stranger)).status_code == 404
    ciphertext = await api.admin.fetchval(
        "select partial_enc from app.work_connector_questions where id=$1", question_id
    )
    assert ciphertext
    assert prefix.encode() not in ciphertext

    await api.admin.execute(
        "update app.work_connector_questions set lease_until=now()-interval '1 second' where id=$1",
        question_id,
    )
    replacement = await poll()
    assert (await api.client.get(url, headers=owner)).json()["partial_answer"] is None
    assert (await update(prefix)).status_code == 409
    job = replacement
    assert (await update("Clean reply")).status_code == 204
    done = {"lease_token": job["lease_token"], "answer": "Clean reply."}
    assert (await api.client.post(url + "/complete", headers=device, json=done)).status_code == 204
    assert (await update("Clean reply. More.")).status_code == 409
    detail = (await api.client.get(url, headers=owner)).json()
    assert detail["partial_answer"] is None
    assert detail["answer"] == "Clean reply."
    assert (
        await api.admin.fetchval(
            "select partial_enc from app.work_connector_questions where id=$1", question_id
        )
        is None
    )
    assert (await api.client.delete(path, headers=owner)).status_code == 204
    assert (await update("late")).status_code == 401


async def test_follow_up_history_only_includes_bounded_completed_turns_on_this_project(api: Api):
    _, owner = api.user("relay-thread")
    path, device = await enroll(api, owner, "History", **CAPABILITIES)
    other_path, _ = await enroll(api, owner, "Second project", **CAPABILITIES)
    queue = path + "/questions"
    first = None
    previous = None
    for index in range(5):
        qid = str(uuid4())
        body = {"id": qid, "question": f"Q{index} " + ("long " * 120)}
        if previous:
            body["parent_id"] = previous
        accepted = await api.client.post(queue, headers=owner, json=body)
        assert accepted.status_code == 202, accepted.text
        job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
            "job"
        ]
        assert [turn["question"][:2] for turn in job["history"]] == [
            f"Q{prev}" for prev in range(max(0, index - 3), index)
        ]
        assert all(
            len(turn["question"]) <= 500 and len(turn["answer"]) <= 1500 for turn in job["history"]
        )
        if index == 0:
            first = qid
            blocked = await api.client.post(
                queue,
                headers=owner,
                json={"id": str(uuid4()), "question": "Why?", "parent_id": qid},
            )
            assert blocked.status_code == 404
        result = {"lease_token": job["lease_token"], "answer": f"A{index} " + ("evidence " * 200)}
        assert (
            await api.client.post(queue + "/" + qid + "/complete", headers=device, json=result)
        ).status_code == 204
        previous = qid
    cross = await api.client.post(
        other_path + "/questions",
        headers=owner,
        json={"id": str(uuid4()), "question": "Earlier?", "parent_id": first},
    )
    assert cross.status_code == 404


async def test_provider_usage_is_scoped_merged_and_replayed_per_lease(api: Api):
    _, owner = api.user("relay-provider-metrics")
    _, stranger = api.user("relay-metrics-stranger")
    path, device = await enroll(api, owner, "Work", **CAPABILITIES)
    _, wrong_device = await enroll(api, stranger, "Their project")
    queue = path + "/questions"

    async def connector(headers):
        return (await api.client.get(BASE, headers=headers)).json()["connectors"][0]

    async def claim(qid):
        accepted = await api.client.post(
            queue, headers=owner, json={"id": str(qid), "question": "How much?"}
        )
        assert accepted.status_code == 202
        assert "usage" not in accepted.json()
        response = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()
        assert response["accepts_usage"] is True
        return response["job"]["lease_token"]

    first = uuid4()
    url = queue + "/" + str(first)
    lease = await claim(first)

    async def send(endpoint: str, **body: object) -> Response:
        return await api.client.post(
            url + endpoint, headers=device, json={"lease_token": lease, **body}
        )

    async def usage():
        return (await api.client.get(url, headers=owner)).json().get("usage")

    assert (await connector(owner))["rate_limits_observed_at"] is None
    for invalid in (
        {},
        {"input_tokens": True},
        {"context_window": 0},
        {"context_tokens": -1},
        {"quota": "Unlimited"},
        {"rate_limits": [{}]},
        {"rate_limits": [{"used_percent": 101}]},
        {"rate_limits": [{"status": "private-plan"}]},
    ):
        assert (await send("/progress", usage=invalid)).status_code == 422
    assert (await send("/progress")).status_code == 422
    measurement = {"input_tokens": 4200, "context_tokens": 4500, "context_window": 16000}
    assert (
        await api.client.post(
            url + "/progress",
            headers=wrong_device,
            json={"lease_token": lease, "usage": measurement},
        )
    ).status_code == 401
    assert (await send("/progress", usage=measurement)).status_code == 204
    assert await usage() == measurement
    assert (await connector(owner))["rate_limits"] is None
    windows = [
        {"window_minutes": 300, "used_percent": 23.5, "resets_at": 1800000000},
        {"status": "warning"},
    ]
    patch = {"context_tokens": 1700, "rate_limits": windows}
    assert (await send("/progress", partial_answer="Answer", usage=patch)).status_code == 204
    assert await usage() == measurement | patch
    observed = (await connector(owner))["rate_limits_observed_at"]
    assert observed
    assert (await connector(owner))["rate_limits"] == windows
    assert (await connector(stranger))["rate_limits"] is None
    assert (await api.client.get(url, headers=stranger)).status_code == 404
    assert (await send("/progress", partial_answer="Answer", usage=patch)).status_code == 204
    assert (await connector(owner))["rate_limits_observed_at"] == observed
    assert (
        await send("/progress", partial_answer="An", usage={"context_tokens": 2000})
    ).status_code == 204
    assert (await usage())["context_tokens"] == 1700
    final = {"output_tokens": 100, "cached_input_tokens": 0, "reasoning_output_tokens": 12}
    for _ in range(2):
        assert (await send("/complete", answer="Answer.", usage=final)).status_code == 204
    assert await usage() == measurement | patch | final
    assert (
        await send("/complete", answer="Answer.", usage={"output_tokens": 99})
    ).status_code == 409
    assert (await send("/progress", usage={"rate_limits": []})).status_code == 409
    assert (await connector(owner))["rate_limits"] == windows

    second = uuid4()
    url = queue + "/" + str(second)
    lease = await claim(second)
    assert await usage() is None
    assert (await send("/progress", usage={"input_tokens": 30})).status_code == 204
    await api.admin.execute(
        "update app.work_connector_questions set lease_until=now()-interval '1 second' where id=$1",
        second,
    )
    fresh = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()["job"]
    assert await usage() is None
    assert (await send("/progress", usage={"input_tokens": 999})).status_code == 409
    lease = fresh["lease_token"]
    assert (
        await send("/complete", error="Provider limit", usage={"rate_limits": []})
    ).status_code == 204
    assert await usage() == {"rate_limits": []}
    cleared = await connector(owner)
    assert cleared["rate_limits"] == []
    assert cleared["rate_limits_observed_at"] > observed


async def test_acp_profiles_keep_local_settings_and_support_private_followups(api: Api):
    _, owner = api.user("relay-acp")
    _, other = api.user("relay-acp-other")
    caps = {"supports_streaming": True, "supports_model_settings": False}
    path, device = await enroll(
        api, owner, "Laptop", agent="acp", agent_label="Team Reviewer", **caps
    )
    assert (await api.client.get(BASE, headers=owner)).json()["connectors"] == []
    listings = BASE + "?include_acp=true"
    visible = (await api.client.get(listings, headers=owner)).json()["connectors"][0]
    assert (visible["agent"], visible["agent_label"], visible["model"], visible["effort"]) == (
        "acp",
        "Team Reviewer",
        None,
        None,
    )
    assert visible["supports_model_settings"] is False
    assert (await api.client.get(listings, headers=other)).json()["connectors"] == []
    data = {"label": "Laptop", "project_label": "Demo", "agent": "acp"}
    assert (
        await api.client.post(BASE, headers=owner, json=data | {"agent_label": "Agent\nLabel"})
    ).status_code == 422
    assert (
        await api.client.post(BASE, headers=owner, json=data | {"model": "gpt-6.2-sol"})
    ).status_code == 422
    assert (await api.client.patch(path, headers=owner, json={"effort": "low"})).status_code == 422
    first = str(uuid4())
    queue = path + "/questions"
    q = {"id": first, "question": "What changed?"}
    assert (
        await api.client.post(queue, headers=owner, json=q | {"effort": "high"})
    ).status_code == 422
    assert (await api.client.post(queue, headers=owner, json=q)).status_code == 202
    assert (await api.client.post(path + "/poll", headers=device)).json() == {"job": None}
    claimed = (await api.client.post(path + "/poll", headers=device, json=caps)).json()
    assert claimed["accepts_usage"] is True
    job = claimed["job"]
    assert (job["id"], job["model"], job["effort"], job["history"]) == (first, None, None, [])
    answer = {"lease_token": job["lease_token"], "answer": "The cache changed."}
    assert (
        await api.client.post(queue + "/" + first + "/complete", headers=device, json=answer)
    ).status_code == 204
    second = {"id": str(uuid4()), "question": "How?", "parent_id": first}
    assert (await api.client.post(queue, headers=owner, json=second)).status_code == 202
    # An overstated capability report cannot turn on model overrides for an ACP grant.
    next_job = (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
        "job"
    ]
    assert next_job["history"] == [{"question": q["question"], "answer": answer["answer"]}]
    assert (await api.client.get(listings, headers=owner)).json()["connectors"][0][
        "supports_model_settings"
    ] is False


async def test_host_advertised_agents_switch_within_one_project_and_legacy_clients_keep_their_scope(
    api: Api,
):
    _, owner = api.user("chat-agent-owner")
    _, stranger = api.user("chat-agent-stranger")
    roster = [
        {"id": "codex", "name": "Codex", "provider": "codex"},
        {"id": "team", "name": "Team Reviewer", "provider": "acp"},
    ]
    caps = {**CAPABILITIES, "agents": roster, "default_agent_id": "codex"}
    path, device = await enroll(api, owner, "Office", **caps, model="gpt-6.2-sol", effort="low")
    legacy, legacy_device = await enroll(api, owner, "Old laptop", **CAPABILITIES)
    queue = path + "/questions"
    first = {"id": str(uuid4()), "question": "Where are approvals stored?", "agent_id": "codex"}
    assert (
        await api.client.post(legacy + "/questions", headers=owner, json=first)
    ).status_code == 409
    assert (await api.client.post(queue, headers=stranger, json=first)).status_code == 404
    for invalid in ["missing", "run/program"]:
        response = await api.client.post(queue, headers=owner, json={**first, "agent_id": invalid})
        assert response.status_code == (409 if invalid == "missing" else 422)
    result = await api.client.post(queue, headers=owner, json=first)
    assert result.status_code == 202
    assert result.json()["agent_id"] == "codex"
    assert (
        await api.client.post(queue, headers=owner, json={**first, "agent_id": "team"})
    ).status_code == 409
    assert (await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)).json()[
        "job"
    ] is None
    job = (await api.client.post(path + "/poll", headers=device, json=caps)).json()["job"]
    assert (job["agent_id"], job["model"], job["effort"]) == ("codex", "gpt-6.2-sol", "low")
    assert "accepts_approvals" not in job
    answer = {"lease_token": job["lease_token"], "answer": "In the ledger."}
    assert (
        await api.client.post(queue + "/" + first["id"] + "/complete", headers=device, json=answer)
    ).status_code == 204
    second = {
        "id": str(uuid4()),
        "question": "Review that answer.",
        "parent_id": first["id"],
        "agent_id": "team",
    }
    assert (
        await api.client.post(queue, headers=owner, json={**second, "effort": "high"})
    ).status_code == 422
    assert (
        await api.client.post(queue + "?interactive_approvals=true", headers=owner, json=second)
    ).status_code == 202
    job = (await api.client.post(path + "/poll", headers=device, json=caps)).json()["job"]
    assert (job["agent_id"], job["history"]) == (
        "team",
        [{"question": first["question"], "answer": answer["answer"]}],
    )
    assert (job["model"], job["effort"]) == (None, None)
    assert job["accepts_approvals"] is True
    question_url = f"{queue}/{second['id']}"
    challenge = {"approval_id": str(uuid4()), "server": "tracker", "tool": "read"}
    assert (
        await api.client.post(
            question_url + "/approval",
            headers=device,
            json=challenge | {"lease_token": job["lease_token"]},
        )
    ).status_code == 200
    pending = (await api.client.get(question_url, headers=owner)).json()
    assert (pending["agent_id"], pending["pending_approval"]) == ("team", challenge)
    decision = {"approval_id": challenge["approval_id"], "decision": "deny"}
    assert (
        await api.client.post(question_url + "/approval/decision", headers=owner, json=decision)
    ).json() == decision
    changed = {**caps, "agents": roster[:1]}
    assert (
        await api.client.post(path + "/poll", headers=legacy_device, json=changed)
    ).status_code == 401
    await api.client.post(path + "/poll", headers=device, json=changed)
    listed = (await api.client.get(BASE, headers=owner)).json()["connectors"]
    folder = next(row for row in listed if row["id"] == path.split("/")[-1])
    assert (folder["agents"], folder["default_agent_id"]) == (roster[:1], "codex")
    assert (
        await api.client.post(queue, headers=owner, json={**second, "id": str(uuid4())})
    ).status_code == 409
    executable = {"agents": [roster[0] | {"program": "/bin/untrusted"}]}
    assert (
        await api.client.post(path + "/poll", headers=device, json=executable)
    ).status_code == 422


@pytest.mark.parametrize("revoke", [False, True])
@pytest.mark.parametrize("extended_wait", [False, True])
async def test_idle_worker_wakes_on_committed_question_or_revoke(
    api: Api, monkeypatch, revoke, extended_wait
):
    from copilot_api import work_connector_wake as wake

    _, owner = api.user("relay-wait-" + str(revoke))
    path, device = await enroll(api, owner, "Listening laptop", **CAPABILITIES)
    entered = asyncio.Event()
    release = asyncio.Event()
    original_wait = wake.wait
    calls = 0

    async def wait_after_write(valkey, channel, since):
        nonlocal calls
        calls += 1
        if extended_wait and calls == 1:
            # The first idle heartbeat expires. The same HTTP request should
            # still receive a question or revocation arriving on its next wait.
            return True
        entered.set()
        # A write precisely between checking Postgres and starting XREAD must still wake us.
        await release.wait()
        return await original_wait(valkey, channel, since)

    monkeypatch.setattr(wake, "wait", wait_after_write)
    monkeypatch.setattr(api, "process_accepted_work", False)
    poll = asyncio.create_task(
        api.client.post(
            path + "/poll",
            headers=device,
            params={"wait": True, "extended_wait": extended_wait},
            json=CAPABILITIES,
        )
    )
    try:
        await asyncio.wait_for(entered.wait(), 5)
        question = {"id": str(uuid4()), "question": "Synthetic meeting question"}
        if revoke:
            assert (await api.client.delete(path, headers=owner)).status_code == 204
        else:
            posted = await api.client.post(path + "/questions", headers=owner, json=question)
            assert posted.status_code == 202, posted.text
        release.set()
        # The heartbeat is three seconds. This result has to come from the retained notification.
        result = await asyncio.wait_for(poll, 2)
        if revoke:
            assert result.status_code == 401
        else:
            assert result.status_code == 200, result.text
            assert result.json()["job"]["id"] == question["id"]
            assert result.json()["wait_supported"] is True
    finally:
        release.set()
        poll.cancel()
        await asyncio.gather(poll, return_exceptions=True)


@pytest.mark.parametrize("disconnected", [False, True])
async def test_interrupted_wait_only_leases_to_a_connected_host(
    api: Api, monkeypatch, disconnected
):
    _, owner = api.user("interrupted-wait")
    path, device = await enroll(api, owner, "Project computer", **CAPABILITIES)
    question = {"id": str(uuid4()), "question": "Find the entry point", "delivery": "memory"}

    async def interrupted_wait(*args):
        posted = await api.client.post(path + "/questions", headers=owner, json=question)
        assert posted.status_code == 202
        return False  # The broker connection failed before the signal arrived.

    async def is_disconnected(request):
        return disconnected

    monkeypatch.setattr(api, "process_accepted_work", False)
    with monkeypatch.context() as patch:
        patch.setattr(wake, "wait", interrupted_wait)
        patch.setattr(Request, "is_disconnected", is_disconnected)
        poll = await api.client.post(
            path + "/poll?wait=true&extended_wait=true", headers=device, json=CAPABILITIES
        )
    assert poll.status_code == 200
    assert poll.json()["wait_supported"] is False
    if disconnected:
        # A dropped connection must not strand the question until the lease expires.
        assert poll.json()["job"] is None
        poll = await api.client.post(path + "/poll", headers=device, json=CAPABILITIES)
    assert poll.json()["job"]["id"] == question["id"]


@pytest.mark.parametrize(("extended_wait", "expected_waits"), [(False, 1), (True, 8)])
async def test_idle_poll_returns_after_negotiated_waits(
    api: Api, monkeypatch, extended_wait, expected_waits
):
    _, owner = api.user("empty-connector-wait")
    path, device = await enroll(api, owner, "Idle laptop", **CAPABILITIES)
    connector_id = UUID(path.split("/")[-1])
    seen = "select last_seen_at from app.work_connectors where id=$1"
    first_contact = None
    waits = 0

    async def idle_heartbeat(valkey, channel, since):
        nonlocal waits, first_contact
        if not waits:
            first_contact = await api.admin.fetchval(seen, connector_id)
        waits += 1
        return True

    monkeypatch.setattr(wake, "wait", idle_heartbeat)
    result = await api.client.post(
        path + "/poll",
        headers=device,
        params={"wait": True, "extended_wait": extended_wait},
        json=CAPABILITIES,
    )
    assert result.status_code == 200
    assert result.json()["job"] is None
    assert result.json()["wait_supported"] is True
    assert waits == expected_waits
    assert first_contact is not None
    assert await api.admin.fetchval(seen, connector_id) == first_contact
