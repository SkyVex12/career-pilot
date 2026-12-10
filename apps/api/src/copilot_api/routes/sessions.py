"""Sessions: list, detail with post-call outputs, transcript, replay, and delete.

The user's own words are transcribed live by the gateway (ARCHITECTURE.md, "Desktop client"),
so there is no audio upload after the call any more.

`GET /sessions/{id}/replay` is what the overlay showed during the call: both sides' lines and
each question with its talking points and detailed answer, timed from the start of the call,
so History can show the same window afterwards.

`GET /sessions/live` is the profile's call still running on the gateway, so the app can open
(resume) or end one it lost track of, after a restart or from another computer. It reports
where the call's audio numbering stands, which a client taking it over continues from.

`GET /sessions/{id}` reports `status`: `live` while the call runs, `processing` after it ends
until the post-call outputs are written, then `ready` with the outputs. The desktop app polls
it after a call. Text is decrypted in memory only for the response.
"""

import base64
import json
from datetime import datetime
from typing import Any, Literal, cast
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.data_cache import DataCacheRoute, resource_revision
from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.routes.practice import read_state as read_mock_state
from copilot_core import keys, practice
from copilot_core.auth import Principal
from copilot_core.crypto import segment_row_id
from copilot_core.db import Conn
from copilot_core.storage import me_audio_key
from copilot_core.valkey_client import text

router = APIRouter(route_class=DataCacheRoute)

LINKED_NAMES = (
    "s.title, coalesce(a.role, nullif(e.title, '')) as job_title,"
    " coalesce(a.company, e.name) as company"
)
NAME_COLUMNS = (
    "s.title, s.history_title, case when s.mode='interview' then s.interview_role"
    " else coalesce(a.role, nullif(e.title, '')) end as job_title,"
    " case when s.mode='interview' then s.interview_company"
    " else coalesce(a.company, e.name) end as company"
)
CONTEXT_JOINS = """
    left join app.interviews i on i.id = s.interview_id and i.user_id = s.user_id
    left join app.applications a on a.id = coalesce(i.job_id, s.job_id) and a.user_id = s.user_id
    left join app.employers e on e.id = s.employer_id and e.user_id = s.user_id
"""
SESSION_FROM = f"""from app.sessions s {CONTEXT_JOINS}
    left join app.resume_revisions r on s.mode = 'interview'
        and r.id = s.resume_revision_id and r.workspace_id = s.user_id
    left join app.resume_versions v on v.id = r.resume_version_id and v.user_id = s.user_id
"""
CAN_EDIT_IDENTITY = (
    "s.mode='interview' and s.ended_at is not null and "
    "(select app.has_workspace_write(nullif(current_setting('app.user_id',true),'')::uuid))"
    " as can_edit_interview_identity"
)
SESSION_COLUMNS = (
    f"{NAME_COLUMNS}, s.id, s.mode, s.platform, s.job_id, s.interview_id, s.store_transcript,"
    " s.started_at, s.ended_at, s.billed_seconds, s.me_audio_status, s.outputs_ready_at,"
    f" s.employer_id, s.spoken_language, v.kind as resume_kind, {CAN_EDIT_IDENTITY}"
)


async def session_header(conn: Conn, sid: UUID) -> asyncpg.Record | None:
    return await conn.fetchrow(
        f"select s.ended_at, {NAME_COLUMNS}, v.kind as resume_kind, {CAN_EDIT_IDENTITY}"
        f" {SESSION_FROM} where s.id=$1 for share of s",
        sid,
    )


def status_of(row: Any) -> str:
    if row["ended_at"] is None:
        return "live"
    return "ready" if row["outputs_ready_at"] is not None else "processing"


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _session(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "mode": row["mode"],
        "title": row["title"],
        "history_title": row["history_title"],
        "job_title": row["job_title"],
        "company": row["company"],
        "resume_kind": row["resume_kind"],
        "can_edit_interview_identity": row["can_edit_interview_identity"],
        "platform": row["platform"],
        "spoken_language": row["spoken_language"],
        "job_id": str(row["job_id"]) if row["job_id"] else None,
        "interview_id": str(row["interview_id"]) if row["interview_id"] else None,
        "employer_id": str(row["employer_id"]) if row["employer_id"] else None,
        "store_transcript": row["store_transcript"],
        "started_at": _iso(row["started_at"]),
        "ended_at": _iso(row["ended_at"]),
        "billed_seconds": row["billed_seconds"],
        "me_audio_status": row["me_audio_status"],
        "status": status_of(row),
    }


