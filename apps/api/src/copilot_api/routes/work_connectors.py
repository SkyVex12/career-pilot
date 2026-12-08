"""Account-private project questions for a paired, outbound-only desktop connector."""

import hashlib
import json
import secrets
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from importlib.resources import files
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

import asyncpg
from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from copilot_api.deps import AccountDep, Services, SvcDep, require_link
from copilot_core.auth import bearer_token
from copilot_core.db import Conn, user_tx

router = APIRouter(prefix="/work-connectors", tags=["Work connectors"])
Bearer = Annotated[str | None, Header(alias="Authorization")]
Agent = Literal["codex", "claude", "acp"]
_CATALOG = json.loads(
    files("copilot_core").joinpath("work_connector_models.json").read_text(encoding="utf-8")
)
MODELS = {agent: {item["id"] for item in entries} for agent, entries in _CATALOG["models"].items()}
EFFORTS = {item["id"] for item in _CATALOG["efforts"]}


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Settings(Input):
    model: str | None = Field(default=None, min_length=1, max_length=80)
    effort: str | None = Field(default=None, min_length=1, max_length=16)


class Capabilities(Input):
    supports_model_settings: bool = False
    supports_streaming: bool = False


class Enrollment(Settings, Capabilities):
    label: str = Field(min_length=1, max_length=120)
    project_label: str = Field(min_length=1, max_length=120)
    agent: Agent
    agent_label: str | None = Field(default=None, min_length=1, max_length=80)

    @field_validator("agent_label")
    @classmethod
    def printable_agent_label(cls, label: str | None) -> str | None:
        if label is not None and not label.isprintable():
            raise ValueError("use a single-line display name for the local agent")
        return label


class Question(Settings):
    id: UUID
    question: str = Field(min_length=1, max_length=4000)
    parent_id: UUID | None = None


TokenCount = Annotated[int, Field(strict=True, ge=0, le=2**53 - 1)]
PositiveCount = Annotated[int, Field(strict=True, gt=0, le=2**53 - 1)]


class ProviderObservation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="after")
    def has_measurement(self):
        if not self.model_dump(exclude_none=True):
            raise ValueError("include at least one provider-reported measurement")
        return self


class RateLimit(ProviderObservation):
    window_minutes: PositiveCount | None = None
    used_percent: float | None = Field(default=None, strict=True, ge=0, le=100, allow_inf_nan=False)
    resets_at: int | None = Field(default=None, strict=True, ge=0, le=253402300799)
    status: Literal["allowed", "warning", "limited"] | None = None


class Usage(ProviderObservation):
    input_tokens: TokenCount | None = None
    cached_input_tokens: TokenCount | None = None
    output_tokens: TokenCount | None = None
    reasoning_output_tokens: TokenCount | None = None
    context_tokens: TokenCount | None = None
    context_window: PositiveCount | None = None
    rate_limits: list[RateLimit] | None = Field(default=None, max_length=32)


class Progress(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_token: UUID
    partial_answer: str | None = Field(default=None, min_length=1, max_length=16000)
    usage: Usage | None = None

    @model_validator(mode="after")
    def has_update(self) -> "Progress":
        if self.partial_answer is None and self.usage is None:
            raise ValueError("include partial answer text or a provider usage update")
        return self


def validate_options(agent: str, model: str | None, effort: str | None, supported: bool) -> None:
    if agent == "acp":
        if model is not None or effort is not None:
            raise HTTPException(422, "This agent uses its own model and reasoning settings.")
        return
    if (model or effort) and not supported:
        raise HTTPException(409, "Update CoRuby on the work laptop to choose a model or effort.")
    if model is not None and model not in MODELS[agent]:
        raise HTTPException(422, "Choose a model available for this project's AI provider.")
    if effort is not None and effort not in EFFORTS:
        raise HTTPException(422, "Choose an available reasoning effort.")


class Completion(Input):
    lease_token: UUID
    usage: Usage | None = None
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
) -> AsyncGenerator[tuple[Conn, UUID, str]]:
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
        agent = await conn.fetchval(
            """update app.work_connectors set last_seen_at=now()
               where id=$1 and account_id=$2 and device_token_hash=$3
                 and exists(select 1 from app.accounts where id=$2 and status='active')
               returning agent""",
            connector_id,
            account_id,
            token_hash(token),
        )
        if agent is None:
            raise unauthorized
        yield conn, account_id, agent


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
    partial = None
    if status in ("completed", "failed"):
        record_key = f"{row['connector_id']}:{row['id']}:result"
        result = await unseal(
            svc, conn, account_id, record_key, row["result_enc"], row["result_key_version"]
        )
    elif row["expires_at"] <= datetime.now(UTC):
        status = "expired"
    elif status == "running" and row["partial_enc"] is not None:
        partial = await unseal(
            svc,
            conn,
            account_id,
            f"{row['connector_id']}:{row['id']}:partial",
            row["partial_enc"],
            row["partial_key_version"],
        )
    return {
        "id": row["id"],
        "status": status,
        "model": row["model"],
        "effort": row["effort"],
        **({"usage": row["usage"]} if row["usage"] is not None and status != "expired" else {}),
        "partial_answer": partial,
        "answer": result if status == "completed" else None,
        "error": result if status == "failed" else None,
    }


