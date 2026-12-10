"""Applications (what Career Pilot called jobs), interviews, and the old `/jobs` endpoints.

An application is shaped like Career-OS's (company, role, URL, source site, stage, note) with
its JD text, and is paired with one resume version (ARCHITECTURE.md, "Resume versions"):
the user's choice, else its newest tailored version, else the base. Saving an application,
changing its JD or its pairing, or scheduling an interview enqueues `pack.build` for the
current pairing, so the session pack is ready by the time the user starts the call.

`GET /jobs` and `POST /jobs` keep their shape for desktop builds from before applications,
until migration 0009.
"""

import asyncio
import logging
from itertools import batched
from typing import Any, Literal
from uuid import UUID
from weakref import WeakValueDictionary

import asyncpg
from fastapi import APIRouter, HTTPException, Response
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from copilot_api.application_setup import recover_calendar_selections, select_for_real_setup
from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.tracker_board import Stage, TrackerPlacement, stored_placement
from copilot_core import jobs, keys, pack_operations, resumes
from copilot_core.auth import Principal
from copilot_core.db import Conn
from copilot_core.ids import uuid7
from copilot_core.packs import SessionPack
from copilot_core.valkey_client import text

router = APIRouter()

MAX_JD = 50_000
MAX_RESUME_TEXT = 100_000


class ApplicationIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prepare_for_session: bool = False
    company: str = Field(min_length=1, max_length=200)
    role: str = Field(min_length=1, max_length=200)
    url: str | None = Field(default=None, max_length=2000)
    source_site: str | None = Field(default=None, max_length=200)
    stage: Stage = "applied"
    tracker_placement: TrackerPlacement | None = None
    note: str | None = Field(default=None, max_length=10_000)
    jd_text: str = Field(min_length=1, max_length=MAX_JD)
    # A tailored resume pasted with the application (an upload goes through POST /documents
    # with this application's id instead).
    resume_text: str | None = Field(default=None, min_length=1, max_length=MAX_RESUME_TEXT)
    resume_label: str | None = Field(default=None, min_length=1, max_length=200)


class ApplicationPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prepare_for_session: Literal[True] | None = None
    preparation_context: Literal["real", "mock"] | None = None
    company: str | None = Field(default=None, min_length=1, max_length=200)
    role: str | None = Field(default=None, min_length=1, max_length=200)
    url: str | None = Field(default=None, max_length=2000)
    source_site: str | None = Field(default=None, max_length=200)
    stage: Stage | None = None
    tracker_placement: TrackerPlacement | None = None
    note: str | None = Field(default=None, max_length=10_000)
    jd_text: str | None = Field(default=None, min_length=1, max_length=MAX_JD)
    # A version id (the base or one of this application's), or "auto".
    resume_version_id: UUID | Literal["auto"] | None = None


class JobIn(BaseModel):
    """`POST /jobs` from desktop builds before applications."""

    model_config = ConfigDict(extra="forbid")
    company: str = Field(min_length=1, max_length=200)
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=MAX_JD)
    url: str | None = Field(default=None, max_length=2000)


class InterviewIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    job_id: UUID  # the application's id
    round: Literal["phone_screen", "technical", "system_design", "final"]
    starts_at: AwareDatetime


async def pack_info(
    svc: Services,
    uid: UUID,
    pack_id: str | None,
    context: str | None = None,
    *,
    summary: bool = True,
    operation_state: str | None = None,
) -> dict[str, Any] | None:
    if operation_state is None:
        operation_state = (
            await pack_operations.state(svc.valkey, uid, context) if context else "idle"
        )
    base = {"pack_id": pack_id, "operation_state": operation_state}
    if not pack_id:
        if context is None:
            return None  # preserve the legacy /jobs absent-pack representation
        return {**base, "available": False, "availability": "missing"}
    if not summary:
        available = bool(await svc.valkey.exists(keys.pack(uid, pack_id)))
        return {
            **base,
            "available": available,
            "availability": "current" if available else "expired",
        }
    raw = await svc.valkey.get(keys.pack(uid, pack_id))
    return {**base, **_pack_content_summary(raw)}


