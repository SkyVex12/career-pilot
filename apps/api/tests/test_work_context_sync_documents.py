import base64
import hashlib
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from apps.api.tests.test_personal_ai_oauth_stack import BASE, REDIRECT, exchange, prepare
from copilot_api.testing import Api
from copilot_api.work_context_documents import UploadWorkDocument, max_document_request_bytes


def document(**changes) -> UploadWorkDocument:
    return UploadWorkDocument.model_validate(
        {
            "profile_id": str(uuid4()),
            "employer_id": str(uuid4()),
            "idempotency_key": "first-file",
            "filename": "project.md",
            **changes,
        }
    )


def test_authored_and_encoded_uploads_obey_the_file_byte_limit():
    original = "Résumé\r\n".encode()
    encoded = base64.b64encode(original).decode()
    assert document(text=original.decode()).file_bytes(len(original)) == (original, "text/markdown")
    assert document(content_base64=encoded).file_bytes(len(original)) == (original, "text/markdown")
    assert max_document_request_bytes(len(original)) > len(encoded)
    with pytest.raises(HTTPException, match="at most"):
        document(content_base64=encoded).file_bytes(len(original) - 1)
    with pytest.raises(HTTPException, match="UTF-8"):
        document(content_base64="/w==").file_bytes(10)
    with pytest.raises(HTTPException, match="base64"):
        document(content_base64="not base64!").file_bytes(100)
    with pytest.raises(ValidationError):
        document(text="Hello", content_base64=encoded)
    with pytest.raises(ValidationError):
        document(filename="report.pdf", content_base64=encoded)


@pytest.mark.stack
@pytest.mark.asyncio(loop_scope="session")
async def test_mcp_documents_appear_in_work_and_can_be_read_retried_and_replaced(api: Api):
    api.svc.settings.personal_ai_oauth_issuer = BASE
    api.svc.settings.personal_ai_oauth_clients = {"fixture-host": [REDIRECT]}

    async def authorize(app_headers):
        assert (await api.client.get("/v1/me", headers=app_headers)).status_code == 200
        code = await prepare(api, app_headers, "work:read work:documents")
        token = await exchange(api, code)
        assert token.status_code == 200, token.text
        return {"Authorization": "Bearer " + token.json()["access_token"]}

    uid, headers = api.user()
    host = await authorize(headers)
    created = await api.client.post("/v1/employers", headers=headers, json={"name": "Example team"})
    assert created.status_code == 201, created.text
    employer = created.json()["id"]
    scope = {"profile_id": str(uid), "employer_id": employer}
    source = "# Launch\r\nCafé ready\r\n"
    upload = {**scope, "idempotency_key": "first-file", "filename": "notes.md", "text": source}

    async def tool(name, args, authorization=host):
        response = await api.client.post(
            "/v1/personal-ai/mcp",
            headers=authorization,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": args},
            },
        )
        assert response.status_code == 200, response.text
        return response.json()["result"]

    accepted = await tool("upload_work_document", upload)
    assert not accepted["isError"], accepted
    receipt = accepted["structuredContent"]
    doc_id = receipt["document_id"]
    assert receipt["status"] == "ingesting"
    encoded = {k: v for k, v in upload.items() if k != "text"}
    encoded["content_base64"] = base64.b64encode(source.encode()).decode()
    duplicate = await tool("upload_work_document", encoded)
    assert duplicate["structuredContent"] == receipt
    assert (await tool("upload_work_document", {**upload, "text": "Different body"}))["isError"]
    assert len(api.take("knowledge.index")) == 1

    listed = await api.client.get(f"/v1/employers/{employer}/documents", headers=headers)
    assert listed.status_code == 200, listed.text
    assert [(d["id"], d["name"]) for d in listed.json()["documents"]] == [(doc_id, "notes.md")]
    read = {**scope, "document_id": doc_id, "limit": 12}
    first = (await tool("get_work_document", read))["structuredContent"]
    second = (await tool("get_work_document", {**read, "offset": first["next_offset"]}))[
        "structuredContent"
    ]
    assert first["text"] + second["text"] == source
    assert second["next_offset"] is None
    assert first["sha256"] == hashlib.sha256(source.encode()).hexdigest()

    other_uid, other_app_headers = api.user()
    other_headers = await authorize(other_app_headers)
    assert (await tool("get_work_document", {**read, "profile_id": str(other_uid)}, other_headers))[
        "isError"
    ]
    second_upload = {**upload, "idempotency_key": "replace-file", "text": "New project status"}
    assert (await tool("upload_work_document", second_upload))["isError"]
    replaced = await tool("upload_work_document", {**second_upload, "expected_document_id": doc_id})
    assert replaced["structuredContent"]["replaces"] == doc_id
    stale = {**second_upload, "idempotency_key": "stale-file", "expected_document_id": doc_id}
    assert (await tool("upload_work_document", stale))["isError"]

    # Base64 of a full-size fixture document exceeds the brief transport limit.
    max_bytes = api.svc.settings.max_document_bytes
    larger_file = b"r" * (max_bytes - 2) + b"\r\n"
    larger_upload = {
        **scope,
        "idempotency_key": "rollout-file",
        "filename": "rollout.txt",
        "content_base64": base64.b64encode(larger_file).decode(),
    }
    over_limit = {
        **larger_upload,
        "content_base64": base64.b64encode(larger_file + b"x").decode(),
    }
    rejected = await tool("upload_work_document", over_limit)
    assert rejected["isError"], rejected
    assert f"at most {max_bytes} bytes" in rejected["content"][0]["text"]
    large_result = await tool("upload_work_document", larger_upload)
    assert not large_result["isError"], large_result
    larger = large_result["structuredContent"]
    tail = (
        await tool(
            "get_work_document",
            {
                **scope,
                "document_id": larger["document_id"],
                "offset": len(larger_file) - 10,
            },
        )
    )["structuredContent"]
    assert tail["text"].encode() == larger_file[-10:]
    assert tail["next_offset"] is None
