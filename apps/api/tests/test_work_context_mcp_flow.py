"""Exercise the AI host and the ordinary Work UI against the same company records."""

import pytest

from apps.api.tests.test_personal_ai_oauth_stack import BASE, REDIRECT, exchange, prepare
from copilot_api.testing import Api

pytestmark = [pytest.mark.stack, pytest.mark.asyncio(loop_scope="session")]


async def test_host_reads_existing_work_updates_it_and_uploads_notes(api: Api):
    api.svc.settings.personal_ai_oauth_issuer = BASE
    api.svc.settings.personal_ai_oauth_clients = {"fixture-host": [REDIRECT]}
    profile_id, app_headers = api.user("Work sync fixture")
    assert (await api.client.get("/v1/me", headers=app_headers)).status_code == 200
    employer = await api.client.post(
        "/v1/employers", headers=app_headers, json={"name": "Fictional Sync Co"}
    )
    assert employer.status_code == 201, employer.text
    company_id = employer.json()["id"]
    target = {"profile_id": str(profile_id), "employer_id": company_id}
    response = await exchange(
        api, await prepare(api, app_headers, "work:read work:write work:documents")
    )
    assert response.status_code == 200, response.text
    host = {"Authorization": "Bearer " + response.json()["access_token"]}

    async def rpc(method, params):
        result = await api.client.post(
            "/v1/personal-ai/mcp",
            headers=host,
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
        )
        assert result.status_code == 200, result.text
        return result.json()["result"]

    async def call(name, arguments):
        reply = await rpc("tools/call", {"name": name, "arguments": arguments})
        assert not reply["isError"], reply
        return reply["structuredContent"]

    tools = await rpc("tools/list", {})
    assert {tool["name"] for tool in tools["tools"]} == {
        "list_work_context_targets",
        "get_work_context",
        "sync_work_facts",
        "get_work_document",
        "upload_work_document",
    }
    listing = await call("list_work_context_targets", {})
    selected = next(row for row in listing["targets"] if row["employer_id"] == company_id)
    assert selected["name"] == "Fictional Sync Co"
    assert selected["profile_id"] == str(profile_id)

    source = {"provenance": "user_report", "label": "Release team update"}
    create = {
        **target,
        "idempotency_key": "release-fact-create",
        "changes": [
            {
                "operation": "create",
                "kind": "decision",
                "title": "Rollout decision",
                "summary": "The rollout is scheduled.",
                "source": source,
            }
        ],
    }
    await call("sync_work_facts", create)
    await call("sync_work_facts", create)
    memory_path = f"/v1/employers/{company_id}/memory"
    memory = (await api.client.get(memory_path, headers=app_headers)).json()["memory"]
    assert len(memory) == 1
    fact_id = memory[0]["id"]
    edited = await api.client.patch(
        f"/v1/memory/{fact_id}", headers=app_headers, json={"summary": "Waiting for sign-off."}
    )
    assert edited.status_code == 200, edited.text
    current = await call("get_work_context", target)
    fact = next(item for item in current["facts"] if item["id"] == fact_id)
    assert fact["summary"] == "Waiting for sign-off."
    await call(
        "sync_work_facts",
        {
            **target,
            "idempotency_key": "release-fact-update",
            "changes": [
                {
                    "operation": "update",
                    "fact_id": fact_id,
                    "expected_revision": fact["revision"],
                    "summary": "Sign-off received. Rollout complete.",
                    "source": source,
                }
            ],
        },
    )
    latest = (await api.client.get(memory_path, headers=app_headers)).json()["memory"]
    assert [(item["id"], item["summary"]) for item in latest] == [
        (fact_id, "Sign-off received. Rollout complete.")
    ]

    notes = "# Release notes\n\nSign-off received. Rollout complete."
    doc = await call(
        "upload_work_document",
        {
            **target,
            "filename": "release.md",
            "text": notes,
            "idempotency_key": "release-document",
        },
    )
    documents = (
        await api.client.get(f"/v1/employers/{company_id}/documents", headers=app_headers)
    ).json()["documents"]
    assert [(item["id"], item["name"]) for item in documents] == [
        (doc["document_id"], "release.md")
    ]
    stored = await call("get_work_document", {**target, "document_id": doc["document_id"]})
    assert stored["text"] == notes