def _pack_content_summary(raw: bytes | str | None) -> dict[str, Any]:
    if raw is None:
        return {"available": False, "availability": "expired"}
    pack = SessionPack.model_validate_json(raw)
    return {
        "available": True,
        "availability": "current",
        "built_at": pack.built_at,
        "round": pack.context.round,
        "prepared_answers": len(pack.prepared_answers),
        "ranked_stories": len(pack.ranked_stories),
        "resume_version_id": str(pack.resume_version_id) if pack.resume_version_id else None,
    }


async def list_pack_summaries(
    svc: Services, uid: UUID, contexts: dict[str, str | None], durable: dict[str, str]
) -> dict[str, dict[str, Any]]:
    operations = await pack_operations.states(
        svc.valkey, uid, [c for c in contexts if c not in durable]
    )
    operations.update(durable)
    contents: dict[str, dict[str, Any]] = {}
    # A pack can contain a full set of prepared answers. Keep at most one small batch of
    # those documents per read and retain only the shared projection for duplicate pack IDs.
    pack_ids = dict.fromkeys(pack_id for pack_id in contexts.values() if pack_id)
    for batch in batched(pack_ids, 32):
        values = await svc.valkey.mget([keys.pack(uid, pack_id) for pack_id in batch])
        for pack_id, value in zip(batch, values, strict=True):
            contents[pack_id] = _pack_content_summary(value)
    return {
        context: {
            "pack_id": pack_id,
            "operation_state": operations[context],
            **(contents[pack_id] if pack_id else {"available": False, "availability": "missing"}),
        }
        for context, pack_id in contexts.items()
    }


async def enqueue_packs(svc: Services, conn: Conn, uid: UUID, application_id: UUID) -> None:
    for message in await resumes.pack_messages(
        conn, svc.valkey, uid, application_id, svc.settings.embedding_model_id
    ):
        await svc.accept(conn, message)


async def durable_pack_states(conn: Conn, contexts: list[str]) -> dict[str, str]:
    rows = await conn.fetch(
        "select distinct on (envelope->'payload'->>'context') "
        "envelope->'payload'->>'context' as context,status from app.operations "
        "where job_type='pack.build' and envelope->'payload'->>'context'=any($1::text[]) "
        "order by envelope->'payload'->>'context',created_at desc",
        contexts,
    )
    states = {
        "queued": "queued",
        "running": "running",
        "failed": "queued",
        "dead": "failed",
        "done": "succeeded",
        "cancelled": "idle",
    }
    return {r["context"]: states[r["status"]] for r in rows}


APPLICATION_SQL = """
select a.id, a.company, a.role, a.url, a.source_site, a.stage, a.note,
       case when a.career_os_application_id is null or a.source_creation_known
            then a.created_at end as created_at,
       case when a.career_os_application_id is null or a.source_clock_verified
            then a.updated_at
            else coalesce(a.tracker_edited_at,
                 case when a.updated_at>a.pulled_at then a.updated_at end) end as updated_at,
       a.resume_version_id as manual_version, a.career_os_application_id,
       a.pulled_at, a.career_os_hash, a.career_os_baseline->>'detail_pending' as detail_pending,
       a.career_os_baseline->'source_resume' as source_resume,
       (chosen.application_id is not null or exists (
           select 1 from app.sessions s
           where s.user_id=a.user_id and s.mode='interview'
             and (s.job_id=a.id or s.interview_id in (
                 select i.id from app.interviews i where i.job_id=a.id))
             and coalesce(s.created_by_account_id,s.user_id)=chosen_actor.id
             and (s.private_context_account_id is null
                  or s.private_context_account_id=chosen_actor.id)
       ) or (not a.requires_setup_selection and w.created_by_account_id=chosen_actor.id and (
            (a.career_os_application_id is not null and
             (a.career_os_baseline is null or a.career_os_baseline ? 'legacy_setup_import'))
            or exists (select 1 from app.interviews i where i.job_id=a.id and i.user_id=a.user_id)
       ))) as session_setup_eligible,
       tp.board_id as tracker_board_id, tp.list_id as tracker_list_id,
       p.rv, v.kind as rv_kind, v.label as rv_label,
       v.status as rv_status, v.source as rv_source, v.application_id as rv_application_id
from app.applications a
join app.workspaces w on w.id=a.user_id
cross join (select nullif(current_setting('app.account_id',true),'')::uuid as id) chosen_actor
left join app.tracker_placements tp on tp.application_id=a.id
left join app.application_setup_selections chosen on chosen.application_id=a.id
cross join lateral (select app.paired_resume(a.id) as rv) p
left join app.resume_versions v on v.id = p.rv
"""


