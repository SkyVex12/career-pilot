"""Resume versions and their pairing with applications (ARCHITECTURE.md, "Resume versions").

A user has one base resume and tailored versions, each owned by one application. An
application's interview packs use its paired version (`app.paired_resume`: the user's choice,
else its newest tailored version, else the base) and nothing else: the version's own digest
(`digest:{uid}:{version}`) and its own memory nodes. Shared by the API, the workers and the
gateway, so all three resolve a pairing and name a pack build the same way.
"""

import hashlib
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from copilot_core import jobs, keys, operations
from copilot_core.db import Conn
from copilot_core.packs import Digest
from copilot_core.valkey_client import Valkey


@dataclass(frozen=True)
class Pairing:
    application_id: UUID
    resume_version_id: UUID | None  # None: the user has no resume yet
    is_base: bool
    manual: bool  # the user chose it, rather than the automatic rule
    jd_sha256: str
    rev: int  # applications.pairing_rev
    resume_revision_id: UUID | None = None
    preparation_deferred: bool = False
    source_unresolved: bool = False


def sha256_text(text: str) -> str:
    """The content hash of a JD or of a resume's text (UTF-8)."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


async def pairing(conn: Conn, application_id: UUID) -> Pairing | None:
    """The application's resume pairing, or None if it is not this user's."""
    row = await conn.fetchrow(
        "select a.id, a.jd_text, a.pairing_rev, a.resume_version_id is not null as manual,"
        " coalesce(a.career_os_baseline ? 'prepare_deferred',false) as deferred,"
        " a.career_os_baseline as baseline,p.rv,v.kind,v.source,v.current_revision_id"
        " from app.applications a"
        " cross join lateral (select app.paired_resume(a.id) as rv) p"
        " left join app.resume_versions v on v.id = p.rv"
        " where a.id = $1",
        application_id,
    )
    if row is None:
        return None
    baseline: dict[str, Any] = row["baseline"] or {}
    source: dict[str, Any] = baseline.get("source_resume") or {}
    unresolved = (
        bool(row["deferred"])
        and not row["manual"]
        and source.get("kind") in ("base", "tailored")
        and not baseline.get("resume_id")
        and (row["kind"] != "tailored" or row["source"] == "career_os")
    )
    return Pairing(
        application_id=row["id"],
        resume_version_id=row["rv"],
        is_base=row["kind"] == "base",
        manual=bool(row["manual"]),
        jd_sha256=sha256_text(str(row["jd_text"])),
        rev=int(row["pairing_rev"]),
        resume_revision_id=row["current_revision_id"],
        preparation_deferred=row["deferred"],
        source_unresolved=unresolved,
    )


def pairing_tag(p: Pairing) -> str:
    """The part of an application pack's idempotency key that names its pairing."""
    rv = p.resume_version_id.hex[:12] if p.resume_version_id else "none"
    tag = f"{rv}:{p.jd_sha256[:8]}:r{p.rev}"
    return f"{tag}:s{p.resume_revision_id}" if p.resume_revision_id else tag


async def version_digest(
    valkey: Valkey, uid: UUID, resume_version_id: UUID | None, is_base: bool
) -> Digest | None:
    """A version's digest. The base's may still sit only at `digest:{uid}` (written before
    resume versions); a tailored version's never falls back, so it never gets the base's."""
    if resume_version_id is None:
        return None
    raw = await valkey.get(keys.resume_digest(uid, resume_version_id))
    if raw is None and is_base:
        raw = await valkey.get(keys.digest(uid))
    return None if raw is None else Digest.model_validate_json(raw)


