"""Account-private project questions for a paired, outbound-only desktop connector."""

import hashlib
import json
import secrets
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

import asyncpg
from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

from copilot_api.deps import AccountDep, Services, SvcDep, require_link
from copilot_core.auth import bearer_token
from copilot_core.db import Conn, user_tx

router = APIRouter(prefix="/work-connectors", tags=["Work connectors"])
Bearer = Annotated[str | None, Header(alias="Authorization")]
Agent = Literal["codex", "claude"]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Enrollment(Input):
    label: str = Field(min_length=1, max_length=120)
    project_label: str = Field(min_length=1, max_length=120)
    agent: Agent


class Question(Input):
    id: UUID
    question: str = Field(min_length=1, max_length=4000)


class Completion(Input):
    lease_token: UUID
    answer: str | None = Field(default=None, min_length=1, max_length=16000)
    error: str | None = Field(default=None, min_length=1, max_length=1000)

    @model_validator(mode="after")
    def has_one_result(self) -> "Completion":
        if (self.answer is None) == (self.error is None):
            raise ValueError("supply either an answer or an error")
        return self


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


@asynccontextmanager
async def device_tx(
    svc: Services, connector_id: UUID, authorization: str | None
) -> AsyncGenerator[tuple[Conn, UUID]]:
    token = bearer_token(authorization) or ""
    parts = token.split(".")
    unauthorized = HTTPException(
        401, "invalid work connector", headers={"WWW-Authenticate": "Bearer"}
    )
    if len(parts) != 3 or parts[0] != "wkc1" or len(parts[2]) != 43:
        raise unauthorized
    try:
        account_id = UUID(parts[1])
    except ValueError as exc:
        raise unauthorized from exc
    # The account hint only chooses the RLS scope. The random per-enrollment secret
    # authenticates the device, and locking this row serializes claim, completion and revoke.
    async with user_tx(svc.pool, account_id, actor_account_id=account_id) as conn:
        active = await conn.fetchval(
            """update app.work_connectors set last_seen_at=now()
               where id=$1 and account_id=$2 and device_token_hash=$3
                 and exists(select 1 from app.accounts where id=$2 and status='active')
               returning id""",
            connector_id,
            account_id,
            token_hash(token),
        )
        if active is None:
            raise unauthorized
        yield conn, account_id


async def seal(
    svc: Services, conn: Conn, account_id: UUID, record_key: str, text: str
) -> tuple[bytes, int]:
    return await svc.crypto.encrypt(conn, account_id, "work_connectors", record_key, text)


async def unseal(
    svc: Services, conn: Conn, account_id: UUID, record_key: str, data: bytes, version: int
) -> str:
    return await svc.crypto.decrypt(conn, account_id, "work_connectors", record_key, data, version)


async def question_view(
    svc: Services, conn: Conn, account_id: UUID, row: asyncpg.Record
) -> dict[str, Any]:
    status = row["status"]
    result = None
    if status in ("completed", "failed"):
        record_key = f"{row['connector_id']}:{row['id']}:result"
        result = await unseal(
            svc, conn, account_id, record_key, row["result_enc"], row["result_key_version"]
        )
    elif row["expires_at"] <= datetime.now(UTC):
        status = "expired"
    return {
        "id": row["id"],
        "status": status,
        "answer": result if status == "completed" else None,
        "error": result if status == "failed" else None,
    }


@router.post("", status_code=201, dependencies=[Depends(require_link)])
async def enroll(
    body: Enrollment, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, Any]:
    connector_id = uuid4()
    token = f"wkc1.{account.user_id}.{secrets.token_urlsafe(32)}"
    description = {"label": body.label, "project_label": body.project_label}
    async with svc.tx(account) as conn:
        encrypted, version = await seal(
            svc, conn, account.user_id, str(connector_id), json.dumps(description)
        )
        await conn.execute(
            """insert into app.work_connectors
               (id,account_id,description_enc,key_version,agent,device_token_hash)
               values ($1,$2,$3,$4,$5,$6)""",
            connector_id,
            account.user_id,
            encrypted,
            version,
            body.agent,
            token_hash(token),
        )
    response.headers["Cache-Control"] = "no-store"
    return {
        "id": connector_id,
        **description,
        "agent": body.agent,
        "online": False,
        "device_token": token,
    }