def _application(row: Any) -> dict[str, Any]:
    resume = None
    if row["rv"] is not None:
        resume = {
            "version_id": str(row["rv"]),
            "kind": row["rv_kind"],
            "label": row["rv_label"],
            "source": row["rv_source"],
            "status": row["rv_status"],
            "manual": row["manual_version"] is not None,
        }
    origin = None
    if row["career_os_application_id"] is not None:
        origin = {
            "application_id": row["career_os_application_id"],
            "pulled_at": row["pulled_at"].isoformat() if row["pulled_at"] else None,
            "content_hash": row["career_os_hash"],
        }
    return {
        "id": str(row["id"]),
        "session_setup_eligible": row["session_setup_eligible"],
        "company": row["company"],
        "role": row["role"],
        "url": row["url"],
        "source_site": row["source_site"],
        "stage": row["stage"],
        "note": row["note"],
        "created_at": row["created_at"].isoformat() if row["created_at"] else None,
        "updated_at": row["updated_at"].isoformat() if row["updated_at"] else None,
        "resume": resume,
        "career_os": origin,
        "tracker_placement": stored_placement(row),
    }


async def application_out(
    svc: Services, conn: Conn, uid: UUID, application_id: UUID, detail: bool = False
) -> dict[str, Any] | None:
    row = await conn.fetchrow(APPLICATION_SQL + " where a.id = $1", application_id)
    if row is None:
        return None
    out = _application(row)
    index = await svc.valkey.hget(keys.pack_index(uid), f"job:{application_id}")
    states = await durable_pack_states(conn, [f"job:{application_id}"])
    out["pack"] = await pack_info(
        svc,
        uid,
        text(index) if index is not None else None,
        f"job:{application_id}",
        operation_state=states.get(f"job:{application_id}"),
    )
    if detail:
        if row["source_resume"]:
            out["source_resume"] = row["source_resume"]
        if row["detail_pending"]:
            out["source_detail_pending"] = True
        out["jd_text"] = await conn.fetchval(
            "select jd_text from app.applications where id = $1", application_id
        )
        out["versions"] = [
            {
                "id": str(r["id"]),
                "kind": r["kind"],
                "label": r["label"],
                "source": r["source"],
                "status": r["status"],
            }
            for r in await conn.fetch(
                "select id, kind, label, source, status from app.resume_versions"
                " where kind = 'base' or application_id = $1 order by kind, created_at desc",
                application_id,
            )
        ]
    return out


async def seal_tailored(
    svc: Services, conn: Conn, uid: UUID, application_id: UUID, body: str, label: str | None
) -> tuple[UUID, str]:
    version = uuid7()
    sealed, key_version = await svc.crypto.encrypt(conn, uid, "resume_versions", str(version), body)
    sha = resumes.sha256_text(body)
    await conn.execute(
        "insert into app.resume_versions (id, user_id, kind, application_id, label, source,"
        " text_enc, key_version, content_sha256, status)"
        " values ($1, $2, 'tailored', $3, $4, 'text', $5, $6, $7, 'extracting')",
        version, uid, application_id, label or "Tailored resume", sealed, key_version, sha,
    )  # fmt: skip
    return version, sha


