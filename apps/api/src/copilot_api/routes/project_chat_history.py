"""Account- and profile-private history for explicitly server-saved Project AI turns."""

from datetime import UTC, datetime
from typing import Any, Literal, Self
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_core import project_chat
from copilot_core.db import Conn

router = APIRouter(prefix="/project-chat-history", tags=["Project AI history"])

GROUP = "workspace_id=$1 and account_id=$2 and session_id=$3"
PHASE = {"queued": 0, "running": 1, "failed": 2, "expired": 2, "completed": 3}


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Turn(Input):
    connectorId: UUID
    turnId: UUID
    jobId: UUID
    attempt: int = Field(ge=0, le=2**31 - 1)
    revision: int = Field(ge=0, le=2**53 - 1)
    writer: str = Field(min_length=1, max_length=256)
    startedAt: int = Field(gt=0, le=2**53 - 1)
    source: Literal["user", "meeting"]
    agent: str = Field(min_length=1, max_length=160)
    project: str = Field(min_length=1, max_length=256)
    question: str = Field(min_length=1, max_length=4000)
    status: Literal["queued", "running", "failed", "expired", "completed"]
    answer: str | None = Field(default=None, max_length=16000)
    error: str | None = Field(default=None, max_length=2000)
    model: str | None = Field(default=None, max_length=120)
    effort: str | None = Field(default=None, max_length=32)

    @model_validator(mode="after")
    def answered(self) -> Self:
        if self.status == "completed" and (not self.answer or not self.answer.strip()):
            raise ValueError("A completed exchange needs an answer.")
        return self


class Save(Input):
    destination: Literal["server"]
    standalone: bool
    localAgent: bool = False
    turn: Turn


class Evidence(Input):
    connectorId: UUID | None = None
    employerId: UUID | None = None
    targetNodeId: UUID | None = None


def newer(old: Turn, new: Turn) -> bool:
    if new.startedAt != old.startedAt or new.question != old.question or new.source != old.source:
        raise HTTPException(409, "This turn already belongs to a different question.")
    if new.attempt != old.attempt:
        return new.attempt > old.attempt and new.jobId != old.jobId
    if new.jobId != old.jobId:
        raise HTTPException(409, "This attempt already belongs to another request.")
    if old.status == "completed":
        return False
    if PHASE[new.status] != PHASE[old.status]:
        return PHASE[new.status] > PHASE[old.status]
    if old.status == new.status == "running" and not (new.answer or "").startswith(
        old.answer or ""
    ):
        return False
    return (new.revision, new.writer) > (old.revision, old.writer)


def evidence(value: Turn | None) -> tuple[str, str, str | None] | None:
    if value and value.status == "completed":
        return value.project, value.agent, value.answer
    return None


async def lock_meeting(conn: Conn, workspace: UUID, account: UUID, session: UUID) -> Any:
    # All archive mutations and the post-call worker take the meeting lock first.
    return await conn.fetchrow(
        """select id,employer_id,mode,private_context_account_id from app.sessions
             where id=$3 and user_id=$1
             and (created_by_account_id=$2 or (created_by_account_id is null and user_id=$2))
             for update""",
        workspace,
        account,
        session,
    )


async def lock_group(
    conn: Conn, workspace: UUID, account: UUID, session: UUID, standalone: bool | None
) -> Any:
    await conn.execute(
        """insert into app.project_chat_groups
             (workspace_id,account_id,session_id,standalone,meeting_id)
           values ($1,$2,$3,$4,case when $4 is false then $3::uuid end) on conflict do nothing""",
        workspace,
        account,
        session,
        standalone,
    )
    return await conn.fetchrow(
        f"select * from app.project_chat_groups where {GROUP} for update",
        workspace,
        account,
        session,
    )


async def evidence_changed(
    svc: Services, conn: Conn, workspace: UUID, account: UUID, session: UUID
) -> None:
    revision = await conn.fetchval(
        "update app.project_chat_groups set evidence_revision=evidence_revision+1"
        f" where {GROUP} returning evidence_revision",
        workspace,
        account,
        session,
    )
    if await project_chat.ended_meeting(conn, workspace, account, session):
        await svc.enqueue(
            "session.project_evidence",
            f"session.project_evidence:{session}:{account}:{revision}",
            workspace,
            {"session_id": str(session), "account_id": str(account)},
            conn=conn,
        )