@router.post("", status_code=201, dependencies=[Depends(require_link)])
async def enroll(
    body: Enrollment, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, Any]:
    supports_settings = body.supports_model_settings and body.agent != "acp"
    validate_options(body.agent, body.model, body.effort, supports_settings)
    connector_id = uuid4()
    token = f"wkc1.{account.user_id}.{secrets.token_urlsafe(32)}"
    description = {"label": body.label, "project_label": body.project_label}
    if body.agent == "acp" and body.agent_label:
        description["agent_label"] = body.agent_label
    async with svc.tx(account) as conn:
        encrypted, version = await seal(
            svc, conn, account.user_id, str(connector_id), json.dumps(description)
        )
        await conn.execute(
            """insert into app.work_connectors
               (id,account_id,description_enc,key_version,agent,device_token_hash,
                model,effort,supports_model_settings,supports_streaming)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)""",
            connector_id,
            account.user_id,
            encrypted,
            version,
            body.agent,
            token_hash(token),
            body.model,
            body.effort,
            supports_settings,
            body.supports_streaming,
        )
    response.headers["Cache-Control"] = "no-store"
    return {
        "id": connector_id,
        **description,
        "agent": body.agent,
        "model": body.model,
        "effort": body.effort,
        "supports_model_settings": supports_settings,
        "supports_streaming": body.supports_streaming,
        "rate_limits": None,
        "rate_limits_observed_at": None,
        "online": False,
        "device_token": token,
    }


@router.get("")
async def list_connectors(
    account: AccountDep, svc: SvcDep, response: Response, include_acp: bool = False
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        rows = await conn.fetch(
            """select c.id, c.description_enc, c.key_version, c.agent, c.model, c.effort,
                   c.supports_model_settings, c.supports_streaming,
                   c.rate_limits, c.rate_limits_observed_at,
                   (coalesce(c.last_seen_at > now() - interval '45 seconds', false)
                    or exists(select 1 from app.work_connector_questions q
                              where q.connector_id=c.id and q.status='running'
                                and least(q.lease_until,q.expires_at)>now())) as online
               from app.work_connectors c where c.account_id=$1 and ($2 or c.agent<>'acp')
               order by c.created_at,c.id""",
            account.user_id,
            include_acp,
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
                    "model": row["model"],
                    "effort": row["effort"],
                    "supports_model_settings": row["supports_model_settings"],
                    "supports_streaming": row["supports_streaming"],
                    "rate_limits": row["rate_limits"],
                    "rate_limits_observed_at": row["rate_limits_observed_at"],
                    "online": row["online"],
                }
            )
        return {"connectors": connectors}


async def locked_connector(conn: Conn, connector_id: UUID, uid: UUID) -> asyncpg.Record:
    connector = await conn.fetchrow(
        """select agent, model, effort, supports_model_settings, supports_streaming
           from app.work_connectors where id=$1 and account_id=$2 for update""",
        connector_id,
        uid,
    )
    if connector is None:
        raise HTTPException(404, "work connector not found")
    return connector


def selected_options(body: Settings, connector: asyncpg.Record) -> tuple[str | None, str | None]:
    model = body.model if "model" in body.model_fields_set else connector["model"]
    effort = body.effort if "effort" in body.model_fields_set else connector["effort"]
    validate_options(connector["agent"], model, effort, connector["supports_model_settings"])
    return model, effort


