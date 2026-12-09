"""Load the files explicitly attached to an interview, in selection order."""

import asyncio
import time
from collections.abc import Sequence
from uuid import UUID

from copilot_core import jobs, keys
from copilot_core.db import Conn
from copilot_core.valkey_client import Valkey, text
from copilot_core.workplace import MAX_FOCUS_DOCUMENTS

MAX_CONTEXT_CHARS = 24_000


class DocumentsPreparing(ValueError):
    """A selected file is being read or its live copy is being restored."""


async def load_selected(
    conn: Conn,
    user_id: UUID,
    application_id: UUID | None,
    document_ids: Sequence[UUID],
    cache: Valkey,
    queue: jobs.JobQueue,
) -> str:
    content, _ = await load_selected_revisions(
        conn, user_id, application_id, document_ids, cache, queue
    )
    return content


async def load_selected_revisions(
    conn: Conn,
    user_id: UUID,
    application_id: UUID | None,
    document_ids: Sequence[UUID],
    cache: Valkey,
    queue: jobs.JobQueue,
) -> tuple[str, list[UUID]]:
    """Resolve selected attachments once, pinning both filenames and source IDs for this call."""
    ids = list(dict.fromkeys(document_ids))
    if not ids:
        return "", []
    if len(ids) > MAX_FOCUS_DOCUMENTS:
        raise ValueError(f"Select at most {MAX_FOCUS_DOCUMENTS} interview documents.")
    rows = await conn.fetch(
        "select d.id, coalesce(r.id,d.id) as source_id, coalesce(r.status,d.status) as status,"
        " case when r.id is null then d.label else r.label end as label from app.documents d"
        " left join app.documents r on r.interview_parent_id=d.id"
        " and r.interview_revision_state='current'"
        " where d.user_id=$1 and (d.application_id is null or d.application_id=$2::uuid)"
        " and d.kind='interview_document' and d.interview_parent_id is null"
        " and d.id=any($3::uuid[])",
        user_id, application_id, ids,
    )  # fmt: skip
    if len(rows) != len(ids) or any(row["status"] == "failed" for row in rows):
        raise ValueError("A selected interview document is unavailable. Check your selection.")
    if any(row["status"] != "ingested" for row in rows):
        raise DocumentsPreparing("Preparing the selected interview documents.")
    sources = {row["id"]: row["source_id"] for row in rows}
    revision_ids = [sources[doc_id] for doc_id in ids]
    values = await cache.mget([keys.interview_document(user_id, rev) for rev in revision_ids])
    missing = [rev for rev, value in zip(revision_ids, values, strict=True) if value is None]
    if missing:
        # The original upload outlives the cache. Coalesce retries into one job per file
        # per minute; a later eviction must get a fresh operation key.
        minute = int(time.time() // 60)
        repairs = [
            jobs.envelope(
                "memory.extract",
                f"memory.extract:{user_id}:{doc_id}:restore:{minute}",
                user_id,
                {"document_id": str(doc_id)},
            )
            for doc_id in missing
        ]
        try:
            await asyncio.gather(*(queue.send(repair) for repair in repairs))
        except Exception as exc:
            raise ConnectionError("Could not prepare the selected interview documents.") from exc
        raise DocumentsPreparing("Preparing the selected interview documents.")
    labels = {row["id"]: row["label"] or "Interview document" for row in rows}
    remaining = MAX_CONTEXT_CHARS
    # Reserve space for each chosen file. Short documents leave their unused budget
    # available for the longer ones, independent of selection order.
    excerpts: dict[UUID, str] = {}
    by_length = sorted(zip(ids, map(text, values), strict=True), key=lambda item: len(item[1]))
    for index, (doc_id, body) in enumerate(by_length):
        limit = remaining // (len(ids) - index)
        excerpt = body if len(body) <= limit else body[: limit - 1] + "…"
        excerpts[doc_id] = excerpt
        remaining -= len(excerpt)
    return "\n\n".join(f"{labels[doc_id]}\n{excerpts[doc_id]}" for doc_id in ids), revision_ids