@router.get("/applications")
async def list_applications(svc: SvcDep, account: AccountDep, user: UserDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        await recover_calendar_selections(svc, conn, user.user_id, account.user_id)
        rows = await conn.fetch(APPLICATION_SQL + " order by created_at desc nulls last, a.id desc")
        contexts = [f"job:{r['id']}" for r in rows]
        if not contexts:
            return {"applications": []}
        states = await durable_pack_states(conn, contexts)
    pack_ids = await svc.valkey.hmget(keys.pack_index(user.user_id), contexts)
    by_context = {
        context: text(value) if value is not None else None
        for context, value in zip(contexts, pack_ids, strict=True)
    }
    packs = await list_pack_summaries(svc, user.user_id, by_context, states)
    return {"applications": [{**_application(r), "pack": packs[f"job:{r['id']}"]} for r in rows]}


async def lock_tracker_link(conn: Conn, link: dict[str, Any]) -> None:
    if not await conn.fetchval(
        "select 1 from app.integrations where provider='career_os' and status='active'"
        " and hub_link_id is not distinct from $1 and token_enc is not distinct from $2"
        " for share",
        link["hub_link_id"],
        link["token_enc"],
    ):
        raise HTTPException(409, "The HubRuby connection changed. Try again.")


async def save_tracker_placement(
    conn: Conn, application_id: UUID, workspace: UUID, actor: UUID, placement: TrackerPlacement
) -> bool:
    return bool(
        await conn.fetchval(
            "insert into app.tracker_placements"
            " (application_id,workspace_id,account_id,board_id,list_id)"
            " values ($1,$2,$3,$4,$5) on conflict(application_id,account_id) do update"
            " set board_id=excluded.board_id, list_id=excluded.list_id"
            " where (tracker_placements.board_id,tracker_placements.list_id)"
            " is distinct from (excluded.board_id,excluded.list_id) returning true",
            application_id,
            workspace,
            actor,
            placement.board_id,
            placement.list_id,
        )
    )


@router.post("/applications", status_code=201)
async def create_application(
    body: ApplicationIn, svc: SvcDep, account: AccountDep, user: UserDep
) -> dict[str, Any]:
    uid = user.user_id
    app_id = uuid7()
    extract: tuple[UUID, str] | None = None
    stage = body.stage
    placement = body.tracker_placement
    link = None
    if placement is not None:
        from copilot_api.routes.career_os import authorize_tracker_destination

        target, link = await authorize_tracker_destination(svc, account, user, placement)
        if target.on_enter_stage is not None:
            if "stage" in body.model_fields_set and stage != target.on_enter_stage:
                raise HTTPException(422, "The stage does not match the selected HubRuby list.")
            stage = target.on_enter_stage
    async with svc.tx(user) as conn:
        if link is not None:
            await lock_tracker_link(conn, link)
            if not await conn.fetchval("select app.has_workspace_write($1)", uid):
                raise HTTPException(403, "You need write access to add an application here.")
        await conn.execute(
            "insert into app.applications (id, user_id, company, role, url, source_site, stage,"
            " note, jd_text) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
            app_id, uid, body.company, body.role, body.url, body.source_site, stage,
            body.note, body.jd_text,
        )  # fmt: skip
        if placement is not None:
            await save_tracker_placement(conn, app_id, uid, account.user_id, placement)
        if body.prepare_for_session:
            await select_for_real_setup(conn, uid, account.user_id, app_id)
        if body.resume_text:
            extract = await seal_tailored(svc, conn, uid, app_id, body.resume_text,
                                          body.resume_label)  # fmt: skip
        await enqueue_packs(svc, conn, uid, app_id)
        out = await application_out(svc, conn, uid, app_id, detail=True)
        if extract is not None:
            await svc.extract_resume(conn, uid, *extract)
    assert out is not None
    return out


@router.get("/applications/status")
async def catalog_status(svc: SvcDep, user: UserDep, response: Response) -> dict[str, Any]:
    """Small operation snapshots; no job descriptions, resumes or prepared-pack JSON."""
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(user) as conn:
        applications = await conn.fetch(
            "select a.id,v.status as resume_status from app.applications a"
            " left join app.resume_versions v on v.id=app.paired_resume(a.id) order by a.id"
        )
        interviews = await conn.fetch("select id,pack_id from app.interviews order by id")
        versions = await conn.fetch("select id,status from app.resume_versions order by id")
        documents = await conn.fetch(
            "select d.id,coalesce(r.status,d.status) as status from app.documents d"
            " left join app.documents r on r.interview_parent_id=d.id"
            " and r.interview_revision_state='current'"
            " where d.interview_parent_id is null order by d.id"
        )
        durable = await durable_pack_states(
            conn,
            [f"job:{r['id']}" for r in applications] + [f"interview:{r['id']}" for r in interviews],
        )
    index = await svc.valkey.hgetall(keys.pack_index(user.user_id))
    by_field = {text(k): text(v) for k, v in index.items()}
    contexts = {
        **{f"job:{r['id']}": by_field.get(f"job:{r['id']}") for r in applications},
        **{f"interview:{r['id']}": str(r["pack_id"]) if r["pack_id"] else None for r in interviews},
    }
    operations = await pack_operations.states(svc.valkey, user.user_id, list(contexts))
    operations.update(durable)
    pack_ids = list(dict.fromkeys(pack_id for pack_id in contexts.values() if pack_id))
    present: dict[str, bool] = {}
    if pack_ids:
        async with svc.valkey.pipeline(transaction=False) as pipe:
            for pack_id in pack_ids:
                pipe.exists(keys.pack(user.user_id, pack_id))
            present = dict(zip(pack_ids, map(bool, await pipe.execute()), strict=True))
    packs = {
        context: {
            "pack_id": pack_id,
            "operation_state": operations[context],
            "available": present.get(pack_id, False) if pack_id else False,
            "availability": (
                "missing" if not pack_id else "current" if present.get(pack_id) else "expired"
            ),
        }
        for context, pack_id in contexts.items()
    }
    return {
        "applications": [
            {
                "id": str(r["id"]),
                "resume_status": r["resume_status"],
                "pack": packs[f"job:{r['id']}"],
            }
            for r in applications
        ],
        "interviews": [
            {
                "id": str(r["id"]),
                "pack": packs[f"interview:{r['id']}"],
            }
            for r in interviews
        ],
        "resumes": [{"id": str(r["id"]), "status": r["status"]} for r in versions],
        "documents": [{"id": str(r["id"]), "status": r["status"]} for r in documents],
    }


@router.get("/applications/{application_id}")
async def get_application(application_id: UUID, svc: SvcDep, user: UserDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        out = await application_out(svc, conn, user.user_id, application_id, detail=True)
    if out is None:
        raise HTTPException(404, "no such application")
    return out


# Selections from one client/process share remote reads. Database locks and durable
# revision-specific keys also protect the processing work across API replicas.
_preparing: WeakValueDictionary[tuple[UUID, UUID, UUID], asyncio.Lock] = WeakValueDictionary()


async def prepare_selected_application(
    svc: Services,
    account: Principal,
    user: Principal,
    application_id: UUID,
    *,
    real_setup: bool,
) -> dict[str, Any]:
    async with _preparing.setdefault(
        (account.user_id, user.user_id, application_id), asyncio.Lock()
    ):
        async with svc.tx(user) as conn:
            row = await conn.fetchrow(
                "select company,career_os_application_id as source,career_os_baseline as baseline,"
                " resume_version_id from app.applications"
                " where id=$1 and app.has_workspace_write(user_id)",
                application_id,
            )
            if row is None:
                raise HTTPException(404, "no such application")
            if real_setup:
                await select_for_real_setup(conn, user.user_id, account.user_id, application_id)
            local_choice = row["resume_version_id"] or await resumes.local_tailored_choice(
                conn, application_id
            )
        source = row["source"]
        baseline: dict[str, Any] = row["baseline"] or {}
        if source and (
            baseline.get("detail_pending")
            or (
                not local_choice
                and (baseline.get("resume_pending") or baseline.get("file_on_setup"))
            )
        ):
            from copilot_api.routes.career_os import Homes, materialize_application

            owner = baseline.get("owner_id")
            if not owner:
                homes = await Homes.load(svc, account, user)
                owner = homes.cos_of.get(user.user_id)
            if not owner:
                raise HTTPException(404, "HubRuby application not found for this owner")
            await materialize_application(
                source,
                svc,
                account,
                selected=user,
                expected_owner=owner,
                company_hint=row["company"],
                prepare=True,
                expected_local_id=application_id,
                skip_attachment=bool(local_choice),
            )
        async with svc.tx(user) as conn:
            await resumes.prepare_application(
                conn,
                svc.valkey,
                user.user_id,
                application_id,
                svc.settings.embedding_model_id,
                account.user_id,
            )
            detail = await application_out(svc, conn, user.user_id, application_id, detail=True)
            if detail is None:
                raise HTTPException(404, "no such application")
            return detail


async def prepare_started_application(
    svc: Services,
    account: Principal,
    user: Principal,
    application_id: UUID,
) -> None:
    """Direct role-backed practice can start while its materials catch up."""
    try:
        await prepare_selected_application(svc, account, user, application_id, real_setup=False)
    except Exception:
        logging.getLogger(__name__).warning(
            "Could not prepare materials for a started practice session", exc_info=True
        )


@router.patch("/applications/{application_id}")
async def update_application(
    application_id: UUID, body: ApplicationPatch, svc: SvcDep, account: AccountDep, user: UserDep
) -> dict[str, Any]:
    uid = user.user_id
    if {"prepare_for_session", "preparation_context"} & body.model_fields_set:
        if not body.prepare_for_session or body.model_fields_set - {
            "prepare_for_session",
            "preparation_context",
        }:
            raise HTTPException(422, "Select session preparation separately from application edits")
        return await prepare_selected_application(
            svc, account, user, application_id, real_setup=body.preparation_context == "real"
        )
    changes = body.model_dump(exclude_unset=True)
    placement = body.tracker_placement
    link = None
    if placement is not None:
        # Only explicit moves need the linked actor's live board. Ordinary edits stay local.
        from copilot_api.routes.career_os import authorize_tracker_destination

        async with svc.tx(user) as conn:
            if not await conn.fetchval(
                "select app.has_workspace_write(user_id) from app.applications where id=$1",
                application_id,
            ):
                raise HTTPException(404, "no such application")
        target, link = await authorize_tracker_destination(svc, account, user, placement)
        if "stage" in changes and changes["stage"] != target.on_enter_stage:
            raise HTTPException(422, "The stage does not match the selected HubRuby list.")
        if target.on_enter_stage is None:
            changes.pop("stage", None)
        else:
            changes["stage"] = target.on_enter_stage
    async with svc.tx(user) as conn:
        if link is not None:
            await lock_tracker_link(conn, link)
        row = await conn.fetchrow(
            "select company,role,url,source_site,stage,note,jd_text,resume_version_id,"
            " career_os_application_id,career_os_stage_override"
            " from app.applications where id = $1 for update",
            application_id,
        )
        if row is None:
            raise HTTPException(404, "no such application")
        editable = ("company", "role", "url", "source_site", "stage", "note", "jd_text")
        fields = {k: v for k, v in changes.items() if k in editable and row[k] != v}
        stage_changed = "stage" in fields and fields["stage"] != row["stage"]
        if (
            row["career_os_application_id"]
            and "stage" in changes
            and (stage_changed or placement)
            and not row["career_os_stage_override"]
        ):
            fields["career_os_stage_override"] = True
        placement_changed = False
        if placement is not None:
            placement_changed = await save_tracker_placement(
                conn, application_id, uid, account.user_id, placement
            )
        elif "tracker_placement" in changes or stage_changed:
            placement_changed = bool(
                await conn.fetchval(
                    "delete from app.tracker_placements where application_id=$1 returning true",
                    application_id,
                )
            )
        repack = "jd_text" in fields and fields["jd_text"] != row["jd_text"]
        if "resume_version_id" in changes:
            chosen = (
                None
                if changes["resume_version_id"] in ("auto", None)
                else changes["resume_version_id"]
            )
            if chosen != row["resume_version_id"]:
                if chosen is not None:
                    owner = await conn.fetchrow(
                        "select kind, application_id from app.resume_versions where id = $1",
                        chosen,
                    )
                    if owner is None:
                        raise HTTPException(404, "no such resume version")
                    if owner["kind"] == "tailored" and owner["application_id"] != application_id:
                        raise HTTPException(
                            422, "that tailored resume belongs to another application"
                        )
                await conn.execute(
                    "update app.applications set resume_version_id = $2,"
                    " pairing_rev = pairing_rev + 1, updated_at = now(),tracker_edited_at=now()"
                    " where id = $1",
                    application_id, chosen,
                )  # fmt: skip
                repack = True
        if fields:
            sets = ", ".join(f"{k} = ${i}" for i, k in enumerate(fields, start=2))
            await conn.execute(
                f"update app.applications set {sets}, updated_at = now(),tracker_edited_at=now()"
                " where id = $1",
                application_id, *fields.values(),
            )  # fmt: skip
        elif placement_changed:
            await conn.execute(
                "update app.applications set updated_at=now(),tracker_edited_at=now() where id=$1",
                application_id,
            )
        if repack:
            await enqueue_packs(svc, conn, uid, application_id)
        out = await application_out(svc, conn, uid, application_id, detail=True)
    assert out is not None
    return out


@router.delete("/applications/{application_id}", status_code=204)
async def delete_application(application_id: UUID, svc: SvcDep, user: UserDep) -> Response:
    """Deletes the application, its tailored resume versions (with their facts) and its
    interviews; past sessions stay, without the link."""
    uid = user.user_id
    async with svc.tx(user) as conn:
        # Freeze file membership before collecting their cache keys. Upload reservations
        # take the corresponding key-share lock before adding either a file or a revision.
        if (
            await conn.fetchval(
                "select id from app.applications where id=$1 for update", application_id
            )
            is None
        ):
            raise HTTPException(404, "no such application")
        versions = [r["id"] for r in await conn.fetch(
            "select id from app.resume_versions where application_id = $1", application_id
        )]  # fmt: skip
        interviews = [r["id"] for r in await conn.fetch(
            "select id from app.interviews where job_id = $1", application_id
        )]  # fmt: skip
        documents = await conn.fetch(
            "select id from app.documents where application_id=$1 and kind='interview_document'",
            application_id,
        )
        try:
            status = await conn.execute(
                "delete from app.applications where id = $1", application_id
            )
        except asyncpg.ForeignKeyViolationError as e:
            raise HTTPException(409, "the application is still in use") from e
    if status == "DELETE 0":
        raise HTTPException(404, "no such application")
    fields = [f"job:{application_id}", *(f"interview:{i}" for i in interviews)]
    await svc.valkey.hdel(keys.pack_index(uid), *fields)
    if versions:
        await svc.valkey.delete(*(keys.resume_digest(uid, v) for v in versions))
    if documents:
        await svc.valkey.delete(*(keys.interview_document(uid, row["id"]) for row in documents))
    return Response(status_code=204)


# Desktop builds from before applications ------------------------------------------------


@router.post("/jobs", status_code=201)
async def create_job(
    body: JobIn, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, Any]:
    app_id = uuid7()
    async with svc.tx(user) as conn:
        row = await conn.fetchrow(
            "insert into app.applications (id, user_id, company, role, jd_text, url)"
            " values ($1, $2, $3, $4, $5, $6) returning id, company, role, url, created_at",
            app_id, user.user_id, body.company, body.title, body.description, body.url,
        )  # fmt: skip
        await select_for_real_setup(conn, user.user_id, account.user_id, app_id)
        await enqueue_packs(svc, conn, user.user_id, app_id)
    return {**_job(row), "pack": None}


def _job(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "company": row["company"],
        "title": row["role"],
        "url": row["url"],
        "created_at": row["created_at"].isoformat() if row["created_at"] else None,
    }


@router.get("/jobs")
async def list_jobs(svc: SvcDep, user: UserDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        rows = await conn.fetch(
            "select id, company, role, url, created_at from app.applications"
            " where user_id = $1 order by created_at desc",
            user.user_id,
        )
    index = await svc.valkey.hgetall(keys.pack_index(user.user_id))
    by_field = {text(k): text(v) for k, v in index.items()}
    out = [
        {**_job(r), "pack": await pack_info(svc, user.user_id, by_field.get(f"job:{r['id']}"))}
        for r in rows
    ]
    return {"jobs": out}


# Interviews ------------------------------------------------------------------------------


def _interview(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "job_id": str(row["job_id"]),
        "application_id": str(row["job_id"]),
        "round": row["round"],
        "starts_at": row["starts_at"].isoformat(),
        "pack_id": str(row["pack_id"]) if row["pack_id"] else None,
        "company": row.get("company"),
        "title": row.get("role"),
        "role": row.get("role"),
    }


@router.post("/interviews", status_code=201)
async def create_interview(
    body: InterviewIn, svc: SvcDep, account: AccountDep, user: UserDep
) -> dict[str, Any]:
    interview_id = uuid7()
    async with svc.tx(user) as conn:
        if await conn.fetchval("select 1 from app.applications where id = $1", body.job_id) is None:
            raise HTTPException(404, "no such application")
        row = await conn.fetchrow(
            "with i as (insert into app.interviews (id, user_id, job_id, round, starts_at)"
            " values ($1, $2, $3, $4, $5) returning id, job_id, round, starts_at, pack_id)"
            " select i.*, a.company, a.role from i join app.applications a on a.id = i.job_id",
            interview_id, user.user_id, body.job_id, body.round, body.starts_at,
        )  # fmt: skip
        await select_for_real_setup(conn, user.user_id, account.user_id, body.job_id)
        paired = await resumes.pairing(conn, body.job_id)
        assert paired is not None
        if not paired.preparation_deferred:
            digest = await resumes.version_digest(
                svc.valkey, user.user_id, paired.resume_version_id, paired.is_base
            )
            await svc.accept(
                conn,
                jobs.pack_build(
                    user.user_id,
                    "interview",
                    f"interview:{interview_id}",
                    body.starts_at,
                    digest.version if digest else None,
                    svc.settings.embedding_model_id,
                    resumes.pairing_tag(paired),
                ),
            )
    return _interview(row)


@router.get("/interviews")
async def list_interviews(svc: SvcDep, user: UserDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        rows = await conn.fetch(
            "select i.id, i.job_id, i.round, i.starts_at, i.pack_id, a.company, a.role"
            " from app.interviews i join app.applications a on a.id = i.job_id"
            " where i.user_id = $1 order by i.starts_at desc",
            user.user_id,
        )
        by_context = {
            f"interview:{r['id']}": str(r["pack_id"]) if r["pack_id"] else None for r in rows
        }
        states = await durable_pack_states(conn, list(by_context))
    packs = await list_pack_summaries(svc, user.user_id, by_context, states)
    return {"interviews": [{**_interview(r), "pack": packs[f"interview:{r['id']}"]} for r in rows]}