@router.patch("/{connector_id}", dependencies=[Depends(require_link)])
async def update_settings(
    connector_id: UUID, body: Settings, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, str | None]:
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        connector = await locked_connector(conn, connector_id, account.user_id)
        model, effort = selected_options(body, connector)
        await conn.execute(
            "update app.work_connectors set model=$2, effort=$3 where id=$1",
            connector_id,
            model,
            effort,
        )
    return {"model": model, "effort": effort}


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
        connector = await locked_connector(conn, connector_id, uid)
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
            changed_options = any(
                getattr(body, field) != existing[field]
                for field in ("model", "effort")
                if field in body.model_fields_set
            )
            if (
                original != body.question
                or changed_options
                or body.parent_id != existing["parent_id"]
            ):
                raise HTTPException(409, "this question ID is already in use")
            return await question_view(svc, conn, uid, existing)
        await conn.execute(
            """delete from app.work_connector_questions where connector_id=$1
               and created_at < now() - interval '1 day'""",
            connector_id,
        )
        model, effort = selected_options(body, connector)
        if body.parent_id is not None:
            supports_history = connector["supports_model_settings"] or (
                connector["agent"] == "acp" and connector["supports_streaming"]
            )
            if not supports_history:
                raise HTTPException(
                    409, "Update CoRuby on the work laptop to continue a conversation."
                )
            if not await conn.fetchval(
                """select 1 from app.work_connector_questions
                   where connector_id=$1 and id=$2 and account_id=$3 and status='completed'""",
                connector_id,
                body.parent_id,
                uid,
            ):
                raise HTTPException(404, "previous completed question not found")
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
               (connector_id,account_id,id,question_enc,question_key_version,model,effort,parent_id)
               values ($1,$2,$3,$4,$5,$6,$7,$8) returning *""",
            connector_id,
            uid,
            body.id,
            encrypted,
            version,
            model,
            effort,
            body.parent_id,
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


async def question_history(
    svc: Services, conn: Conn, uid: UUID, connector_id: UUID, parent_id: UUID | None
) -> list[dict[str, str]]:
    if parent_id is None:
        return []
    rows = await conn.fetch(
        """with recursive ancestors as (
               select q.*, 1 as depth from app.work_connector_questions q
               where q.connector_id=$1 and q.id=$2 and q.status='completed'
               union all
               select q.*, a.depth+1 from ancestors a join app.work_connector_questions q
                 on q.connector_id=a.connector_id and q.id=a.parent_id
               where a.depth<3 and q.status='completed'
           ) select * from ancestors order by depth desc""",
        connector_id,
        parent_id,
    )
    history: list[dict[str, str]] = []
    for row in rows:
        key = f"{connector_id}:{row['id']}"
        question = await unseal(
            svc, conn, uid, key + ":question", row["question_enc"], row["question_key_version"]
        )
        answer = await unseal(
            svc, conn, uid, key + ":result", row["result_enc"], row["result_key_version"]
        )
        history.append({"question": question[:500], "answer": answer[:1500]})
    return history


@router.post("/{connector_id}/poll")
async def poll(
    connector_id: UUID,
    svc: SvcDep,
    response: Response,
    authorization: Bearer = None,
    body: Capabilities | None = None,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    caps = body or Capabilities()
    protocol = {"accepts_usage": True} if caps.supports_streaming else {}
    async with device_tx(svc, connector_id, authorization) as (conn, uid, agent):
        supports_settings = caps.supports_model_settings and agent != "acp"
        supports_history = supports_settings or (agent == "acp" and caps.supports_streaming)
        await conn.execute(
            """update app.work_connectors set supports_model_settings=$2,supports_streaming=$3
               where id=$1 and (supports_model_settings,supports_streaming)
                 is distinct from ($2,$3)""",
            connector_id,
            supports_settings,
            caps.supports_streaming,
        )
        if agent == "acp" and not caps.supports_streaming:
            return {"job": None, **protocol}
        lease = uuid4()
        row = await conn.fetchrow(
            """update app.work_connector_questions set status='running', lease_token=$2,
                     partial_enc=null, partial_key_version=null, usage=null,
                     lease_until=least(expires_at, now() + interval '180 seconds')
               where connector_id=$1 and id=(
                   select id from app.work_connector_questions where connector_id=$1
                      and expires_at>now()
                      and ($3 or (model is null and effort is null)) and ($4 or parent_id is null)
                      and (status='queued' or (status='running' and lease_until<=now()))
                      and not exists(select 1 from app.work_connector_questions
                          where connector_id=$1 and status='running'
                            and lease_until>now() and expires_at>now())
                   order by created_at,id limit 1)
               returning id,question_enc,question_key_version,model,effort,parent_id""",
            connector_id,
            lease,
            supports_settings,
            supports_history,
        )
        if row is None:
            return {"job": None, **protocol}
        record_key = f"{connector_id}:{row['id']}:question"
        text = await unseal(
            svc, conn, uid, record_key, row["question_enc"], row["question_key_version"]
        )
        job = {"id": row["id"], "question": text, "lease_token": lease}
        if supports_history:
            job.update(
                model=row["model"],
                effort=row["effort"],
                history=await question_history(svc, conn, uid, connector_id, row["parent_id"]),
            )
        return {"job": job, **protocol}


async def record_usage(
    conn: Conn, connector_id: UUID, question_id: UUID, previous: dict[str, Any] | None, usage: Usage
) -> None:
    # device_tx serializes the worker's ordered snapshots. Context can decrease after compaction.
    observation = usage.model_dump(exclude_none=True)
    merged = (previous or {}) | observation
    if merged == previous:
        return
    await conn.execute(
        "update app.work_connector_questions set usage=$3::jsonb where connector_id=$1 and id=$2",
        connector_id,
        question_id,
        merged,
    )
    windows = observation.get("rate_limits")
    if windows is not None and windows != (previous or {}).get("rate_limits"):
        await conn.execute(
            """update app.work_connectors set rate_limits=$2::jsonb, rate_limits_observed_at=now()
               where id=$1""",
            connector_id,
            windows,
        )


@router.post("/{connector_id}/questions/{question_id}/progress", status_code=204)
async def progress(
    connector_id: UUID, question_id: UUID, body: Progress, svc: SvcDep, authorization: Bearer = None
) -> Response:
    async with device_tx(svc, connector_id, authorization) as (conn, uid, _):
        row = await conn.fetchrow(
            """select partial_enc, partial_key_version, usage from app.work_connector_questions
               where connector_id=$1 and id=$2 and status='running' and lease_token=$3
                 and least(lease_until,expires_at)>now()""",
            connector_id,
            question_id,
            body.lease_token,
        )
        if row is None:
            raise HTTPException(409, "this question lease is no longer current")
        partial = body.partial_answer
        if partial is not None:
            key = f"{connector_id}:{question_id}:partial"
            previous = None
            if row["partial_enc"] is not None:
                previous = await unseal(
                    svc, conn, uid, key, row["partial_enc"], row["partial_key_version"]
                )
                if partial != previous and previous.startswith(partial):
                    return Response(status_code=204)
                if not partial.startswith(previous):
                    raise HTTPException(409, "partial answer must extend the previous text")
            if partial != previous:
                encrypted, version = await seal(svc, conn, uid, key, partial)
                await conn.execute(
                    """update app.work_connector_questions set partial_enc=$3,partial_key_version=$4
                       where connector_id=$1 and id=$2""",
                    connector_id,
                    question_id,
                    encrypted,
                    version,
                )
        if body.usage is not None:
            await record_usage(conn, connector_id, question_id, row["usage"], body.usage)
    return Response(status_code=204)


@router.post("/{connector_id}/questions/{question_id}/complete", status_code=204)
async def complete(
    connector_id: UUID,
    question_id: UUID,
    body: Completion,
    svc: SvcDep,
    authorization: Bearer = None,
) -> Response:
    async with device_tx(svc, connector_id, authorization) as (conn, uid, _):
        row = await conn.fetchrow(
            """select status, result_enc, result_key_version, usage,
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
            if body.usage is not None:
                saved: dict[str, Any] = row["usage"] or {}
                if any(
                    saved.get(k) != v for k, v in body.usage.model_dump(exclude_none=True).items()
                ):
                    raise HTTPException(409, "different usage was already recorded for this result")
        elif row["current"]:
            encrypted, version = await seal(svc, conn, uid, record_key, text)
            await conn.execute(
                """update app.work_connector_questions
                   set status=$3, result_enc=$4, result_key_version=$5,
                       partial_enc=null,partial_key_version=null
                   where connector_id=$1 and id=$2""",
                connector_id,
                question_id,
                status,
                encrypted,
                version,
            )
            if body.usage is not None:
                await record_usage(conn, connector_id, question_id, row["usage"], body.usage)
        else:
            raise HTTPException(409, "this question lease has expired")
    return Response(status_code=204)