async def _mock_summaries(
    conn: Conn, svc: Services, account_id: UUID, profile_id: UUID, selected: list[UUID]
) -> dict[UUID, dict[str, Any]]:
    """Decrypt only mock interviews on the returned page, using their owner's account key."""
    summaries: dict[UUID, dict[str, Any]] = {}
    applications: dict[UUID, list[dict[str, Any]]] = {}
    rows = await conn.fetch(
        "select id, status, state_enc, key_version, created_at, updated_at"
        " from app.practice_sessions where user_id=$1 and profile_id=$2 and id=any($3::uuid[])",
        account_id, profile_id, selected,
    )  # fmt: skip
    for row in rows:
        sid = row["id"]
        state = await read_mock_state(conn, svc, account_id, row)
        finished = row["status"] == "finished"
        job_id = state["setup"].get("application_id")
        item = {
            "id": str(sid),
            "mode": "mock_interview",
            "title": state["setup"]["topic"],
            "status": "ready" if finished else "live",
            "practice_status": row["status"],
            "started_at": _iso(row["created_at"]),
            "ended_at": state.get("ended_at") if finished else None,
            "elapsed_seconds": practice.elapsed(state),
            "billed_seconds": 0,
            "spoken_language": state.get("spoken_language"),
            "platform": None,
            "job_id": job_id,
            "job_title": None,
            "company": None,
            "interview_id": None,
            "employer_id": None,
            "store_transcript": True,
            "me_audio_status": "none",
        }
        summaries[sid] = item
        if job_id:
            applications.setdefault(UUID(job_id), []).append(item)
    if applications:
        roles = await conn.fetch(
            "select id, role, company from app.applications"
            " where user_id=$1 and id=any($2::uuid[])",
            profile_id, list(applications),
        )  # fmt: skip
        for role in roles:
            for item in applications[role["id"]]:
                item.update(job_title=role["role"], company=role["company"])
    return summaries