@router.get("")
async def list_connectors(account: AccountDep, svc: SvcDep, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        rows = await conn.fetch(
            """select c.id, c.description_enc, c.key_version, c.agent,
                   (coalesce(c.last_seen_at > now() - interval '45 seconds', false)
                    or exists(select 1 from app.work_connector_questions q
                              where q.connector_id=c.id and q.status='running'
                                and least(q.lease_until,q.expires_at)>now())) as online
               from app.work_connectors c where c.account_id=$1 order by c.created_at,c.id""",
            account.user_id,
        )
        connectors: list[dict[str, Any]] = []
        for row in rows:
            description = await unseal(
                svc,
                conn,
                account.user_id,
                str(row["id"]),
                row["description_enc"],
                row["key_version"],
            )
            connectors.append(
                {
                    "id": row["id"],
                    **json.loads(description),
                    "agent": row["agent"],
                    "online": row["online"],
                }
            )
        return {"connectors": connectors}


@router.delete("/{connector_id}", status_code=204)
async def revoke(connector_id: UUID, account: AccountDep, svc: SvcDep) -> Response:
    async with svc.tx(account) as conn:
        await conn.execute(
            "delete from app.work_connectors where id=$1 and account_id=$2",
            connector_id,
            account.user_id,
        )
    return Response(status_code=204)


@router.post("/{connector_id}/questions", status_code=202, dependencies=[Depends(require_link)])
async def enqueue(
    connector_id: UUID, body: Question, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    uid = account.user_id
    async with svc.tx(account) as conn:
        if not await conn.fetchval(
            "select id from app.work_connectors where id=$1 and account_id=$2 for update",
            connector_id,
            uid,
        ):
            raise HTTPException(404, "work connector not found")
        existing = await conn.fetchrow(
            """select * from app.work_connector_questions
               where connector_id=$1 and id=$2 and account_id=$3""",
            connector_id,
            body.id,
            uid,
        )
        record_key = f"{connector_id}:{body.id}:question"
        if existing:
            original = await unseal(
                svc,
                conn,
                uid,
                record_key,
                existing["question_enc"],
                existing["question_key_version"],
            )
            if original != body.question:
                raise HTTPException(409, "this question ID is already in use")
            return await question_view(svc, conn, uid, existing)
        await conn.execute(
            """delete from app.work_connector_questions where connector_id=$1
               and created_at < now() - interval '1 day'""",
            connector_id,
        )
        pending = await conn.fetchval(
            """select count(*) from app.work_connector_questions where connector_id=$1
               and status in ('queued','running') and expires_at>now()""",
            connector_id,
        )
        if pending >= 8:
            raise HTTPException(429, "this work connector already has eight pending questions")
        encrypted, version = await seal(svc, conn, uid, record_key, body.question)
        row = await conn.fetchrow(
            """insert into app.work_connector_questions
               (connector_id,account_id,id,question_enc,question_key_version)
               values ($1,$2,$3,$4,$5) returning *""",
            connector_id,
            uid,
            body.id,
            encrypted,
            version,
        )
        assert row is not None
        return await question_view(svc, conn, uid, row)


@router.get("/{connector_id}/questions/{question_id}")
async def get_question(
    connector_id: UUID, question_id: UUID, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        row = await conn.fetchrow(
            """select * from app.work_connector_questions
               where connector_id=$1 and id=$2 and account_id=$3""",
            connector_id,
            question_id,
            account.user_id,
        )
        if row is None:
            raise HTTPException(404, "question not found")
        return await question_view(svc, conn, account.user_id, row)


@router.post("/{connector_id}/poll")
async def poll(
    connector_id: UUID, svc: SvcDep, response: Response, authorization: Bearer = None
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with device_tx(svc, connector_id, authorization) as (conn, uid):
        lease = uuid4()
        row = await conn.fetchrow(
            """update app.work_connector_questions set status='running', lease_token=$2,
                     lease_until=least(expires_at, now() + interval '180 seconds')
               where connector_id=$1 and id=(
                   select id from app.work_connector_questions where connector_id=$1
                      and expires_at>now()
                      and (status='queued' or (status='running' and lease_until<=now()))
                      and not exists(select 1 from app.work_connector_questions
                          where connector_id=$1 and status='running'
                            and lease_until>now() and expires_at>now())
                   order by created_at,id limit 1)
               returning id,question_enc,question_key_version""",
            connector_id,
            lease,
        )
        if row is None:
            return {"job": None}
        record_key = f"{connector_id}:{row['id']}:question"
        text = await unseal(
            svc, conn, uid, record_key, row["question_enc"], row["question_key_version"]
        )
        return {"job": {"id": row["id"], "question": text, "lease_token": lease}}


@router.post("/{connector_id}/questions/{question_id}/complete", status_code=204)
async def complete(
    connector_id: UUID,
    question_id: UUID,
    body: Completion,
    svc: SvcDep,
    authorization: Bearer = None,
) -> Response:
    async with device_tx(svc, connector_id, authorization) as (conn, uid):
        row = await conn.fetchrow(
            """select status, result_enc, result_key_version,
                      least(lease_until,expires_at)>now() as current
               from app.work_connector_questions
               where connector_id=$1 and id=$2 and lease_token=$3""",
            connector_id,
            question_id,
            body.lease_token,
        )
        if row is None:
            raise HTTPException(409, "this question lease is no longer valid")
        status = "completed" if body.answer is not None else "failed"
        text = body.answer if body.answer is not None else body.error
        assert text is not None
        record_key = f"{connector_id}:{question_id}:result"
        if row["status"] in ("completed", "failed"):
            previous = await unseal(
                svc, conn, uid, record_key, row["result_enc"], row["result_key_version"]
            )
            if row["status"] != status or previous != text:
                raise HTTPException(409, "a different result was already recorded")
        elif row["current"]:
            encrypted, version = await seal(svc, conn, uid, record_key, text)
            await conn.execute(
                """update app.work_connector_questions
                   set status=$3, result_enc=$4, result_key_version=$5
                   where connector_id=$1 and id=$2""",
                connector_id,
                question_id,
                status,
                encrypted,
                version,
            )
        else:
            raise HTTPException(409, "this question lease has expired")
    return Response(status_code=204)
