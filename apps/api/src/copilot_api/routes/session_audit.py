"""Global staff quality review of the product's retained, non-private call history."""

import asyncio
import base64
import hashlib
import json
from datetime import UTC, datetime
from hmac import compare_digest
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response

from copilot_api import session_audit_oidc
from copilot_api.deps import SvcDep
from copilot_api.routes.support_reports import EVENT_CODES
from copilot_core import keys
from copilot_core.auth import bearer_token
from copilot_core.crypto import DecryptError, open_sealed
from copilot_core.db import NO_USER, Conn


async def require_audit(
    svc: SvcDep, response: Response, authorization: Annotated[str | None, Header()] = None
) -> None:
    secret = svc.settings.session_audit_token
    expected = secret.get_secret_value() if secret else ""
    if len(expected) < 32 or any(c.isspace() for c in expected):
        raise HTTPException(503, "session audit is not configured")
    provided = bearer_token(authorization)
    authorized = bool(provided) and compare_digest((provided or "").encode(), expected.encode())
    if not authorized and provided and svc.settings.session_audit_vercel_oidc_enabled:
        try:
            authorized = await session_audit_oidc.is_admin_workload(provided)
        except session_audit_oidc.SigningKeysUnavailable as exc:
            raise HTTPException(503, "audit identity provider is unavailable") from exc
    if not authorized:
        raise HTTPException(401, "invalid audit credential", headers={"WWW-Authenticate": "Bearer"})
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Authorization"


router = APIRouter(dependencies=[Depends(require_audit)])
Cursor = Annotated[str | None, Query(max_length=1024)]
Account = Annotated[UUID | None, Query(alias="accountId")]
LIST_LIMIT = 40
EVENT_LIMIT = 32
# Leave space for the session header, cursor and JSON envelope.
PAGE_BYTES = 3_500_000