@router.get("/sessions")
async def list_sessions(
    svc: SvcDep,
    user: UserDep,
    account: AccountDep,
    response: Response,
    limit: int = 20,
    before: datetime | None = None,
    cursor: str | None = None,
    order: Literal["newest", "oldest"] = "newest",
    state: Literal["all", "active", "completed"] = "all",
    kind: Literal["all", "interview", "work", "mock_interview"] = "all",
    include_counts: bool = False,
    include_mock: bool = False,
) -> dict[str, Any]:
    limit = max(1, min(limit, 100))
    include_mock = include_mock or kind == "mock_interview"
    if include_mock:
        # Account-private mock titles and their changes are outside workspace history revisions.
        response.headers["Cache-Control"] = "private, no-store"
    before_id: UUID | None = None
    before_mock = False
    selection = [order, state, kind]
    if include_mock:
        selection.append("with_mock")
    if cursor:
        try:
            if len(cursor) > 1024:
                raise ValueError("oversized cursor")
            decoded = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
            if not isinstance(decoded, list) or not all(
                isinstance(part, str) for part in cast(list[object], decoded)
            ):
                raise ValueError("invalid cursor fields")
            value = cast(list[str], decoded)
            if value[:2] != [str(account.user_id), str(user.user_id)]:
                raise ValueError("foreign cursor")
            # Four-field cursors were issued for unfiltered, newest-first history.
            bound = ["newest", "all", "all"] if len(value) == 4 else value[4:]
            if include_mock and bound and bound[-1] in ("session", "mock"):
                before_mock = bound[-1] == "mock"
                bound = bound[:-1]
            elif include_mock:
                raise ValueError("missing history source")
            if bound != selection:
                raise ValueError("different history selection")
            before, before_id = datetime.fromisoformat(value[2]), UUID(value[3])
            if before.tzinfo is None:
                raise ValueError("cursor timestamp needs a time zone")
        except (ValueError, TypeError, IndexError, UnicodeError) as error:
            raise HTTPException(422, "invalid history cursor") from error
    elif before is not None and before.tzinfo is None:
        raise HTTPException(422, "before needs a time zone")
    visible = (
        "s.user_id=$1 and (s.private_context_account_id is null or s.private_context_account_id=$2)"
    )
    mock_visible = "s.profile_id=$1 and s.user_id=$2"
    direction, comparison = ("desc", "<") if order == "newest" else ("asc", ">")
    args: list[Any] = [user.user_id, account.user_id, limit + 1]
    boundary = ""
    if before is not None:
        args.append(before)
        if before_id is None:
            boundary = f" and {{started}} {comparison} $4"
        else:
            args.extend((before_id, before_mock))
            # The two tables have independent primary keys. Source breaks a timestamp/id tie.
            boundary = f" and ({{started}},s.id,{{mock}}) {comparison} ($4,$5,$6::bool)"
    # Parent privacy is committed before private context can be used. Hold one shared
    # lock per returned parent while constructing the response instead of performing
    # an extra transaction and cache request for every row in the page.
    counts = None
    async with svc.tx(user, isolation="repeatable_read") as conn:
        rows: list[asyncpg.Record] = []
        if kind != "mock_interview":
            conditions = [visible + boundary.format(started="s.started_at", mock="false")]
            if state != "all":
                conditions.append(
                    "s.ended_at is null" if state == "active" else "s.ended_at is not null"
                )
            if kind != "all":
                conditions.append(
                    "s.mode='interview'"
                    if kind == "interview"
                    else "s.mode in ('meeting','standup')"
                )
            rows = await conn.fetch(
                f"select {SESSION_COLUMNS} {SESSION_FROM} where {' and '.join(conditions)}"
                f" order by s.started_at {direction},s.id {direction} limit $3 for share of s",
                *args,
            )
        if include_mock and kind in ("all", "mock_interview"):
            conditions = [mock_visible + boundary.format(started="s.created_at", mock="true")]
            if state != "all":
                conditions.append(
                    "s.status<>'finished'" if state == "active" else "s.status='finished'"
                )
            mocks = await conn.fetch(
                "select s.id, s.created_at as started_at, 'mock_interview'::text as mode"
                f" from app.practice_sessions s where {' and '.join(conditions)}"
                f" order by s.created_at {direction},s.id {direction} limit $3",
                *args,
            )
            rows.extend(mocks)
            rows.sort(
                key=lambda r: (r["started_at"], r["id"], r["mode"] == "mock_interview"),
                reverse=order == "newest",
            )
        more = len(rows) > limit
        page = rows[:limit]
        mock_ids = [row["id"] for row in page if row["mode"] == "mock_interview"]
        mocks_by_id = (
            await _mock_summaries(conn, svc, account.user_id, user.user_id, mock_ids)
            if mock_ids
            else {}
        )
        items = [
            mocks_by_id[row["id"]] if row["mode"] == "mock_interview" else _session(row)
            for row in page
        ]
        if include_counts and before is None:
            count_row = await conn.fetchrow(
                "select count(*) as total, count(*) filter (where s.ended_at is null) as active,"
                f" count(s.ended_at) as completed from app.sessions s where {visible}",
                user.user_id,
                account.user_id,
            )
            assert count_row is not None  # Aggregation always returns a row.
            counts = dict(count_row)
            if include_mock:
                mock_counts = await conn.fetchrow(
                    "select count(*) as total,"
                    " count(*) filter (where s.status<>'finished') as active,"
                    " count(*) filter (where s.status='finished') as completed"
                    f" from app.practice_sessions s where {mock_visible}",
                    user.user_id, account.user_id,
                )  # fmt: skip
                assert mock_counts is not None
                counts = {key: count + mock_counts[key] for key, count in counts.items()}
    next_cursor = None
    if more:
        value = [
            str(account.user_id),
            str(user.user_id),
            items[-1]["started_at"],
            items[-1]["id"],
            *selection,
        ]
        if include_mock:
            value.append("mock" if items[-1]["mode"] == "mock_interview" else "session")
        next_cursor = base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")
    return {
        "sessions": items,
        "next_before": items[-1]["started_at"] if more else None,
        "next_cursor": next_cursor,
        **({"counts": counts} if counts is not None else {}),
    }


def _int(value: str | None, default: int = -1) -> int:
    try:
        return int(value) if value not in (None, "") else default
    except ValueError:
        return default