@router.put("/{session_id}/turns/{turn_id}", status_code=204)
async def save_turn(
    session_id: UUID, turn_id: UUID, body: Save, user: UserDep, account: AccountDep, svc: SvcDep
) -> Response:
    turn = body.turn
    if turn_id != turn.turnId:
        raise HTTPException(422, "The saved turn must match its address.")
    scope = (user.user_id, account.user_id, session_id)
    identity = (*scope, turn.connectorId, turn_id)
    async with svc.tx(user) as conn:
        meeting = await lock_meeting(conn, *scope) if not body.standalone else None
        if not body.standalone and not meeting:
            raise HTTPException(409, "This meeting is unavailable or is still being saved.")
        group = await lock_group(conn, *scope, body.standalone)
        if turn.startedAt <= group["deleted_through_ms"]:
            return Response(status_code=204)
        if group["standalone"] is None:
            await conn.execute(
                "update app.project_chat_groups set standalone=$4,"
                f" meeting_id=case when $4 is false then session_id end where {GROUP}",
                *scope,
                body.standalone,
            )
        elif group["standalone"] != body.standalone:
            raise HTTPException(409, "This history already belongs to a different conversation.")
        old = await conn.fetchrow(
            f"select * from app.project_chat_turns where {GROUP}"
            " and connector_id=$4 and turn_id=$5",
            *identity,
        )
        prior = None
        if old:
            prior = Turn.model_validate(await project_chat.read_turn(svc.crypto, conn, old))
            if not newer(prior, turn):
                return Response(status_code=204)
        else:
            # Direct-device chats can be archived without a relay enrollment. Their IDs
            # name only this account's encrypted history and grant no connector access.
            if not body.localAgent:
                owned = await conn.fetchval(
                    "select exists(select from app.work_connectors where id=$1 and account_id=$2)",
                    turn.connectorId,
                    account.user_id,
                )
                if not owned:
                    raise HTTPException(404, "This project connection is unavailable.")
            count = await conn.fetchval(
                f"select count(*) from app.project_chat_turns where {GROUP}", *scope
            )
            if count >= 1024:
                raise HTTPException(409, "This conversation is full. Start a new conversation.")
        key = project_chat.turn_key(user.user_id, session_id, turn.connectorId, turn_id)
        encrypted, version = await svc.crypto.encrypt(
            conn, account.user_id, project_chat.TABLE, key, turn.model_dump_json()
        )
        await conn.execute(
            """insert into app.project_chat_turns
                 (workspace_id,account_id,session_id,connector_id,turn_id,started_at_ms,status,
                  snapshot_enc,key_version) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
               on conflict (workspace_id,account_id,session_id,connector_id,turn_id) do update
               set status=excluded.status,snapshot_enc=excluded.snapshot_enc,
                   key_version=excluded.key_version,updated_at=clock_timestamp()""",
            *identity,
            turn.startedAt,
            turn.status,
            encrypted,
            version,
        )

        if evidence(prior) != evidence(turn):
            if prior and prior.status == "completed":
                await conn.execute(
                    """delete from app.memory_proposals where user_id=$1 and status='pending'
                         and source->>'type'='project_chat' and source->>'account'=$2
                         and source->>'session'=$3
                         and (source->>'ref'=$4 or (source->'evidence') ? $4)""",
                    user.user_id,
                    str(account.user_id),
                    str(session_id),
                    f"turn:{turn.connectorId}:{turn_id}",
                )
            if not body.standalone:
                await evidence_changed(svc, conn, *scope)
    return Response(status_code=204)