def _scope(*parts: object) -> str:
    raw = json.dumps(parts, default=str, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()[:32]


def _cursor(scope: str, at: datetime, row_id: str) -> str:
    raw = json.dumps([scope, at.isoformat(), row_id]).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _position(token: str | None, scope: str, *, uuid_key: bool) -> tuple[datetime | None, Any]:
    if token is None:
        return None, None
    try:
        raw = base64.b64decode(token + "=" * (-len(token) % 4), altchars=b"-_", validate=True)
        marker, stamp, value = json.loads(raw)
        when = datetime.fromisoformat(stamp)
        if marker != scope or when.tzinfo is None or not isinstance(value, str) or len(value) > 120:
            raise ValueError
        return when, UUID(value) if uuid_key else value
    except (ValueError, TypeError, UnicodeError) as exc:
        raise HTTPException(400, "invalid session audit cursor") from exc


async def _enable(conn: Conn) -> None:
    # Source RLS requires initialized settings. No customer's identity is assumed.
    await conn.execute(
        "select set_config('app.user_id',$1,true),set_config('app.account_id',$1,true),"
        "set_config('app.staff_session_audit','on',true)",
        str(NO_USER),
    )


def _summary(row: Any) -> dict[str, Any]:
    return {
        "sessionId": str(row["session_id"]),
        "accountId": str(row["account_id"]) if row["account_id"] else None,
        "accountName": row["account_name"],
        "accountEmail": row["account_email"],
        "startedAt": row["started_at"].isoformat(),
        "endedAt": row["ended_at"].isoformat() if row["ended_at"] else None,
        "status": row["status"],
        "hasErrors": row["has_errors"],
        "historyAvailability": "available" if row["store_transcript"] else "disabled",
    }


@router.get("/admin/session-audit/support-reports")
async def list_desktop_support_reports(
    svc: SvcDep,
    account_id: Account = None,
    q: Annotated[str, Query(max_length=120)] = "",
    platform: Literal["windows", "macos", "linux"] | None = None,
    component: Annotated[str | None, Query(max_length=20)] = None,
    cursor: Cursor = None,
) -> dict[str, Any]:
    """Browse only explicit, unexpired submissions using the staff audit reader."""
    if component is not None and component not in EVENT_CODES:
        raise HTTPException(400, "Unknown diagnostic component.")
    term = " ".join(q.lower().replace("_", " ").split())
    scope = _scope("support-reports", account_id, term, platform, component)
    stamp, key = _position(cursor, scope, uuid_key=True)
    async with svc.pool.acquire() as conn, conn.transaction(readonly=True):
        await _enable(conn)
        rows = await conn.fetch(
            "select report_id, account_id, received_at, platform, app_version, event_count, "
            "component, code from app.staff_desktop_support_reports($1,$2,$3,$4,$5,$6,$7)",
            account_id,
            platform,
            component,
            term,
            stamp,
            key,
            LIST_LIMIT + 1,
        )
    next_cursor = None
    if len(rows) > LIST_LIMIT:
        last = rows[LIST_LIMIT - 1]
        next_cursor = _cursor(scope, last["received_at"], str(last["report_id"]))
    return {"items": [dict(row) for row in rows[:LIST_LIMIT]], "nextCursor": next_cursor}


@router.get("/admin/session-audit/support-reports/{report_id}")
async def desktop_support_report(report_id: UUID, svc: SvcDep) -> dict[str, Any]:
    async with svc.pool.acquire() as conn, conn.transaction(readonly=True):
        await _enable(conn)
        report = await conn.fetchval("select app.staff_desktop_support_report($1)", report_id)
    if report is None:
        raise HTTPException(404, "No retained diagnostic report with that ID.")
    return report


@router.get("/admin/session-audit")
async def list_sessions(
    svc: SvcDep,
    account_id: Account = None,
    q: Annotated[str, Query(max_length=200)] = "",
    errors_only: Annotated[bool, Query(alias="errorsOnly")] = False,
    cursor: Cursor = None,
) -> dict[str, Any]:
    q = q.strip()
    scope = _scope("sessions", account_id, q, errors_only)
    stamp, key = _position(cursor, scope, uuid_key=True)
    async with svc.pool.acquire() as conn, conn.transaction(readonly=True):
        await _enable(conn)
        items: list[Any] = []
        next_cursor = None
        while True:
            rows = await conn.fetch(
                "select session_id,account_id,account_name,"
                "account_email,started_at,ended_at,status,"
                "has_errors,store_transcript from app.staff_audit_session_rows "
                "where ($1::uuid is null or account_id=$1) and (not $2 or has_errors) "
                "and ($3::text='' or strpos(lower(concat_ws(' ',session_id,account_id,account_name,"
                "account_email)),lower($3))>0) and ($4::timestamptz is null "
                "or (started_at,session_id)<($4,$5::uuid)) order by started_at desc,"
                "session_id desc "
                "limit $6",
                account_id,
                errors_only,
                q,
                stamp,
                key,
                LIST_LIMIT + 1,
            )
            if not rows:
                next_cursor = None
                break
            # Legacy clients may mark a call private in live state before the DB flush.
            markers = await asyncio.gather(
                *[
                    svc.valkey.hget(
                        keys.sess_state(row["session_id"]), "private_context_account_id"
                    )
                    for row in rows
                ]
            )
            for row, marker in zip(rows, markers, strict=True):
                if not marker:
                    if len(items) == LIST_LIMIT:
                        return {"sessions": items, "nextCursor": next_cursor}
                    items.append(_summary(row))
                    next_cursor = _cursor(scope, row["started_at"], str(row["session_id"]))
                stamp, key = row["started_at"], row["session_id"]
            if len(rows) <= LIST_LIMIT:
                next_cursor = None
                break
        return {"sessions": items, "nextCursor": next_cursor}


async def _event(
    svc: SvcDep, row: Any, workspace: UUID, retained: bool, data_keys: dict[bytes, bytes]
) -> dict[str, Any]:
    label, kind, text = row["label"], row["kind"], row["metadata"]
    if row["ciphertext"] is not None and retained:
        try:
            wrapped = row["wrapped_key"]
            if wrapped is None:
                raise DecryptError("expired data key")
            if wrapped not in data_keys:
                data_keys[wrapped] = await svc.crypto.provider.decrypt_data_key(wrapped, workspace)
            text = open_sealed(
                data_keys[wrapped], row["source_table"], row["row_id"], row["ciphertext"]
            )
        except (DecryptError, UnicodeError):
            kind, text = "error", "CoRuby could not open this saved text."
    elif row["source_table"]:
        reason = "No text was saved for this event." if retained else "Transcript storage was off."
        text = f"{text}. {reason}" if text else reason
    return {
        "id": row["event_id"],
        "at": row["event_time"].isoformat(),
        "kind": kind,
        "label": label,
        "text": text,
    }


@router.get("/admin/session-audit/{session_id}")
async def session_history(
    session_id: UUID, svc: SvcDep, account_id: Account = None, cursor: Cursor = None
) -> dict[str, Any]:
    scope = _scope("history", session_id, account_id)
    stamp, key = _position(cursor, scope, uuid_key=False)
    async with svc.pool.acquire() as conn, conn.transaction():
        await _enable(conn)
        session = await conn.fetchrow(
            "select * from app.staff_audit_session($1,$2)", session_id, account_id
        )

        if session is None:
            raise HTTPException(404, "no such session")
        expires_at = session["expires_at"]

        # Pre-admission clients can have a live privacy marker ahead of their next flush.
        async def unavailable() -> bool:
            return (expires_at is not None and expires_at <= datetime.now(UTC)) or bool(
                await svc.valkey.hget(keys.sess_state(session_id), "private_context_account_id")
            )

        if await unavailable():
            raise HTTPException(404, "no such session")
        rows = await conn.fetch(
            "select * from app.staff_audit_events($1,$2,$3,$4)",
            session_id,
            account_id,
            stamp,
            key,
        )
        events: list[dict[str, Any]] = []
        data_keys: dict[bytes, bytes] = {}
        page_bytes = 0
        for row in rows[:EVENT_LIMIT]:
            event = await _event(
                svc, row, session["workspace_id"], session["store_transcript"], data_keys
            )
            size = len(json.dumps(event, ensure_ascii=True).encode())
            if page_bytes + size > PAGE_BYTES:
                if events:
                    break
                raise HTTPException(502, "this saved event exceeds the audit response limit")
            events.append(event)
            page_bytes += size
        if await unavailable():
            raise HTTPException(404, "no such session")
    last = rows[len(events) - 1] if events else None
    return {
        "session": _summary(session),
        "events": events,
        "nextCursor": _cursor(scope, last["event_time"], last["event_id"])
        if last is not None and len(rows) > len(events)
        else None,
    }