async def pack_messages(
    conn: Conn,
    valkey: Valkey,
    uid: UUID,
    application_id: UUID,
    embedding_model: str | None,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """`pack.build` for an application and its upcoming interviews, for its current pairing:
    what to enqueue after the pairing, the JD or the paired resume changed."""
    p = await pairing(conn, application_id)
    if p is None or p.preparation_deferred:
        return []
    now = now or datetime.now(UTC)
    digest = await version_digest(valkey, uid, p.resume_version_id, p.is_base)
    version = digest.version if digest else None
    tag = pairing_tag(p)
    out = [
        jobs.pack_build(
            uid, "interview", f"job:{application_id}", now, version, embedding_model, tag
        )
    ]
    for row in await conn.fetch(
        "select id, starts_at from app.interviews"
        " where job_id = $1 and starts_at > now() - interval '2 hours'",
        application_id,
    ):
        out.append(
            jobs.pack_build(
                uid,
                "interview",
                f"interview:{row['id']}",
                row["starts_at"],
                version,
                embedding_model,
                tag,
            )
        )
    return out


async def local_tailored_choice(conn: Conn, application_id: UUID) -> UUID | None:
    """Return the local tailored version taking priority over a pending source attachment."""
    return await conn.fetchval(
        "select v.id from app.applications a join app.resume_versions v"
        " on v.id=app.paired_resume(a.id)"
        " where a.id=$1 and v.kind='tailored' and v.application_id=a.id and v.source<>'career_os'",
        application_id,
    )


async def prepare_application(
    conn: Conn,
    valkey: Valkey,
    uid: UUID,
    application_id: UUID,
    embedding_model: str | None,
    actor: UUID,
) -> None:
    """Accept work for the session pairing. Revision and pack keys deduplicate retries."""
    row = await conn.fetchrow(
        "select career_os_baseline as baseline,resume_version_id from app.applications"
        " where id=$1 for update",
        application_id,
    )
    if row is None:
        return
    baseline: dict[str, Any] = row["baseline"] or {}
    if (
        not row["resume_version_id"]
        and not await local_tailored_choice(conn, application_id)
        and (
            baseline.get("detail_pending")
            or (
                (baseline.get("resume_pending") or baseline.get("file_on_setup"))
                and not baseline.get("resume_id")
            )
        )
    ):
        # Wait for the source attachment instead of substituting the workspace base.
        return
    if baseline.get("prepare_deferred"):
        await conn.execute(
            "update app.applications set career_os_baseline=career_os_baseline-'prepare_deferred'"
            " where id=$1",
            application_id,
        )
    version = await conn.fetchrow(
        "select id,status,content_sha256,current_revision_id from app.resume_versions"
        " where id=app.paired_resume($1) for update",
        application_id,
    )
    if version and version["status"] in ("saved", "failed"):
        await conn.execute(
            "update app.resume_versions set status='extracting' where id=$1", version["id"]
        )
        await operations.enqueue(
            conn,
            jobs.resume_extract(
                uid,
                version["id"],
                version["content_sha256"],
                resume_revision_id=version["current_revision_id"],
            ),
            account_id=actor,
        )
    if version and version["status"] in ("saved", "extracting", "failed"):
        # Extraction builds the digest, then queues packs for applications using that version.
        return
    for message in await pack_messages(conn, valkey, uid, application_id, embedding_model):
        await operations.enqueue(conn, message, account_id=actor)


async def applications_using(conn: Conn, resume_version_id: UUID) -> list[UUID]:
    """Applications whose interview packs use this version."""
    rows = await conn.fetch(
        "select id from app.applications where app.paired_resume(id) = $1 order by id",
        resume_version_id,
    )
    return [r["id"] for r in rows]


async def base_version(conn: Conn, uid: UUID) -> UUID | None:
    return await conn.fetchval(
        "select id from app.resume_versions where user_id = $1 and kind = 'base'", uid
    )


async def application_defers_extraction(conn: Conn, application_id: UUID) -> bool | None:
    """Serialize a tailored attachment with session preparation for its application."""
    return await conn.fetchval(
        "select coalesce(career_os_baseline ? 'prepare_deferred',false)"
        " from app.applications where id=$1 for update",
        application_id,
    )


async def attach_document(
    conn: Conn,
    uid: UUID,
    document_id: UUID,
    sha256: str,
    application_id: UUID | None,
    resume_version_id: UUID | None,
    label: str | None,
    *,
    defer_extraction: bool = False,
) -> UUID:
    """Make an uploaded resume file a version's content: the version it names, else a new
    tailored version of its application, else the base (created on first upload). Returns the
    version containing that file."""
    from copilot_core.ids import uuid7

    status = "saved" if defer_extraction else "extracting"
    replace = (
        "update app.resume_versions set source = 'file', document_id = $2, text_enc = null,"
        " key_version = null, file_s3_key = null, file_name_enc = null,"
        " file_content_type = null, career_os_ref = null, pulled_at = null,"
        " content_sha256 = $3, status = $5, label = coalesce($4, label),"
        " updated_at = now() where id = $1 returning id"
    )
    target = resume_version_id
    if target is None and application_id is None:
        target = await base_version(conn, uid)
    if target is not None:
        done = await conn.fetchval(replace, target, document_id, sha256, label, status)
        if done is not None:
            await conn.execute(
                "update app.documents set resume_version_id = $2 where id = $1", document_id, done
            )
            return done
    new_id = uuid7()
    kind = "tailored" if application_id is not None else "base"
    await conn.execute(
        "insert into app.resume_versions (id, user_id, kind, application_id, label, source,"
        " document_id, content_sha256, status) values ($1, $2, $3, $4, $5, 'file', $6, $7, $8)",
        new_id, uid, kind, application_id,
        label or ("Base resume" if kind == "base" else "Tailored resume"),
        document_id, sha256, status,
    )  # fmt: skip
    await conn.execute(
        "update app.documents set resume_version_id = $2 where id = $1", document_id, new_id
    )
    return new_id