async def _legacy_live_names(conn: Conn, uid: UUID, state: dict[str, str]) -> dict[str, Any]:
    # Calls from before durable admission can exist only in the gateway's live state.
    title = state.get("title") or None
    links = [state.get(key) or None for key in ("interview_id", "job_id", "employer_id")]
    if not any(links):
        interview = state.get("mode") == "interview"
        return {
            "title": title,
            "job_title": (state.get("interview_role") or None) if interview else None,
            "company": (state.get("interview_company") or None) if interview else None,
        }
    row = await conn.fetchrow(
        f"select {LINKED_NAMES} from (values ($1::uuid,$2::text,$3::uuid,$4::uuid,$5::uuid))"
        f" as s(user_id,title,interview_id,job_id,employer_id) {CONTEXT_JOINS}",
        uid,
        title,
        *links,
    )
    assert row is not None  # The VALUES row survives every left join.
    return dict(row)


@router.get("/sessions/live")
async def live_sessions(svc: SvcDep, user: UserDep, account: AccountDep) -> dict[str, Any]:
    """The running call of the profile asked for ("Me" or one profile), if any. `connected` is
    false while the gateway waits for a client to come back (it ends the call after the
    resume window)."""
    items: list[dict[str, Any]] = []
    sid = await svc.valkey.get(keys.user_active_session(user.user_id))
    if sid:
        sid = text(sid)
        raw = await svc.valkey.hgetall(keys.sess_state(sid))
        state = {text(k): text(v) for k, v in raw.items()}
        if (
            state.get("private_context_account_id") in (None, "", str(account.user_id))
            and state.get("user_id") == str(user.user_id)
        ) and state.get("status") not in (
            None,
            "ended",
        ):
            async with svc.tx(user) as conn:
                parent = await session_header(conn, UUID(sid))
                if parent is not None:
                    names = {
                        key: parent[key] for key in ("title", "job_title", "company", "resume_kind")
                    }
                elif _int(state.get("writer_generation"), 0) > 0:
                    return {"sessions": []}
                else:
                    names = await _legacy_live_names(conn, user.user_id, state)
            items.append({
                "id": sid,
                "mode": state.get("mode"),
                "spoken_language": state.get("spoken_language"),
                **names,
                "platform": state.get("platform") or None,
                "started_at": state.get("started_at"),
                "connected": state.get("status") == "active",
                # The next frame numbers the gateway accepts (its high water + 1).
                "next_frame": {ch: _int(state.get(f"hw_{ch}")) + 1 for ch in ("them", "me")},
                # Calls from before the gateway saved it: the stage transcribes the mic live.
                "me_audio": state.get("me_audio", "1") == "1",
                # An online test (coding mode): the app taking it over opens no audio.
                "no_call": state.get("no_call") == "1",
            })  # fmt: skip
    return {"sessions": items}


async def _live_owner(svc: Services, user: Principal, sid: UUID) -> dict[str, str] | None:
    """Transient coordination never overrides an admitted parent's visibility."""
    raw = await svc.valkey.hgetall(keys.sess_state(sid))
    state = {text(k): text(v) for k, v in raw.items()}
    if _int(state.get("writer_generation"), 0) > 0:
        async with svc.tx(user) as conn:
            parent = await conn.fetchrow("select id from app.sessions where id=$1", sid)
        if parent is None:
            return None
    return state if state.get("user_id") == str(user.user_id) else None


async def _lock_private(conn: Conn, account: Principal, sid: UUID, *, write: bool = False) -> None:
    # Hold the row until response data is collected; a first private generation cannot race
    # a previously authorized reader between its permission check and decrypt queries.
    owner = await conn.fetchval(
        "select private_context_account_id from app.sessions where id=$1"
        + (" for update" if write else " for share"),
        sid,
    )
    if owner is not None and owner != account.user_id:
        raise HTTPException(404, "no such session")


async def _privacy(svc: Services, user: Principal, account: Principal, sid: UUID) -> None:
    """Check both durable history and not-yet-flushed live privacy markers before decryption."""
    async with svc.tx(user) as conn:
        owner = await conn.fetchval(
            "select private_context_account_id from app.sessions where id=$1", sid
        )
    if owner is not None and owner != account.user_id:
        raise HTTPException(404, "no such session")
    state = await _live_owner(svc, user, sid)
    if state and state.get("private_context_account_id") not in (None, "", str(account.user_id)):
        raise HTTPException(404, "no such session")


session_privacy = _privacy
live_session_owner = _live_owner


