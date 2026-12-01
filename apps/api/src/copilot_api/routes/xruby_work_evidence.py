"""User-selected work records that the recipient may retain under explicit consent."""

import asyncio
from datetime import UTC, date, datetime, time
from typing import Any, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from copilot_api.deps import Services, SvcDep
from copilot_api.routes import xruby_reads as reads
from copilot_api.routes.xruby_oauth import EVIDENCE_SCOPE, Delegated, Delegation, read_scope
from copilot_core.crypto import segment_row_id
from copilot_core.db import Conn

router = APIRouter(prefix="/v1/xruby/work-evidence", tags=["xruby-delegation"])
Kind = Literal["work_meeting", "work_log", "work_item"]
SOURCE_SCOPES = {"work_log": "xruby:retrospective:read", "work_item": "xruby:work:read"}
MEETING_WHERE = (
    "user_id=$1 and employer_id=$2 and created_by_account_id=$3"
    " and (private_context_account_id is null or private_context_account_id=$3)"
    " and mode in ('meeting','standup') and store_transcript and ended_at is not null"
    " and (expires_at is null or expires_at>clock_timestamp())"
    " and exists(select 1 from app.transcript_segments t where t.session_id=s.id"
    " and t.user_id=s.user_id and t.channel='me')"
    # The owner checks positive writer proof and rejects any foreign or unbound writer.
    " and app.owns_meeting_speech(s.id)"
)


def require_personal(grant: Delegation, kind: Kind) -> None:
    scopes = set(grant.record["scope"].split())
    required = {EVIDENCE_SCOPE, "xruby:sources:read"}
    if kind in SOURCE_SCOPES:
        required.add(SOURCE_SCOPES[kind])
    if grant.account.user_id != grant.profile_id or not grant.employer_id or not required <= scopes:
        raise HTTPException(403, "Select your own profile and grant export of this type of work")


