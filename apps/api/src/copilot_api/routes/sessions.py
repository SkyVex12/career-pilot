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
from copilot_core import keys
from copilot_core.auth import Principal
from copilot_core.crypto import segment_row_id
from copilot_core.db import Conn
from copilot_core.storage import me_audio_key
from copilot_core.valkey_client import text

router = APIRouter(route_class=DataCacheRoute)

NAME_COLUMNS = (
    "s.title, coalesce(a.role, nullif(e.title, '')) as job_title,"
    " coalesce(a.company, e.name) as company"
)
CONTEXT_JOINS = """
    left join app.interviews i on i.id = s.interview_id and i.user_id = s.user_id
    left join app.applications a on a.id = coalesce(i.job_id, s.job_id) and a.user_id = s.user_id
    left join app.employers e on e.id = s.employer_id and e.user_id = s.user_id
"""
SESSION_FROM = f"from app.sessions s {CONTEXT_JOINS}"
SESSION_COLUMNS = (
    f"{NAME_COLUMNS}, s.id, s.mode, s.platform, s.job_id, s.interview_id, s.store_transcript,"
    " s.started_at, s.ended_at, s.billed_seconds, s.me_audio_status, s.outputs_ready_at,"
    " s.employer_id, s.spoken_language"
)


async def session_header(conn: Conn, sid: UUID) -> asyncpg.Record | None:
    return await conn.fetchrow(
        f"select s.ended_at, {NAME_COLUMNS} {SESSION_FROM} where s.id=$1 for share of s", sid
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
        "job_title": row["job_title"],
        "company": row["company"],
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


@router.get("/sessions")
async def list_sessions(
    svc: SvcDep,
    user: UserDep,
    account: AccountDep,
    limit: int = 20,
    before: datetime | None = None,
    cursor: str | None = None,
    order: Literal["newest", "oldest"] = "newest",
    state: Literal["all", "active", "completed"] = "all",
    kind: Literal["all", "interview", "work"] = "all",
    include_counts: bool = False,
) -> dict[str, Any]:
    limit = max(1, min(limit, 100))
    before_id: UUID | None = None
    selection = [order, state, kind]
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
    conditions = [visible]
    if state != "all":
        conditions.append("s.ended_at is null" if state == "active" else "s.ended_at is not null")
    if kind != "all":
        conditions.append(
            "s.mode='interview'" if kind == "interview" else "s.mode in ('meeting','standup')"
        )
    direction, comparison = ("desc", "<") if order == "newest" else ("asc", ">")
    args: list[Any] = [user.user_id, account.user_id, limit + 1]
    if before is not None:
        args.append(before)
        if before_id is None:
            conditions.append(f"s.started_at {comparison} $4")
        else:
            args.append(before_id)
            conditions.append(f"(s.started_at,s.id) {comparison} ($4,$5)")
    # Parent privacy is committed before private context can be used. Hold one shared
    # lock per returned parent while constructing the response instead of performing
    # an extra transaction and cache request for every row in the page.
    counts = None
    async with svc.tx(user) as conn:
        rows = await conn.fetch(
            f"select {SESSION_COLUMNS} {SESSION_FROM} where {' and '.join(conditions)}"
            f" order by s.started_at {direction},s.id {direction} limit $3 for share of s",
            *args,
        )
        items = [_session(row) for row in rows]
        if include_counts and before is None:
            count_row = await conn.fetchrow(
                "select count(*) as total, count(*) filter (where s.ended_at is null) as active,"
                f" count(s.ended_at) as completed from app.sessions s where {visible}",
                user.user_id,
                account.user_id,
            )
            assert count_row is not None  # Aggregation always returns a row.
            counts = dict(count_row)
    more = len(items) > limit
    items = items[:limit]
    next_cursor = None
    if more:
        value = [
            str(account.user_id),
            str(user.user_id),
            items[-1]["started_at"],
            items[-1]["id"],
            *selection,
        ]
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
        return {"title": title, "job_title": None, "company": None}
    row = await conn.fetchrow(
        f"select {NAME_COLUMNS} from (values ($1::uuid,$2::text,$3::uuid,$4::uuid,$5::uuid))"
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
                if _int(state.get("writer_generation"), 0) > 0:
                    parent = await session_header(conn, UUID(sid))
                    if parent is None:
                        return {"sessions": []}
                    names = {key: parent[key] for key in ("title", "job_title", "company")}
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
            " where session_id = $1 order by kind",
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
                    "This call changed on another device; reload before saving. "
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
