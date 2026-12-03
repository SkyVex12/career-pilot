"""MCP and the Work screen operate on the same company memory and revisions."""

from uuid import UUID

import pytest
from pydantic import ValidationError

from copilot_api import work_context_sync as sync
from copilot_api.testing import Api
from copilot_core.auth import Principal
from copilot_core.db import user_tx
from copilot_core.personal_ai import ContextError

ATTRIBUTION = {
    "provenance": "sourced",
    "label": "Release notes",
    "url": "https://example.com/releases",
}
CREATE = {
    "operation": "create",
    "kind": "work_item",
    "title": "Release",
    "summary": "In review",
    "state": "in_progress",
    "source": ATTRIBUTION,
}


@pytest.mark.stack
async def test_sync_reuses_work_records_revisions_and_receipts(api: Api):
    uid, headers = api.user("Work sync owner")
    owner = Principal(uid, "Work sync owner", None)
    response = await api.client.post("/v1/employers", headers=headers, json={"name": "Northwind"})
    assert response.status_code == 201, response.text
    eid = UUID(response.json()["id"])
    target = {"profile_id": uid, "employer_id": eid}
    listed = await sync.list_work_context_targets(api.svc, owner, sync.ListWorkContextTargets())
    assert any(t["name"] == "Northwind" and t["employer_id"] == str(eid) for t in listed["targets"])

    def batch(key, changes):
        return sync.SyncWorkFacts.model_validate(
            {**target, "idempotency_key": key, "changes": changes}
        )

    first = batch("release-1", [CREATE])
    receipt = await sync.sync_work_facts(api.svc, owner, first)
    assert await sync.sync_work_facts(api.svc, owner, first) == receipt
    read = sync.GetWorkContext.model_validate(target)
    context = await sync.get_work_context(api.svc, owner, read)
    (fact,) = context["facts"]
    assert fact["source"]["label"] == "Release notes"
    assert fact["id"] == receipt["facts"][0]["id"]
    assert fact["revision"] == receipt["facts"][0]["revision"]
    assert fact["state"] == "in_progress"

    update = {
        "operation": "update",
        "fact_id": fact["id"],
        "expected_revision": fact["revision"],
        "summary": "Live in production",
        "valid_from": "2026-10-22",
        "details": {"external_id": "RELEASE-42"},
        "state": "done",
        "source": {"provenance": "user_report", "label": "Release owner"},
    }
    changed = await sync.sync_work_facts(api.svc, owner, batch("release-2", [update]))
    # The original patch preserved its project. Clearing that field is a different write.
    change_project = {**update, "details": {**update["details"], "project": None}}
    with pytest.raises(ContextError, match="idempotency"):
        await sync.sync_work_facts(api.svc, owner, batch("release-2", [change_project]))
    assert changed["facts"][0]["id"] == fact["id"]
    assert changed["facts"][0]["revision"] > fact["revision"]
    native = await api.client.get(f"/v1/employers/{eid}/memory", headers=headers)
    (node,) = native.json()["memory"]
    assert node["summary"] == "Live in production"
    assert node["body"]["state"] == "done"
    assert node["edited"]
    assert node["day"] == "2026-10-22"
    assert node["body"]["external_id"] == "RELEASE-42"
    assert node["source"]["label"] == "Release notes"
    assert node["body"]["last_sync_source"]["label"] == "Release owner"

    edit = await api.client.patch(
        f"/v1/memory/{fact['id']}", headers=headers, json={"summary": "Canary only"}
    )
    assert edit.status_code == 200
    update["expected_revision"] = changed["facts"][0]["revision"]
    with pytest.raises(ContextError, match="changed"):
        await sync.sync_work_facts(api.svc, owner, batch("stale-write", [CREATE, update]))
    (after,) = (await sync.get_work_context(api.svc, owner, read))["facts"]
    assert after["summary"] == "Canary only"
    with pytest.raises(ContextError, match="idempotency"):
        await sync.sync_work_facts(
            api.svc, owner, batch("release-1", [{**CREATE, "title": "Another"}])
        )

    foreign_id, foreign_headers = api.user("Other owner")
    assert (await api.client.get("/v1/me", headers=foreign_headers)).status_code == 200
    foreign_owner = Principal(foreign_id, "Other owner", None)
    with pytest.raises(ContextError, match="profile"):
        await sync.get_work_context(api.svc, foreign_owner, read)
    await api.admin.execute(
        "insert into app.workspace_memberships(workspace_id,account_id,role) "
        "values($1,$2,'viewer')",
        uid,
        foreign_id,
    )
    assert (await sync.get_work_context(api.svc, foreign_owner, read))["facts"][0]["id"] == fact[
        "id"
    ]
    async with user_tx(api.svc.pool, uid, actor_account_id=foreign_id) as conn:
        assert await conn.fetchval("select count(*) from app.work_context_sync_receipts") == 0
    async with user_tx(api.svc.pool, uid, actor_account_id=uid) as conn:
        assert await conn.fetchval("select count(*) from app.work_context_sync_receipts") == 2
    with pytest.raises(ContextError, match="editor access"):
        await sync.sync_work_facts(api.svc, foreign_owner, batch("viewer-write", [CREATE]))
    other = await api.client.post("/v1/employers", headers=headers, json={"name": "Other employer"})
    target["employer_id"] = UUID(other.json()["id"])
    with pytest.raises(ContextError, match="selected company"):
        await sync.sync_work_facts(api.svc, owner, batch("other-company", [update]))


def test_changes_require_meaningful_fields_and_known_kinds():
    from uuid import uuid4

    base = {"profile_id": uuid4(), "employer_id": uuid4(), "idempotency_key": "v1"}
    with pytest.raises(ValidationError, match="Unsupported fact kind"):
        sync.SyncWorkFacts.model_validate({**base, "changes": [{**CREATE, "kind": "resume"}]})
    unchanged = {
        "operation": "update",
        "fact_id": uuid4(),
        "expected_revision": 1,
        "source": ATTRIBUTION,
    }
    with pytest.raises(ValidationError, match="fact update requires"):
        sync.SyncWorkFacts.model_validate({**base, "changes": [unchanged]})