@router.get("")
async def list_groups(
    user: UserDep, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(user) as conn:
        rows = await conn.fetch(
            """select distinct on (g.session_id) t.*,g.standalone,
                      count(*) over w as count, max(t.updated_at) over w as latest
               from app.project_chat_groups g join app.project_chat_turns t
                 using (workspace_id,account_id,session_id)
               where g.workspace_id=$1 and g.account_id=$2
               window w as (partition by g.session_id)
               order by g.session_id,t.started_at_ms,t.connector_id,t.turn_id""",
            user.user_id,
            account.user_id,
        )
        groups: list[dict[str, Any]] = []
        for row in sorted(
            rows, key=lambda item: (item["latest"], item["session_id"]), reverse=True
        ):
            first = await project_chat.read_turn(svc.crypto, conn, row)
            groups.append(
                {
                    "sessionId": str(row["session_id"]),
                    "standalone": row["standalone"],
                    "startedAt": row["started_at_ms"],
                    "updatedAt": int(row["latest"].timestamp() * 1000),
                    "count": row["count"],
                    "project": first["project"],
                    "question": first["question"],
                }
            )
    return {"groups": groups}


@router.get("/{session_id}")
async def list_turns(
    session_id: UUID, user: UserDep, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(user) as conn:
        rows = await conn.fetch(
            f"select * from app.project_chat_turns where {GROUP}"
            " order by started_at_ms,connector_id,turn_id",
            user.user_id,
            account.user_id,
            session_id,
        )
        return {"turns": [await project_chat.read_turn(svc.crypto, conn, row) for row in rows]}


@router.delete("/{session_id}", status_code=204)
async def delete_group(
    session_id: UUID, user: UserDep, account: AccountDep, svc: SvcDep
) -> Response:
    scope = (user.user_id, account.user_id, session_id)
    async with svc.tx(user) as conn:
        await lock_meeting(conn, *scope)
        group = await lock_group(conn, *scope, None)
        if group["standalone"] is False and await conn.fetchval(
            f"select exists(select from app.project_chat_turns where {GROUP}"
            " and status='completed')",
            *scope,
        ):
            await evidence_changed(svc, conn, *scope)
        await conn.execute(
            f"""update app.project_chat_groups set deleted_through_ms=greatest(deleted_through_ms,
                    $4,(select max(started_at_ms) from app.project_chat_turns where {GROUP}))
                    where {GROUP}""",
            *scope,
            int(datetime.now(UTC).timestamp() * 1000),
        )
        await conn.execute(f"delete from app.project_chat_turns where {GROUP}", *scope)
        await conn.execute(
            """delete from app.memory_proposals where user_id=$1 and status='pending'
                  and source->>'account'=$2 and source->>'session'=$3
                  and source->>'type'='project_chat'
                  and (source->>'origin'='manual' or exists
                    (select from jsonb_array_elements_text(source->'evidence') e(ref)
                     where e.ref like 'turn:%'))""",
            user.user_id,
            str(account.user_id),
            str(session_id),
        )
    return Response(status_code=204)


@router.post("/{session_id}/turns/{turn_id}/knowledge")
async def propose_knowledge(
    session_id: UUID, turn_id: UUID, body: Evidence, user: UserDep, account: AccountDep, svc: SvcDep
) -> dict[str, str]:
    scope = (user.user_id, account.user_id, session_id)
    async with svc.tx(user) as conn:
        if not await conn.fetchval("select app.has_workspace_write($1)", user.user_id):
            raise HTTPException(403, "Work knowledge needs edit access to this profile.")
        meeting = await lock_meeting(conn, *scope)
        group = await conn.fetchrow(
            f"select standalone from app.project_chat_groups where {GROUP} for update", *scope
        )
        turns = await conn.fetch(
            f"select * from app.project_chat_turns where {GROUP} and turn_id=$4"
            " and ($5::uuid is null or connector_id=$5)",
            *scope,
            turn_id,
            body.connectorId,
        )
        if not group or not turns:
            raise HTTPException(404, "This saved exchange is unavailable.")
        if len(turns) != 1:
            raise HTTPException(409, "Choose the project connection for this exchange.")
        row = turns[0]
        if row["status"] != "completed":
            raise HTTPException(409, "Only an answered exchange can be submitted for review.")
        if not group["standalone"] and (
            not meeting
            or meeting["mode"] not in {"standup", "meeting"}
            or meeting["private_context_account_id"] is not None
        ):
            raise HTTPException(409, "This exchange does not belong to one of your work meetings.")
        linked = meeting["employer_id"] if meeting and not group["standalone"] else None
        if linked and body.employerId and linked != body.employerId:
            raise HTTPException(422, "Choose the company this meeting belongs to.")
        employer_id = linked or body.employerId
        if not employer_id:
            raise HTTPException(422, "Choose a company for this knowledge proposal.")
        if not await conn.fetchval(
            "select exists(select from app.employers where id=$1 and user_id=$2)",
            employer_id,
            user.user_id,
        ):
            raise HTTPException(404, "This company is unavailable.")
        target = None
        if body.targetNodeId:
            target = await conn.fetchrow(
                """select title,kind,updated_at from app.memory_nodes where id=$1 and employer_id=$2
                   and user_id=$3 and domain='workplace' and status='active'""",
                body.targetNodeId,
                employer_id,
                user.user_id,
            )
            if not target:
                raise HTTPException(404, "This fact is unavailable.")
        turn = await project_chat.read_turn(svc.crypto, conn, row)
        key = project_chat.turn_key(user.user_id, session_id, row["connector_id"], turn_id)
        pid = uuid5(
            NAMESPACE_URL,
            f"coruby/knowledge/{account.user_id}/{key}/{turn['jobId']}/"
            f"{employer_id}/{body.targetNodeId}",
        )
        source = {
            "type": "project_chat",
            "origin": "manual",
            "session": str(session_id),
            "account": str(account.user_id),
            "ref": f"turn:{row['connector_id']}:{turn_id}",
            "job": turn["jobId"],
        }
        if target:
            source["targetRevision"] = target["updated_at"].isoformat()
        payload: dict[str, Any] = {
            "kind": target["kind"] if target else "project",
            "title": target["title"] if target else turn["question"][:300],
            "summary": turn["answer"][:1000],
            "evidence": (
                f"{turn['agent']} / {turn['project']}\n{turn['question']}\n{turn['answer']}"
            ),
            "body": {},
        }
        linked_session = None if group["standalone"] else session_id
        sealed = await project_chat.seal_proposal(svc.crypto, conn, account.user_id, pid, payload)
        await conn.execute(
            """insert into app.memory_proposals
                 (id,user_id,employer_id,action,target_node_id,payload,source,session_id)
               values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (id) do nothing""",
            pid,
            user.user_id,
            employer_id,
            "update" if target else "create",
            body.targetNodeId,
            sealed,
            source,
            linked_session,
        )
    return {"proposalId": str(pid)}