@router.get("/sessions/{session_id}")
async def get_session(
    session_id: UUID, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, Any]:
    await _privacy(svc, user, account, session_id)
    async with svc.tx(user) as conn:
        await _lock_private(conn, account, session_id)
        row = await conn.fetchrow(
            f"select {SESSION_COLUMNS}, s.notes_enc, s.notes_key_version {SESSION_FROM}"
            " where s.id = $1",
            session_id,
        )
        if row is None:
            state = await _live_owner(svc, user, session_id)
            if state is None:
                raise HTTPException(404, "no such session")
            return {
                "id": str(session_id),
                "mode": state.get("mode"),
                "spoken_language": state.get("spoken_language"),
                **await _legacy_live_names(conn, user.user_id, state),
                "status": "live",
                "started_at": state.get("started_at"),
                "outputs": {},
                "questions": 0,
            }
        outputs: dict[str, str] = {}
        for o in await conn.fetch(
            "select id, kind, content_enc, key_version from app.session_outputs"
            " where session_id = $1"
            " and kind in ('summary','feedback','standup_report') order by kind",
            session_id,
        ):
            outputs[o["kind"]] = await svc.crypto.decrypt(
                conn, user.user_id, "session_outputs", str(o["id"]), o["content_enc"],
                o["key_version"],
            )  # fmt: skip
        questions = await conn.fetchval(
            "select count(*) from app.questions where session_id = $1 and speculative_kept",
            session_id,
        )
        notes = ""
        if row["notes_enc"] is not None:
            notes = await svc.crypto.decrypt(
                conn,
                user.user_id,
                "sessions",
                str(session_id),
                row["notes_enc"],
                row["notes_key_version"],
            )
        rev = await resource_revision(conn, user.user_id, "history", "sessions", str(session_id))
    return {
        **_session(row),
        "outputs": outputs,
        "questions": questions,
        "notes": notes,
        "revision": rev,
    }


@router.get("/sessions/{session_id}/status")
async def get_session_status(
    session_id: UUID,
    svc: SvcDep,
    user: UserDep,
    account: AccountDep,
    response: Response,
) -> dict[str, Any]:
    await _privacy(svc, user, account, session_id)
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(user) as conn:
        row = await conn.fetchrow(
            "select ended_at,outputs_ready_at from app.sessions where id=$1", session_id
        )
        rev = await resource_revision(conn, user.user_id, "history", "sessions", str(session_id))
    if row is None:
        state = await _live_owner(svc, user, session_id)
        if state is None:
            raise HTTPException(404, "no such session")
        status = "live"
    else:
        status = status_of(row)
    return {"id": str(session_id), "status": status, "revision": rev}


class SessionNotesIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(max_length=20_000)
    expected_revision: int | None = Field(default=None, ge=0)


class InterviewIdentityIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    role: str | None = Field(default=None, max_length=200)
    company: str | None = Field(default=None, max_length=200)


class HistoryTitleIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str | None = Field(max_length=200)


async def _lock_editable_interview(conn: Conn, account: Principal, session_id: UUID) -> None:
    await _lock_private(conn, account, session_id, write=True)
    session = await conn.fetchrow(
        "select mode,ended_at,app.has_workspace_write(user_id) as writable"
        " from app.sessions where id=$1 for update",
        session_id,
    )
    if session is None:
        raise HTTPException(404, "no such session")
    if not session["writable"]:
        raise HTTPException(403, "Workspace edit access is required.")
    if session["mode"] != "interview" or session["ended_at"] is None:
        raise HTTPException(409, "Only a finished job interview can be edited.")


@router.patch("/sessions/{session_id}/title")
async def patch_history_title(
    session_id: UUID, body: HistoryTitleIn, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, str | None]:
    await _privacy(svc, user, account, session_id)
    title = body.title or None
    async with svc.tx(user) as conn:
        await _lock_editable_interview(conn, account, session_id)
        await conn.execute(
            "update app.sessions set history_title=$2 where id=$1"
            " and history_title is distinct from $2", session_id, title,
        )  # fmt: skip
    return {"history_title": title}


@router.patch("/sessions/{session_id}/interview-identity")
async def patch_interview_identity(
    session_id: UUID, body: InterviewIdentityIn, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, str | None]:
    """Correct the saved interview label independently of its original application and resume."""
    if not body.model_fields_set:
        raise HTTPException(422, "Provide an interview role or company.")
    await _privacy(svc, user, account, session_id)
    async with svc.tx(user) as conn:
        await _lock_editable_interview(conn, account, session_id)
        row = await conn.fetchrow(
            "update app.sessions set"
            " interview_role=case when $2 then $3 else interview_role end,"
            " interview_company=case when $4 then $5 else interview_company end"
            " where id=$1 returning interview_role as job_title,interview_company as company",
            session_id, "role" in body.model_fields_set, body.role or None,
            "company" in body.model_fields_set, body.company or None,
        )  # fmt: skip
        assert row is not None
        return {"job_title": row["job_title"], "company": row["company"]}


