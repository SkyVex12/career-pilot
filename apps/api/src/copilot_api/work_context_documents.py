"""MCP access to the same encrypted company documents used by Work, live calls and Ask."""

import base64
import hashlib
from pathlib import PurePath
from typing import Any, Literal
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

from copilot_api.deps import Services
from copilot_api.routes import employers
from copilot_api.work_context_sync import record_sync, replay_sync, work_target
from copilot_core.auth import Principal
from copilot_core.db import Conn


def max_document_request_bytes(max_document_bytes: int) -> int:
    """Allow the configured file limit in base64, with room for the MCP envelope."""
    return 4 * ((max_document_bytes + 2) // 3) + 65536


class GetWorkDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile_id: UUID
    employer_id: UUID
    document_id: UUID
    offset: int = Field(default=0, ge=0, description="Zero-based character offset.")
    limit: int = Field(default=6000, ge=1, le=12000, description="Maximum characters to return.")


class UploadWorkDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile_id: UUID
    employer_id: UUID
    idempotency_key: str = Field(min_length=1, max_length=128)
    filename: str = Field(min_length=1, max_length=255)
    content_type: Literal["text/plain", "text/markdown"] | None = Field(
        default=None, description="Inferred for .md, .markdown and .txt files."
    )
    text: str | None = Field(default=None, description="UTF-8 document text. Omit content_base64.")
    content_base64: str | None = Field(
        default=None, description="Base64 of the original UTF-8 file bytes. Omit text."
    )
    expected_document_id: UUID | None = Field(
        default=None, description="Required to replace the current document of this name."
    )

    @model_validator(mode="after")
    def validate_upload(self) -> "UploadWorkDocument":
        if (self.text is None) == (self.content_base64 is None):
            raise ValueError("Supply exactly one of text and content_base64.")
        if not self.filename.strip() or any(ord(char) < 32 for char in self.filename):
            raise ValueError("Supply a filename without control characters.")
        if self.content_type is None and PurePath(self.filename.strip()).suffix.lower() not in {
            ".md",
            ".markdown",
            ".txt",
        }:
            raise ValueError("Specify text/plain or text/markdown, or use a .txt or .md filename.")
        return self

    def file_bytes(self, max_bytes: int) -> tuple[bytes, str]:
        kind = self.content_type or (
            "text/plain" if self.filename.strip().lower().endswith(".txt") else "text/markdown"
        )
        if self.text is not None:
            try:
                body = self.text.encode("utf-8")
            except UnicodeEncodeError as exc:
                raise HTTPException(422, "A text file must be UTF-8.") from exc
        else:
            assert self.content_base64 is not None
            if len(self.content_base64) > 4 * ((max_bytes + 2) // 3):
                raise HTTPException(413, f"files are at most {max_bytes} bytes")
            try:
                body = base64.b64decode(self.content_base64, validate=True)
            except ValueError as exc:
                raise HTTPException(422, "content_base64 must be valid base64.") from exc
        employers.validate_upload_bytes(body, kind, max_bytes)
        return body, kind


async def list_work_documents(
    svc: Services,
    conn: Conn,
    profile: Principal,
    employer_id: UUID,
    limit: int = 50,
    after_document_id: UUID | None = None,
) -> list[dict[str, Any]]:
    rows = await conn.fetch(
        "select id, name_enc, key_version, content_type, size_bytes, status, created_at "
        "from app.company_documents where employer_id=$1 and work_log_id is null "
        "and ($3::uuid is null or id>$3) order by id limit $2",
        employer_id,
        limit,
        after_document_id,
    )
    return [
        {
            "id": str(row["id"]),
            "name": await employers.company_document_name(svc, conn, profile, row),
            "content_type": row["content_type"],
            "size_bytes": row["size_bytes"],
            "status": row["status"],
            "created_at": row["created_at"].isoformat(),
        }
        for row in rows
    ]


async def get_work_document(
    svc: Services, account: Principal, arguments: GetWorkDocument
) -> dict[str, Any]:
    async with work_target(svc, account, arguments.profile_id, arguments.employer_id) as (
        conn,
        profile,
    ):
        row = await conn.fetchrow(
            "select id, name_enc, key_version, content_type, s3_key, sha256, status "
            "from app.company_documents where id=$1 and employer_id=$2 and work_log_id is null",
            arguments.document_id,
            arguments.employer_id,
        )
        if row is None:
            raise HTTPException(404, "No such company document.")
        if row["content_type"] not in employers.KNOWLEDGE_TYPES:
            raise HTTPException(415, "Only Markdown and plain text company documents can be read.")
        sealed = await svc.store.get(row["s3_key"])
        if sealed is None:
            raise HTTPException(409, "The original file is unavailable.")
        body = await svc.crypto.decrypt_bytes(
            conn, profile.user_id, "company_documents", str(row["id"]), sealed, row["key_version"]
        )
        if hashlib.sha256(body).hexdigest() != row["sha256"]:
            raise HTTPException(409, "The original file differs from the stored document.")
        name = await employers.company_document_name(svc, conn, profile, row)
    text = body.decode("utf-8")
    if arguments.offset > len(text):
        raise HTTPException(422, "The character offset is beyond the end of this document.")
    end = min(arguments.offset + arguments.limit, len(text))
    return {
        "document_id": str(row["id"]),
        "name": name,
        "content_type": row["content_type"],
        "sha256": row["sha256"],
        "status": row["status"],
        "text": text[arguments.offset : end],
        "offset": arguments.offset,
        "next_offset": end if end < len(text) else None,
        "total_characters": len(text),
    }


async def upload_work_document(
    svc: Services, account: Principal, arguments: UploadWorkDocument
) -> dict[str, Any]:
    name = arguments.filename.strip()
    upload, kind = arguments.file_bytes(svc.settings.max_document_bytes)
    payload = {
        "filename": name,
        "content_type": kind,
        "sha256": hashlib.sha256(upload).hexdigest(),
        "expected_document_id": str(arguments.expected_document_id)
        if arguments.expected_document_id
        else None,
    }
    async with work_target(
        svc, account, arguments.profile_id, arguments.employer_id, write=True
    ) as (
        conn,
        profile,
    ):
        receipt = (
            account.user_id,
            profile.user_id,
            arguments.employer_id,
            "upload_work_document",
            arguments.idempotency_key,
        )
        previous = await replay_sync(conn, *receipt, payload)
        if previous is not None:
            return previous
        # A storage write can survive a database rollback. A retry uses the same object
        # key while the document record retains its time-ordered ID for same-name revisions.
        storage_id = uuid5(
            NAMESPACE_URL,
            f"coruby/work-document/{account.user_id}/{profile.user_id}/"
            f"{arguments.employer_id}/{arguments.idempotency_key}",
        )
        doc = await employers.store_knowledge_document(
            svc,
            conn,
            profile,
            arguments.employer_id,
            upload,
            kind,
            name,
            replace=arguments.expected_document_id,
            storage_id=storage_id,
        )
        result = {"document_id": doc["id"], "status": doc["status"], "replaces": doc["replaces"]}
        await record_sync(conn, *receipt, payload, result)
    return result