async def meeting(
    conn: Conn, svc: Services, grant: Delegation, identifier: UUID, zone: str
) -> dict[str, Any]:
    row = await conn.fetchrow(
        "select left(title,200) as title,started_at from app.sessions s where "
        + MEETING_WHERE
        + " and id=$4 for share of s",
        grant.profile_id,
        grant.employer_id,
        grant.account.user_id,
        identifier,
    )
    if row is None:
        raise HTTPException(404, "Meeting speech is unavailable")
    # Bound the transfer before decrypting, including a single oversized segment. A larger
    # recording has a marked excerpt rather than silently presenting its beginning as complete.
    segments = await conn.fetch(
        "with first_segments as (select seg_id,start_ms,text_enc,key_version"
        " from app.transcript_segments where session_id=$1 and user_id=$2 and channel='me'"
        " order by start_ms,seg_id limit 801)"
        " select seg_id,start_ms,key_version,case when sum(octet_length(text_enc))"
        " over (order by start_ms,seg_id)<=48000 then text_enc end as sealed"
        " from first_segments order by start_ms,seg_id",
        identifier,
        grant.profile_id,
    )
    lines: list[str] = []
    truncated = len(segments) > 800
    for segment in segments[:800]:
        if segment["sealed"] is None:
            truncated = True
            break
        text = await svc.crypto.decrypt(
            conn,
            grant.profile_id,
            "transcript_segments",
            segment_row_id(identifier, "me", segment["seg_id"]),
            segment["sealed"],
            segment["key_version"],
        )
        # Each line has exactly one server-assigned speaker label.
        text = " ".join(text.split())
        if text:
            seconds = max(0, segment["start_ms"] // 1000)
            lines.append(f"{seconds // 60:02d}:{seconds % 60:02d} You: {text}")
    if not lines:
        raise HTTPException(
            413 if truncated else 404, "No available microphone speech in this meeting"
        )
    content = {
        "title": row["title"] or "Work meeting",
        "day": row["started_at"].astimezone(ZoneInfo(zone)).date().isoformat(),
        "text": "\n".join(lines),
        "provenance": "own_meeting_speech",
        "truncated": truncated,
    }
    return {**reads.citation(grant, "work_meeting", identifier, content), "content": content}


async def source(
    conn: Conn, svc: Services, grant: Delegation, kind: Kind, identifier: UUID, zone: str
) -> dict[str, Any]:
    if kind == "work_meeting":
        value = await meeting(conn, svc, grant, identifier, zone)
    elif kind == "work_log":
        author = await conn.fetchrow(
            "select r.text_authored_by_profile_owner from app.work_logs w"
            " join app.work_log_revisions r"
            " on r.id=w.current_revision_id and r.work_log_id=w.id and r.workspace_id=w.user_id"
            " where w.id=$1 and w.user_id=$2 and w.employer_id=$3"
            " and r.text_authored_by_profile_owner is not false for share of w",
            identifier,
            grant.profile_id,
            grant.employer_id,
        )
        if author is None:
            raise HTTPException(404, "Work log is unavailable")
        value = await reads.source(conn, svc, grant, kind, identifier)
        if author["text_authored_by_profile_owner"] is None:
            content = {**value["content"], "provenance": "profile_log_author_unrecorded"}
            value = {
                **reads.citation(grant, kind, identifier, content, value["revision"]),
                "content": content,
            }
    else:
        value = await reads.source(conn, svc, grant, kind, identifier)
    return {**value, "path": f"/v1/xruby/work-evidence/{kind}/{identifier}"}


@router.get("")
async def available(
    request: Request,
    svc: SvcDep,
    grant: Delegated,
    kind: Kind,
    start: date | None = None,
    end: date | None = None,
    limit: int = Query(8, ge=1, le=8),
    cursor: str | None = None,
) -> JSONResponse:
    reads.query_fields(request, {"kind", "start", "end", "limit", "cursor"})
    require_personal(grant, kind)
    if kind == "work_item":
        if start is not None or end is not None:
            raise HTTPException(422, "Work context is listed without dates")
    elif start is None or end is None or not 0 < (end - start).days <= 31:
        raise HTTPException(422, "Select a date window of 1 to 31 days with an exclusive end")
    async with asyncio.timeout(15), read_scope(svc, grant, EVIDENCE_SCOPE) as conn:
        zone = await reads.timezone(conn, grant)
        state = await reads.page_state(
            svc,
            grant,
            "evidence",
            {
                "kind": kind,
                "start": str(start),
                "end": str(end),
                "limit": limit,
                "timezone": zone,
            },
            cursor,
        )
        after = UUID(state["after"]) if state["after"] else None
        if kind == "work_meeting":
            assert start is not None
            assert end is not None
            rows = await conn.fetch(
                "select id from app.sessions s where "
                + MEETING_WHERE
                + " and started_at>=$4 and started_at<$5 and ($6::uuid is null or id>$6)"
                " order by id limit $7",
                grant.profile_id,
                grant.employer_id,
                grant.account.user_id,
                datetime.combine(start, time(), ZoneInfo(zone)).astimezone(UTC),
                datetime.combine(end, time(), ZoneInfo(zone)).astimezone(UTC),
                after,
                limit + 1,
            )
        elif kind == "work_log":
            rows = await conn.fetch(
                "select w.id from app.work_logs w join app.work_log_revisions r"
                " on r.id=w.current_revision_id and r.work_log_id=w.id and r.workspace_id=w.user_id"
                " where w.user_id=$1 and w.employer_id=$2 and w.day>=$3 and w.day<$4"
                " and r.text_authored_by_profile_owner is not false"
                " and ($5::uuid is null or w.id>$5) order by w.id limit $6",
                grant.profile_id,
                grant.employer_id,
                start,
                end,
                after,
                limit + 1,
            )
        else:
            rows = await conn.fetch(
                "select id from app.memory_nodes where user_id=$1 and employer_id=$2"
                " and status='active' and kind in ('work_item','commitment')"
                " and ($3::uuid is null or id>$3) order by id limit $4",
                grant.profile_id,
                grant.employer_id,
                after,
                limit + 1,
            )
        items: list[dict[str, Any]] = []
        omitted = 0
        for row in rows[:limit]:
            try:
                value = await source(conn, svc, grant, kind, row["id"], zone)
            except HTTPException as exc:
                if exc.status_code not in {404, 413}:
                    raise
                omitted += 1
                continue
            content = value["content"]
            items.append(
                {
                    "title": content["title"],
                    "day": content.get("day"),
                    "preview": (content.get("text") or content.get("summary") or "")[:450],
                    "truncated": bool(content.get("truncated")),
                    "source": reads.meta(value),
                    "attribution": content["provenance"],
                }
            )
        more = (
            await reads.next_cursor(svc, grant, state, str(rows[limit - 1]["id"]))
            if len(rows) > limit
            else None
        )
        result = reads.envelope(
            grant,
            state["as_of"],
            items,
            [item["source"] for item in items],
            {
                "timezone": zone,
                "omitted": omitted,
                "copy_consent": True,
                "kind": kind,
                "meeting_channel": "me" if kind == "work_meeting" else None,
            },
            more,
        )
    return reads.bounded_response(result)


@router.get("/{kind}/{identifier}")
async def selected(
    request: Request,
    kind: Kind,
    identifier: UUID,
    svc: SvcDep,
    grant: Delegated,
    revision: str = Query(min_length=1, max_length=64),
    expected_hash: str = Query(pattern=r"^[a-f0-9]{64}$"),
) -> JSONResponse:
    reads.query_fields(request, {"revision", "expected_hash"})
    require_personal(grant, kind)
    async with asyncio.timeout(15), read_scope(svc, grant, EVIDENCE_SCOPE) as conn:
        zone = await reads.timezone(conn, grant)
        value = await source(conn, svc, grant, kind, identifier, zone)
        if value["revision"] != revision or value["source_hash"] != expected_hash:
            raise HTTPException(409, "Work evidence changed; select the current source")
        result = reads.envelope(
            grant,
            reads.iso(datetime.now(UTC)),
            [],
            [reads.meta(value)],
            {
                "copy_consent": True,
                "kind": kind,
                "timezone": zone,
            },
        )
        result["source"] = value
    return reads.bounded_response(result)