@router.put("/sessions/{session_id}/notes")
async def put_session_notes(
    session_id: UUID, body: SessionNotesIn, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, Any]:
    """Explicitly saved personal notes, encrypted under the active profile's data key."""
    await _privacy(svc, user, account, session_id)
    async with svc.tx(user) as conn:
        await _lock_private(conn, account, session_id, write=True)
        row = await conn.fetchrow(
            "select ended_at from app.sessions where id = $1 for update", session_id
        )
        if row is None:
            raise HTTPException(404, "no such session")
        if row["ended_at"] is None:
            raise HTTPException(409, "the session is still live; end it first")
        if body.expected_revision is not None:
            rev = await resource_revision(
                conn, user.user_id, "history", "sessions", str(session_id)
            )
            if rev != body.expected_revision:
                raise HTTPException(
                    409,
                    "This session changed on another device. Reload before saving. "
                    "Your draft was not saved.",
                )
        sealed, version = None, None
        if body.text:
            sealed, version = await svc.crypto.encrypt(
                conn, user.user_id, "sessions", str(session_id), body.text
            )
        await conn.execute(
            "update app.sessions set notes_enc = $2, notes_key_version = $3 where id = $1",
            session_id,
            sealed,
            version,
        )
        result: dict[str, Any] = {"notes": body.text}
        if body.expected_revision is not None:
            result["revision"] = await resource_revision(
                conn, user.user_id, "history", "sessions", str(session_id)
            )
    return result


@router.get("/sessions/{session_id}/transcript")
async def get_transcript(
    session_id: UUID, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, Any]:
    await _privacy(svc, user, account, session_id)
    async with svc.tx(user) as conn:
        await _lock_private(conn, account, session_id)
        row = await conn.fetchrow(
            "select store_transcript from app.sessions where id = $1", session_id
        )
        if row is None:
            raise HTTPException(404, "no such session")
        segments: list[dict[str, Any]] = []
        for s in await conn.fetch(
            "select channel, speaker_id, seg_id, start_ms, end_ms, text_enc, key_version"
            " from app.transcript_segments where session_id = $1"
            " order by start_ms, channel, seg_id",
            session_id,
        ):
            row_id = segment_row_id(session_id, s["channel"], s["seg_id"])
            segment_text = await svc.crypto.decrypt(
                conn, user.user_id, "transcript_segments", row_id, s["text_enc"], s["key_version"]
            )
            segment = {
                "channel": s["channel"],
                "seg_id": s["seg_id"],
                "start_ms": s["start_ms"],
                "end_ms": s["end_ms"],
                "text": segment_text,
            }
            if s["speaker_id"] is not None:
                segment["speaker_id"] = s["speaker_id"]
            segments.append(segment)
    return {"session_id": str(session_id), "stored": row["store_transcript"], "segments": segments}


def _offset_ms(at: datetime | None, started_at: datetime | None) -> int:
    if at is None or started_at is None:
        return 0
    return max(0, int((at - started_at).total_seconds() * 1000))


