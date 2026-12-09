"""`POST /documents` (presigned upload), `GET /documents`, `POST /documents/{id}/ingest`.

The client declares the content type, size and SHA-256 up front; the upload goes straight to
S3 under `uploads/{user_id}/`. Ingest checks that the object arrived, marks the document
`ingesting` and enqueues `memory.extract`, which checks the hash again before reading it and
ends as `ingested` or `failed`.

A resume upload is a resume version's content (ARCHITECTURE.md, "Resume versions"): with
`application_id` a new tailored version of that application, with `resume_version_id` new
content for that version, with neither the base. Ingest attaches it to its version and
enqueues `resume.extract`. A job description upload with `application_id` fills that
application's JD; without, it becomes a new application. Interview documents retain their
filename. Uploads attached to an application can be selected for that role's interviews.
General uploads can be selected for any interview in the same workspace. They can be removed
with `DELETE /documents/{id}`. To replace the file, pass its ID as `replace_document_id` when
creating an upload and ingest the returned upload ID. The selected attachment serves the
new revision after its text has been extracted.

`GET /documents` also says what the documents have produced so far: the base resume's hot
digest, and for each job description the application it became. Packs are on
`GET /applications`.
"""

from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.deps import SvcDep, UserDep
from copilot_core import keys, resumes
from copilot_core.document_limits import MAX_OFFICE_BYTES, MAX_PDF_BYTES, WORD_CONTENT_TYPES
from copilot_core.ids import uuid7
from copilot_core.packs import Digest
from copilot_core.storage import document_key

router = APIRouter()

INGESTED_KINDS = ("resume", "job_description", "interview_document")


class DocumentIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["resume", "job_description", "interview_document", "linkedin_export", "other"]
    content_type: Literal[
        "application/pdf",
        "text/plain",
        "text/markdown",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ]
    size_bytes: int = Field(gt=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    application_id: UUID | None = None
    resume_version_id: UUID | None = None
    replace_document_id: UUID | None = None
    label: str | None = Field(default=None, min_length=1, max_length=200)


def _doc(row: Any) -> dict[str, Any]:
    job_id = row.get("job_id") or row.get("application_id")
    return {
        "id": str(row["id"]),
        "kind": row["kind"],
        "content_type": row["content_type"],
        "label": row.get("label"),
        "status": row["status"],
        "replacement_status": row.get("replacement_status"),
        "replacement_label": row.get("replacement_label"),
        "created_at": row["created_at"].isoformat(),
        "job_id": str(job_id) if job_id else None,
        "application_id": str(job_id) if job_id else None,
        "resume_version_id": str(row["resume_version_id"])
        if row.get("resume_version_id")
        else None,
    }


def _upload_limit(kind: str, content_type: str | None, configured_limit: int) -> int:
    if content_type in WORD_CONTENT_TYPES:
        if kind != "interview_document":
            raise HTTPException(422, "Word uploads are supported for interview documents")
        return min(configured_limit, MAX_OFFICE_BYTES)
    if kind == "interview_document" and content_type == "application/pdf":
        return min(configured_limit, MAX_PDF_BYTES)
    return configured_limit


@router.post("/documents", status_code=201)
async def create_document(body: DocumentIn, svc: SvcDep, user: UserDep) -> dict[str, Any]:
    limit = _upload_limit(body.kind, body.content_type, svc.settings.max_document_bytes)
    if body.size_bytes > limit:
        raise HTTPException(413, f"documents are at most {limit} bytes")
    if body.application_id and body.kind not in INGESTED_KINDS:
        raise HTTPException(422, "this document kind cannot be attached to an application")
    if body.resume_version_id and body.kind != "resume":
        raise HTTPException(422, "only a resume can supply a resume version's content")
    if body.replace_document_id and body.kind != "interview_document":
        raise HTTPException(422, "only interview documents can be replaced here")
    doc_id = uuid7()
    key = document_key(user.user_id, doc_id, body.content_type)
    async with svc.tx(user) as conn:
        if (
            body.application_id is not None
            and await conn.fetchval(
                "select 1 from app.applications where id = $1 for key share", body.application_id
            )
            is None
        ):
            raise HTTPException(404, "no such application")
        if body.resume_version_id is not None:
            owner = await conn.fetchval(
                "select application_id from app.resume_versions where id = $1",
                body.resume_version_id,
            )
            exists = await conn.fetchval(
                "select 1 from app.resume_versions where id = $1", body.resume_version_id
            )
            if exists is None:
                raise HTTPException(404, "no such resume version")
            if body.application_id is not None and owner != body.application_id:
                raise HTTPException(422, "that resume version belongs to another application")
        if body.replace_document_id is not None:
            parent = await conn.fetchval(
                "select id from app.documents where id=$1 and user_id=$2"
                " and application_id is not distinct from $3::uuid and kind='interview_document'"
                " and interview_parent_id is null for update",
                body.replace_document_id, user.user_id, body.application_id,
            )  # fmt: skip
            if parent is None:
                raise HTTPException(404, "no such interview document in this application")
            # A fresh attempt supersedes an unfinished upload, including an abandoned PUT.
            # The parent lock also orders worker promotion and deletion of this attachment.
            await conn.execute(
                "delete from app.documents where interview_parent_id=$1"
                " and interview_revision_state='pending'", parent,
            )  # fmt: skip
        await conn.execute(
            "insert into app.documents (id, user_id, kind, s3_key, sha256, content_type,"
            " application_id, resume_version_id, label, interview_parent_id,"
            " interview_revision_state) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
            doc_id, user.user_id, body.kind, key, body.sha256, body.content_type,
            body.application_id, body.resume_version_id, body.label, body.replace_document_id,
            "pending" if body.replace_document_id is not None else None,
        )  # fmt: skip
    upload = await svc.store.presign_put(key, body.content_type, svc.settings.upload_url_ttl_s)
    return {"document_id": str(doc_id), "upload": upload}


@router.get("/documents")
async def list_documents(svc: SvcDep, user: UserDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        rows = await conn.fetch(
            "select d.id, d.kind, coalesce(r.content_type,d.content_type) as content_type,"
            " coalesce(r.status,d.status) as status, d.created_at,"
            " case when r.id is null then d.label else r.label end as label,"
            " p.status as replacement_status, p.label as replacement_label,"
            " coalesce(a.id, d.application_id) as job_id, d.resume_version_id"
            " from app.documents d left join app.applications a on a.id = d.id"
            " left join app.documents r on r.interview_parent_id=d.id"
            " and r.interview_revision_state='current'"
            " left join app.documents p on p.interview_parent_id=d.id"
            " and p.interview_revision_state='pending' and p.status in ('ingesting','failed')"
            " where d.user_id=$1 and d.interview_parent_id is null order by d.id desc",
            user.user_id,
        )
    raw = await svc.valkey.get(keys.digest(user.user_id))
    digest = None
    if raw is not None:
        d = Digest.model_validate_json(raw)
        digest = {"version": d.version, "built_at": d.built_at, "facts": len(d.refs)}
    return {"documents": [_doc(r) for r in rows], "digest": digest}


@router.delete("/documents/{document_id}", status_code=204)
async def delete_interview_document(document_id: UUID, svc: SvcDep, user: UserDep) -> Response:
    async with svc.tx(user) as conn:
        parent = await conn.fetchval(
            "select id from app.documents where id=$1 and user_id=$2 and kind='interview_document'"
            " and interview_parent_id is null for update",
            document_id, user.user_id,
        )  # fmt: skip
        if parent is None:
            raise HTTPException(404, "no such interview document")
        revisions = await conn.fetch(
            "select id from app.documents where interview_parent_id=$1", document_id
        )
        await conn.execute("delete from app.documents where id=$1", document_id)
        await svc.valkey.delete(
            keys.interview_document(user.user_id, document_id),
            *(keys.interview_document(user.user_id, row["id"]) for row in revisions),
        )
    return Response(status_code=204)


@router.post("/documents/{document_id}/ingest", status_code=202)
async def ingest(document_id: UUID, svc: SvcDep, user: UserDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        row = await conn.fetchrow(
            "select id, kind, content_type, status, created_at, s3_key, sha256,"
            " application_id, resume_version_id, label from app.documents where id = $1",
            document_id,
        )
    if row is None:
        raise HTTPException(404, "no such document")
    if row["kind"] not in INGESTED_KINDS:
        raise HTTPException(422, f"{row['kind']} documents are not ingested yet")
    if row["status"] in ("ingested", "ingesting"):
        return _doc(row)
    if row["status"] == "failed":
        raise HTTPException(409, "this document could not be read; upload it again")
    head = await svc.store.head(row["s3_key"])
    if head is None:
        raise HTTPException(409, "the document has not been uploaded yet")
    limit = _upload_limit(row["kind"], row["content_type"], svc.settings.max_document_bytes)
    if int(head.get("ContentLength", 0)) > limit:
        raise HTTPException(413, "the uploaded document is too large")
    async with svc.tx(user) as conn:
        deferred = False
        if row["kind"] == "resume":
            application_id = row["application_id"]
            if application_id is None and row["resume_version_id"] is not None:
                application_id = await conn.fetchval(
                    "select application_id from app.resume_versions where id=$1",
                    row["resume_version_id"],
                )
            if application_id is not None:
                deferred = bool(await resumes.application_defers_extraction(conn, application_id))
        updated = await conn.execute(
            "update app.documents set status = 'ingesting' where id = $1 and status = 'uploaded'",
            document_id,
        )
        if updated != "UPDATE 1":
            actual = await conn.fetchrow("select * from app.documents where id=$1", document_id)
            if actual is None:
                raise HTTPException(404, "no such document")
            if actual["status"] == "failed":
                raise HTTPException(409, "this document could not be read; upload it again")
            return _doc(actual)
        version = None
        if row["kind"] == "resume":
            # The file becomes its version's content; resume.extract reads it from there.
            version = await resumes.attach_document(
                conn, user.user_id, document_id, row["sha256"], row["application_id"],
                row["resume_version_id"], row["label"], defer_extraction=deferred,
            )  # fmt: skip
            if not deferred:
                await svc.extract_resume(conn, user.user_id, version, row["sha256"])
        else:
            key = f"memory.extract:{user.user_id}:{document_id}:{row['sha256']}"
            await svc.enqueue(
                "memory.extract", key, user.user_id, {"document_id": str(document_id)}, conn=conn
            )
    if row["kind"] == "resume":
        return {**_doc(row), "status": "ingesting",
                "resume_version_id": str(version) if version else None}  # fmt: skip
    # One extraction per uploaded content (the key also names the document: two uploads of
    # the same file are two documents, each ingested once).
    return {**_doc(row), "status": "ingesting"}