@router.get("/sessions/{session_id}/replay")
async def get_replay(
    session_id: UUID, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, Any]:
    """The call as the overlay showed it. Questions the gateway dropped (a speculative one it
    did not keep) are left out, as the overlay left them out. Without transcript consent no
    text was stored, so there is nothing but the questions' types."""
    transcript = await get_transcript(session_id, svc, user, account)
    async with svc.tx(user) as conn:
        await _lock_private(conn, account, session_id)
        started_at = await conn.fetchval(
            "select started_at from app.sessions where id = $1", session_id
        )
        questions: list[dict[str, Any]] = []
        by_id: dict[UUID, dict[str, Any]] = {}
        for q in await conn.fetch(
            "select id, text_enc, key_version, type, forced_by_hotkey, detected_at"
            " from app.questions where session_id = $1 and speculative_kept"
            " order by detected_at, id",
            session_id,
        ):
            q_text = ""
            if q["text_enc"] is not None:
                q_text = await svc.crypto.decrypt(
                    conn, user.user_id, "questions", str(q["id"]), q["text_enc"], q["key_version"]
                )
            item: dict[str, Any] = {
                "id": str(q["id"]),
                "text": q_text,
                "type": q["type"],
                "forced": q["forced_by_hotkey"],
                "offset_ms": _offset_ms(q["detected_at"], started_at),
                "feedback": None,
                "fast": None,
                "deep": None,
            }
            questions.append(item)
            by_id[q["id"]] = item
        answers = await conn.fetch(
            "select a.id, a.question_id, a.pass, a.model, a.text_enc, a.key_version,"
            " a.memory_node_ids, a.expanded, a.feedback, a.latency_ms from app.answers a"
            " where a.session_id = $1",
            session_id,
        )
        node_ids = {n for a in answers for n in a["memory_node_ids"]}
        labels: dict[UUID, str] = {}
        if node_ids:
            labels = {
                r["id"]: r["title"]
                for r in await conn.fetch(
                    "select id, title from app.memory_nodes where id = any($1::uuid[])",
                    list(node_ids),
                )
            }
        for a in answers:
            found = by_id.get(a["question_id"])
            if found is None:
                continue
            a_text = ""
            if a["text_enc"] is not None:
                a_text = await svc.crypto.decrypt(
                    conn, user.user_id, "answers", str(a["id"]), a["text_enc"], a["key_version"]
                )
            # Strategy lives in existing answer metadata; old sessions keep the legacy UI.
            metadata = a["latency_ms"]
            if isinstance(metadata, str):
                metadata = json.loads(metadata)
            strategy = (
                cast(dict[str, Any], metadata).get("answer_strategy")
                if isinstance(metadata, dict)
                else None
            )
            if (
                a["pass"] == "fast"
                and isinstance(strategy, str)
                and strategy
                in {
                    "legacy_dual",
                    "adaptive",
                    "adaptive_hybrid",
                    "adaptive_on_demand",
                }
            ):
                found["answer_strategy"] = strategy
            found[a["pass"]] = {
                "text": a_text,
                "source": "prepared" if a["model"] == "prepared" else "model",
                "refs": [
                    {"node_id": str(n), "label": labels[n]}
                    for n in a["memory_node_ids"]
                    if n in labels
                ],
                "expanded": a["expanded"],
            }
            found["feedback"] = found["feedback"] or a["feedback"]
    return {
        "session_id": str(session_id),
        "stored": transcript["stored"],
        "started_at": _iso(started_at),
        "segments": transcript["segments"],
        "questions": questions,
    }


@router.delete("/sessions/{session_id}", status_code=204)
async def delete_session(
    session_id: UUID, svc: SvcDep, user: UserDep, account: AccountDep
) -> Response:
    """The session and its whole log; facts already approved into memory stay."""
    await _privacy(svc, user, account, session_id)
    state = await _live_owner(svc, user, session_id)
    if state is not None and state.get("status") != "ended":
        raise HTTPException(409, "the session is still live; end it first")
    async with svc.tx(user) as conn:
        await _lock_private(conn, account, session_id, write=True)
        row = await conn.fetchrow(
            "select ended_at, metering_version from app.sessions where id = $1", session_id
        )
        if row is None and state is None:
            raise HTTPException(404, "no such session")
        connected_metering = (row is not None and row["metering_version"] == "connected-v1") or (
            state is not None and state.get("metering_version") == "connected-v1"
        )
        # An ended gateway state can precede the worker's final ledger commit.
        # The worker trims retained logs only after commit; a held lease may
        # still append the final checkpoint. Keep both history and log intact.
        if connected_metering and (
            row is None
            or row["ended_at"] is None
            or await svc.valkey.exists(keys.sess_lease(session_id))
            or await svc.valkey.xlen(keys.sess_log(session_id))
        ):
            raise HTTPException(409, "session usage is still saving; retry shortly")
        deleted = await conn.fetchval(
            "delete from app.sessions where id = $1 returning id", session_id
        )
    if deleted is None and state is None:
        raise HTTPException(404, "no such session")
    # A recording an older client uploaded before live transcription, if one is left.
    await svc.store.delete(me_audio_key(user.user_id, session_id))
    await svc.valkey.delete(
        keys.sess_state(session_id), keys.sess_events(session_id), keys.sess_log(session_id)
    )
    return Response(status_code=204)
