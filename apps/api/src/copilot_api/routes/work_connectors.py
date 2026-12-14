"""Account-private project questions for a paired, outbound-only desktop connector."""

import hashlib
import hmac
import json
import re
import secrets
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from importlib.resources import files
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

import asyncpg
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from copilot_api import work_connector_wake as wake
from copilot_api.deps import AccountDep, Services, SvcDep, require_link
from copilot_api.private_delivery import MEMORY_VERSION, DeliveryExpired, PrivateDelivery
from copilot_core.auth import bearer_token
from copilot_core.crypto import DecryptError, open_sealed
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


AgentId = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")]


class HostAgent(Input):
    id: AgentId
    name: str = Field(min_length=1, max_length=80)
    provider: Agent

    @field_validator("name")
    @classmethod
    def printable_name(cls, name: str) -> str:
        if not name.isprintable():
            raise ValueError("use a single-line agent name")
        return name


class Capabilities(Input):
    supports_model_settings: bool = False
    supports_streaming: bool = False
    agents: list[HostAgent] | None = Field(default=None, max_length=256)
    default_agent_id: AgentId | None = None

    @model_validator(mode="after")
    def check_host_agents(self):
        ids = {agent.id for agent in self.agents or []}
        if self.agents is not None and len(ids) != len(self.agents):
            raise ValueError("agent IDs must be unique")
        if self.default_agent_id is not None and self.default_agent_id not in ids:
            raise ValueError("the default agent must be in the advertised list")
        return self

    def inventory(self) -> dict[str, Any]:
        return (
            {}
            if self.agents is None
            else {
                "agents": [agent.model_dump() for agent in self.agents],
                "default_agent_id": self.default_agent_id,
            }
        )


class Enrollment(Settings, Capabilities):
    label: str = Field(min_length=1, max_length=120)
    project_label: str = Field(min_length=1, max_length=120)
    agent: Agent
    agent_label: str | None = Field(default=None, min_length=1, max_length=80)
    supports_pairing_ticket: bool = False

    @field_validator("agent_label")
    @classmethod
    def printable_agent_label(cls, label: str | None) -> str | None:
        if label is not None and not label.isprintable():
            raise ValueError("use a single-line display name for the local agent")
        return label


class PairingResume(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    pairing_ticket: str = Field(max_length=512, pattern=r"^wkpt1\.([0-9a-f]{2})+$")


class PriorExchange(Input):
    question: str = Field(min_length=1, max_length=500)
    answer: str = Field(min_length=1, max_length=1500)


class Question(Settings):
    agent_id: AgentId | None = None
    # The strict body rejects this on an older server instead of silently writing to disk.
    delivery: Literal["memory"] | None = None
    history: list[PriorExchange] = Field(default_factory=list[PriorExchange], max_length=3)
    context_summary: str | None = Field(default=None, min_length=1, max_length=2400)
    meeting_context: (
        Annotated[str, StringConstraints(strip_whitespace=False, min_length=1, max_length=512_000)]
        | None
    ) = None
    id: UUID
    question: str = Field(min_length=1, max_length=4000)
    parent_id: UUID | None = None

    @field_validator("meeting_context", mode="before")
    @classmethod
    def private_meeting_context(cls, value: object) -> object:
        # Ordinary validation errors include the offending input in the response.
        if value is not None and (
            not isinstance(value, str)
            or len(value) > 512_000
            or not value.strip()
            or re.search(r"[\ud800-\udfff]", value) is not None
        ):
            raise HTTPException(422, "Meeting context must contain 1 to 512,000 characters.")
        return value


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


ToolIdentifier = Annotated[str, Field(min_length=1, max_length=96, pattern=r"^[A-Za-z0-9_.-]+$")]


class ToolApproval(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_token: UUID
    approval_id: UUID
    server: ToolIdentifier
    tool: ToolIdentifier
    grant_scope: str | None = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$"
    )


class ApprovalDecision(Input):
    approval_id: UUID
    decision: Literal["allow", "deny"]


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


def inventory_digest(token: str, inventory: dict[str, Any]) -> bytes:
    return hmac.digest(token.encode(), json.dumps(inventory, sort_keys=True).encode(), "sha256")


@asynccontextmanager
async def device_tx(
    svc: Services, connector_id: UUID, authorization: str | None, *, check_in: bool = True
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
    match_device = """where id=$1 and account_id=$2 and device_token_hash=$3
                      and exists(select 1 from app.accounts where id=$2 and status='active')"""
    # An internal recheck of a pending poll must still lock and verify the grant.
    # Only a new request from the device should advance its last-seen timestamp.
    contact = (
        "update app.work_connectors set last_seen_at=clock_timestamp() "
        f"{match_device} returning agent"
        if check_in
        else f"select agent from app.work_connectors {match_device} for update"
    )
    credentials = (connector_id, account_id, token_hash(token))
    agent = None
    try:
        async with user_tx(svc.pool, account_id, actor_account_id=account_id) as conn:
            agent = await conn.fetchval(contact, *credentials)
            if agent is None:
                raise unauthorized
            yield conn, account_id, agent
    except HTTPException:
        if check_in and agent is not None:
            # A failed claim/progress/completion rolls back its lease changes. The laptop
            # still reached the relay. Revalidate the secret and account after that rollback
            # so a concurrent revocation cannot restore the pairing or update its timestamp.
            async with user_tx(svc.pool, account_id, actor_account_id=account_id) as conn:
                await conn.fetchval(contact, *credentials)
        raise


def private_store(svc: Services) -> PrivateDelivery:
    if svc.private_delivery is None:
        raise HTTPException(503, "Private delivery is unavailable. Retry when the relay is ready.")
    return svc.private_delivery


async def seal(
    svc: Services, conn: Conn, account_id: UUID, record_key: str, text: str, *, memory: bool = False
) -> tuple[bytes, int]:
    ciphertext, version = await svc.crypto.encrypt(
        conn, account_id, "work_connectors", record_key, text
    )
    if memory:
        return await private_store(svc).put(ciphertext, version), MEMORY_VERSION
    return ciphertext, version


async def unseal(
    svc: Services, conn: Conn, account_id: UUID, record_key: str, data: bytes, version: int
) -> str:
    if version == MEMORY_VERSION:
        data, version = await private_store(svc).get(data)
    return await svc.crypto.decrypt(conn, account_id, "work_connectors", record_key, data, version)


def pairing_record_key(connector_id: UUID) -> str:
    return f"pairing-ticket:v1:{connector_id}"


def unavailable_pairing() -> HTTPException:
    return HTTPException(
        404,
        "This project connection is no longer available. Connect this project again.",
        headers={"Cache-Control": "no-store"},
    )


async def read_pairing_ticket(request: Request) -> tuple[int, bytes]:
    # Keep even invalid tickets out of validation responses. Bound the request before parsing it.
    raw = bytearray()
    async for chunk in request.stream():
        if len(chunk) > 1024 - len(raw):
            raise unavailable_pairing()
        raw.extend(chunk)
    try:
        ticket = PairingResume.model_validate_json(raw).pairing_ticket
        envelope = bytes.fromhex(ticket.removeprefix("wkpt1."))
    except ValueError:
        raise unavailable_pairing() from None
    version = int.from_bytes(envelope[:4], "big")
    if len(envelope) <= 4 or not 1 <= version < 2**31:
        raise unavailable_pairing()
    return version, envelope[4:]


def question_revision(row: asyncpg.Record) -> str:
    # The per-question token changes on committed row updates, including lease replacement.
    version = row["id"].bytes + row["row_version"].encode()
    return hashlib.blake2s(version, digest_size=12).hexdigest()


async def question_view(
    svc: Services, conn: Conn, account_id: UUID, row: asyncpg.Record, revision: str | None = None
) -> dict[str, Any]:
    status = row["status"]
    result = None
    partial = None
    if status in ("completed", "failed"):
        record_key = f"{row['connector_id']}:{row['id']}:result"
        try:
            result = await unseal(
                svc, conn, account_id, record_key, row["result_enc"], row["result_key_version"]
            )
        except DeliveryExpired:
            status = "expired"
    elif row["expires_at"] <= datetime.now(UTC):
        status = "expired"
    elif status == "running" and row["partial_enc"] is not None:
        # A later partial or the terminal result can still arrive after a snapshot expires.
        with suppress(DeliveryExpired):
            partial = await unseal(
                svc,
                conn,
                account_id,
                f"{row['connector_id']}:{row['id']}:partial",
                row["partial_enc"],
                row["partial_key_version"],
            )
    approval = None
    if (
        status == "running"
        and row["approval_lease"] is not None
        and row["approval_lease"] == row["lease_token"]
        and row["approval_decision"] is None
        and row["lease_until"] > datetime.now(UTC)
    ):
        with suppress(DeliveryExpired):
            server, tool, *scope = await approval_labels(svc, conn, account_id, row)
            approval = {"approval_id": row["approval_ids"][-1], "server": server, "tool": tool}
            if scope:
                approval["grant_scope"] = scope[0]
    return {
        "id": row["id"],
        **({"revision": revision} if revision is not None else {}),
        **({"agent_id": row["agent_id"]} if row["agent_id"] is not None else {}),
        "status": status,
        "model": row["model"],
        "effort": row["effort"],
        **({"usage": row["usage"]} if row["usage"] is not None and status != "expired" else {}),
        **({"pending_approval": approval} if approval else {}),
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
    inventory = body.inventory()
    description = {"label": body.label, "project_label": body.project_label, **inventory}
    if body.agent == "acp" and body.agent_label:
        description["agent_label"] = body.agent_label
    async with svc.tx(account) as conn:
        encrypted, version = await seal(
            svc, conn, account.user_id, str(connector_id), json.dumps(description)
        )
        await conn.execute(
            """insert into app.work_connectors
               (id,account_id,description_enc,key_version,agent,device_token_hash,
                model,effort,supports_model_settings,supports_streaming,host_agents_digest)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)""",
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
            inventory_digest(token, inventory) if inventory else None,
        )
        credentials = {"device_token": token}
        if body.supports_pairing_ticket:
            sealed_token, key_version = await seal(
                svc, conn, account.user_id, pairing_record_key(connector_id), token
            )
            envelope = key_version.to_bytes(4, "big") + sealed_token
            credentials["pairing_ticket"] = "wkpt1." + envelope.hex()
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
        "last_seen_at": None,
        **credentials,
    }


@router.post("/{connector_id}/resume", dependencies=[Depends(require_link)])
async def resume_pairing(
    connector_id: UUID, request: Request, account: AccountDep, svc: SvcDep, response: Response
) -> dict[str, str]:
    version, ciphertext = await read_pairing_ticket(request)
    uid = account.user_id
    async with svc.tx(account) as conn:
        digest = await conn.fetchval(
            """select c.device_token_hash from app.work_connectors c
               join app.account_keys k on k.account_id=c.account_id
               where c.id=$1 and c.account_id=$2 and k.version=$3 and k.destroyed_at is null
               for share of c, k""",
            connector_id,
            uid,
            version,
        )
        if digest is None:
            raise unavailable_pairing()
        # An unavailable KMS must leave an otherwise valid pairing recoverable on the next try.
        try:
            key = await svc.crypto.key(conn, uid, version, account_private=True)
        except DecryptError:
            raise HTTPException(503, "Project pairing is temporarily unavailable.") from None
        try:
            token = open_sealed(
                key, "work_connectors", pairing_record_key(connector_id), ciphertext
            )
        except (DecryptError, UnicodeError):
            raise unavailable_pairing() from None
        if not secrets.compare_digest(digest, token_hash(token)):
            raise unavailable_pairing()
    response.headers["Cache-Control"] = "no-store"
    return {"device_token": token}


@router.get("")
async def list_connectors(
    account: AccountDep, svc: SvcDep, response: Response, include_acp: bool = False
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        rows = await conn.fetch(
            """select c.id, c.description_enc, c.key_version, c.agent, c.model, c.effort,
                   c.supports_model_settings, c.supports_streaming,
                   c.rate_limits, c.rate_limits_observed_at, c.last_seen_at,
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
                    "last_seen_at": row["last_seen_at"],
                }
            )
        return {"connectors": connectors}


async def locked_connector(conn: Conn, connector_id: UUID, uid: UUID) -> asyncpg.Record:
    connector = await conn.fetchrow(
        """select agent, model, effort, supports_model_settings, supports_streaming,
                  description_enc, key_version, host_agents_digest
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


def question_agent(description: dict[str, Any], requested: str | None) -> tuple[str, str]:
    agents = description.get("agents", [])
    agent_id = (
        requested or description.get("default_agent_id") or (agents[0]["id"] if agents else None)
    )
    for agent in agents:
        if agent["id"] == agent_id:
            return agent["id"], agent["provider"]
    raise HTTPException(409, "The selected agent is unavailable on the project computer.")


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
        revoked = await conn.fetchval(
            "delete from app.work_connectors where id=$1 and account_id=$2 returning id",
            connector_id,
            account.user_id,
        )
    if revoked:
        await wake.notify(svc.valkey, wake.key(connector_id))
    return Response(status_code=204)


@router.post("/{connector_id}/questions", status_code=202, dependencies=[Depends(require_link)])
async def enqueue(
    connector_id: UUID,
    body: Question,
    account: AccountDep,
    svc: SvcDep,
    response: Response,
    interactive_approvals: bool = False,
    answer_mode: Literal["meeting", "meeting_typed", "standalone"] = "meeting",
    watch: bool = False,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    uid = account.user_id
    async with svc.tx(account) as conn:
        connector = await locked_connector(conn, connector_id, uid)
        existing = await conn.fetchrow(
            """select *, xmin::text as row_version from app.work_connector_questions
               where connector_id=$1 and id=$2 and account_id=$3""",
            connector_id,
            body.id,
            uid,
        )
        record_key = f"{connector_id}:{body.id}:question"
        memory = body.delivery == "memory"
        if body.meeting_context is not None and (not memory or answer_mode == "standalone"):
            raise HTTPException(
                422, "Meeting context requires private delivery of a live question."
            )
        if (body.history or body.context_summary is not None) and (
            not memory or body.parent_id is None
        ):
            raise HTTPException(422, "Prior conversation requires a private follow-up question.")
        payload = body.question
        use_envelope = memory or interactive_approvals or answer_mode != "meeting"
        if use_envelope:
            envelope: dict[str, Any] = {
                "question": body.question,
                "history": [h.model_dump() for h in body.history],
            }
            # Preserve the serialized form of requests already in flight for idempotent retries.
            if body.context_summary is not None:
                envelope["context_summary"] = body.context_summary
            if interactive_approvals:
                envelope["accepts_approvals"] = True
            # Meeting is the historical default. An old client's retry has identical bytes.
            if answer_mode != "meeting":
                envelope["answer_mode"] = answer_mode
            if body.meeting_context is not None:
                envelope["meeting_context"] = body.meeting_context
            payload = json.dumps(envelope, ensure_ascii=False)
        if existing:
            revision = question_revision(existing) if watch else None
            if (existing["question_key_version"] == MEMORY_VERSION) != memory or (
                existing["question_envelope"] or memory
            ) != use_envelope:
                raise HTTPException(409, "this question ID is already in use")
            try:
                original = await unseal(
                    svc,
                    conn,
                    uid,
                    record_key,
                    existing["question_enc"],
                    existing["question_key_version"],
                )
            except DeliveryExpired:
                return {
                    "id": body.id,
                    **({"revision": revision} if revision is not None else {}),
                    "status": "expired",
                    "partial_answer": None,
                    "answer": None,
                    "error": None,
                }
            changed_options = any(
                getattr(body, field) != existing[field]
                for field in ("model", "effort")
                if field in body.model_fields_set
            )
            if (
                original != payload
                or changed_options
                or body.parent_id != existing["parent_id"]
                or (body.agent_id is not None and body.agent_id != existing["agent_id"])
            ):
                raise HTTPException(409, "this question ID is already in use")
            return await question_view(svc, conn, uid, existing, revision)
        await conn.execute(
            """delete from app.work_connector_questions where connector_id=$1
               and created_at < now() - interval '1 day'""",
            connector_id,
        )
        agent_id = None
        if connector["host_agents_digest"] is not None:
            description = await unseal(
                svc,
                conn,
                uid,
                str(connector_id),
                connector["description_enc"],
                connector["key_version"],
            )
            agent_id, provider = question_agent(json.loads(description), body.agent_id)
            inherits_defaults = agent_id == provider == connector["agent"]
            model = (
                connector["model"]
                if inherits_defaults and "model" not in body.model_fields_set
                else body.model
            )
            effort = (
                connector["effort"]
                if inherits_defaults and "effort" not in body.model_fields_set
                else body.effort
            )
            validate_options(provider, model, effort, supported=True)
        else:
            if body.agent_id is not None:
                raise HTTPException(409, "Enable agent switching on the project computer first.")
            model, effort = selected_options(body, connector)
        if body.parent_id is not None:
            supports_history = (
                agent_id is not None
                or connector["supports_model_settings"]
                or (connector["agent"] == "acp" and connector["supports_streaming"])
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
        encrypted, version = await seal(svc, conn, uid, record_key, payload, memory=memory)
        row = await conn.fetchrow(
            """insert into app.work_connector_questions
               (connector_id,account_id,id,question_enc,question_key_version,model,effort,parent_id,
                question_envelope,agent_id)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *, xmin::text as row_version""",
            connector_id,
            uid,
            body.id,
            encrypted,
            version,
            model,
            effort,
            body.parent_id,
            use_envelope,
            agent_id,
        )
        assert row is not None
        view = await question_view(svc, conn, uid, row, question_revision(row) if watch else None)
    await wake.notify(svc.valkey, wake.key(connector_id))
    return view


@router.get("/{connector_id}/questions/{question_id}")
async def get_question(
    connector_id: UUID,
    question_id: UUID,
    account: AccountDep,
    svc: SvcDep,
    response: Response,
    watch: bool = False,
    after: Annotated[str | None, Query(max_length=64)] = None,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"

    async def read(skip_revision: str | None = None) -> dict[str, Any] | None:
        async with svc.tx(account) as conn:
            row = await conn.fetchrow(
                """select q.*, q.xmin::text as row_version from app.work_connector_questions q
                   where connector_id=$1 and id=$2 and account_id=$3""",
                connector_id,
                question_id,
                account.user_id,
            )
            if row is None:
                raise HTTPException(404, "question not found")
            revision = question_revision(row) if watch else None
            if (
                revision is not None
                and revision == skip_revision
                and row["status"] in ("queued", "running")
                and row["expires_at"] > datetime.now(UTC)
            ):
                return None
            return await question_view(svc, conn, account.user_id, row, revision)

    snapshot = await read(after)
    if snapshot is not None:
        return snapshot
    # Authorize before touching the broker. Capturing its cursor before the
    # second DB read closes the gap between reading a snapshot and starting XREAD.
    channel = wake.key(connector_id, question_id)
    cursor = await wake.cursor(svc.valkey, channel)
    watching = False
    if cursor is not None:
        snapshot = await read(after)
        if snapshot is not None:
            return snapshot
        watching = await wake.wait(svc.valkey, channel, cursor)
    snapshot = await read()
    assert snapshot is not None
    if not watching:
        snapshot.pop("revision", None)
    return snapshot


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
        try:
            question = await unseal(
                svc, conn, uid, key + ":question", row["question_enc"], row["question_key_version"]
            )
            answer = await unseal(
                svc, conn, uid, key + ":result", row["result_enc"], row["result_key_version"]
            )
        except DeliveryExpired:
            continue
        if row["question_key_version"] == MEMORY_VERSION or row["question_envelope"]:
            question = json.loads(question)["question"]
        history.append({"question": question[:500], "answer": answer[:1500]})
    return history


@router.post("/{connector_id}/poll")
async def poll(
    connector_id: UUID,
    request: Request,
    svc: SvcDep,
    response: Response,
    authorization: Bearer = None,
    body: Capabilities | None = None,
    wait: bool = False,
    accepts_meeting_context: bool = False,
    extended_wait: bool = False,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    caps = body or Capabilities()
    channel = wake.key(connector_id)
    job, since, changed = await claim(
        svc, connector_id, authorization, caps, channel if wait else None, accepts_meeting_context
    )
    waited = False
    # Older hosts have a 12-second HTTP timeout. Opted-in hosts can keep one
    # request open across eight 3-second waits without holding a DB connection.
    waits = 8 if extended_wait else 1
    for attempt in range(waits):
        if job is not None or since is None:
            break
        waited = await wake.wait(svc.valkey, channel, since)
        if await request.is_disconnected():
            break
        # The wake may be missing for older writers or an expired lease. Keep
        # the original recheck interval and capture the next cursor under lock.
        listen_again = waited and attempt + 1 < waits
        job, since, changed = await claim(
            svc,
            connector_id,
            authorization,
            caps,
            channel if listen_again else None,
            accepts_meeting_context,
            check_in=False,
        )
    if changed is not None:
        await wake.notify(svc.valkey, wake.key(connector_id, changed))
    protocol = {"accepts_usage": True} if caps.supports_streaming else {}
    return {"job": job, **protocol, **({"wait_supported": waited} if wait else {})}


async def claim(
    svc: Services,
    connector_id: UUID,
    authorization: str | None,
    caps: Capabilities,
    channel: str | None,
    accepts_meeting_context: bool,
    *,
    check_in: bool = True,
) -> tuple[dict[str, Any] | None, str | None, UUID | None]:
    async with device_tx(svc, connector_id, authorization, check_in=check_in) as (conn, uid, agent):
        if check_in and caps.agents is not None:
            inventory = caps.inventory()
            digest = inventory_digest(bearer_token(authorization) or "", inventory)
            previous = await conn.fetchrow(
                "select description_enc,key_version from app.work_connectors "
                "where id=$1 and host_agents_digest is distinct from $2",
                connector_id,
                digest,
            )
            if previous:
                key = str(connector_id)
                description = json.loads(
                    await unseal(
                        svc, conn, uid, key, previous["description_enc"], previous["key_version"]
                    )
                )
                encrypted, version = await seal(
                    svc, conn, uid, key, json.dumps({**description, **inventory})
                )
                await conn.execute(
                    """update app.work_connectors set description_enc=$2,key_version=$3,
                       host_agents_digest=$4,rate_limits=null,rate_limits_observed_at=null
                       where id=$1""",
                    connector_id,
                    encrypted,
                    version,
                    digest,
                )
        supports_settings = caps.supports_model_settings and agent != "acp"
        supports_history = (
            caps.agents is not None
            or supports_settings
            or (agent == "acp" and caps.supports_streaming)
        )
        if check_in:
            await conn.execute(
                """update app.work_connectors set supports_model_settings=$2,supports_streaming=$3
                   where id=$1 and (supports_model_settings,supports_streaming)
                     is distinct from ($2,$3)""",
                connector_id,
                supports_settings,
                caps.supports_streaming,
            )
        if agent == "acp" and not caps.supports_streaming and caps.agents is None:
            return None, None, None
        # Only an authenticated device may block on this channel. Read the cursor before
        # looking for work under the same lock used by enqueue, closing the missed-wake race.
        since = await wake.cursor(svc.valkey, channel) if channel is not None else None
        lease = uuid4()
        row = await conn.fetchrow(
            """update app.work_connector_questions set status='running', lease_token=$2,
                     partial_enc=null, partial_key_version=null, usage=null,
                     approval_lease=null, approval_enc=null, approval_key_version=null,
                     approval_decision=null,
                     lease_until=least(expires_at, now() + interval '180 seconds')
               where connector_id=$1 and id=(
                   select id from app.work_connector_questions where connector_id=$1
                      and expires_at>now()
                      and ($3 or (model is null and effort is null)) and ($4 or parent_id is null)
                      and ($5 or agent_id is null)
                      and (status='queued' or (status='running' and lease_until<=now()))
                      and not exists(select 1 from app.work_connector_questions
                          where connector_id=$1 and status='running'
                            and lease_until>now() and expires_at>now())
                   order by created_at,id limit 1)
               returning id,question_enc,question_key_version,question_envelope,
                         model,effort,parent_id,agent_id""",
            connector_id,
            lease,
            supports_settings or caps.agents is not None,
            supports_history,
            caps.agents is not None,
        )
        if row is None:
            return None, since, None
        record_key = f"{connector_id}:{row['id']}:question"
        try:
            text = await unseal(
                svc, conn, uid, record_key, row["question_enc"], row["question_key_version"]
            )
        except DeliveryExpired:
            await conn.execute(
                "update app.work_connector_questions set expires_at=now()"
                " where connector_id=$1 and id=$2",
                connector_id,
                row["id"],
            )
            return None, None, row["id"]
        memory = row["question_key_version"] == MEMORY_VERSION
        envelope = json.loads(text) if memory or row["question_envelope"] else None
        if envelope and "meeting_context" in envelope and not accepts_meeting_context:
            # An old host would ignore the discussion and answer the bare question.
            encrypted, version = await seal(
                svc,
                conn,
                uid,
                f"{connector_id}:{row['id']}:result",
                "Update CoRuby on the project computer to use the meeting discussion, then retry.",
                memory=True,
            )
            await conn.execute(
                """update app.work_connector_questions
                   set status='failed',result_enc=$3,result_key_version=$4
                   where connector_id=$1 and id=$2""",
                connector_id,
                row["id"],
                encrypted,
                version,
            )
            return None, None, row["id"]
        job = {
            "id": row["id"],
            "question": envelope["question"] if envelope else text,
            **({"agent_id": row["agent_id"]} if row["agent_id"] is not None else {}),
            "lease_token": lease,
        }
        if envelope and envelope.get("accepts_approvals") is True:
            job["accepts_approvals"] = True
        if envelope and "answer_mode" in envelope:
            job["answer_mode"] = envelope["answer_mode"]
        if envelope and "meeting_context" in envelope:
            job["meeting_context"] = envelope["meeting_context"]
        if supports_history:
            job.update(
                model=row["model"],
                effort=row["effort"],
                history=envelope["history"]
                if memory and envelope
                else await question_history(svc, conn, uid, connector_id, row["parent_id"]),
            )
            if envelope and "context_summary" in envelope:
                job["context_summary"] = envelope["context_summary"]
        return job, None, row["id"]


async def approval_labels(svc: Services, conn: Conn, uid: UUID, row: asyncpg.Record) -> list[str]:
    key = f"{row['connector_id']}:{row['id']}:approval:{row['approval_ids'][-1]}"
    return json.loads(
        await unseal(svc, conn, uid, key, row["approval_enc"], row["approval_key_version"])
    )


async def live_approval_question(
    conn: Conn, connector_id: UUID, question_id: UUID, uid: UUID, lease: UUID | None = None
) -> asyncpg.Record:
    # Both callers already hold the enrollment lock. This orders each decision
    # against device progress, lease takeover, completion and connector revocation.
    row = await conn.fetchrow(
        """select connector_id,id,lease_token,question_key_version,question_enc,question_envelope,
                  approval_ids,approval_lease,approval_enc,approval_key_version,approval_decision
           from app.work_connector_questions
           where connector_id=$1 and id=$2 and account_id=$3 and status='running'
             and ($4::uuid is null or lease_token=$4)
             and least(lease_until,expires_at)>clock_timestamp()""",
        connector_id,
        question_id,
        uid,
        lease,
    )
    if row is None:
        raise HTTPException(409, "this question lease is no longer current")
    return row


@router.post("/{connector_id}/questions/{question_id}/approval")
async def request_approval(
    connector_id: UUID,
    question_id: UUID,
    body: ToolApproval,
    svc: SvcDep,
    response: Response,
    authorization: Bearer = None,
    wait: bool = False,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    channel = wake.key(connector_id, question_id)
    # Existing builtin approvals have two fields. A custom launch fingerprint is
    # private delivery metadata held under the same account and question key.
    identity = [body.server, body.tool]
    if body.grant_scope is not None:
        identity.append(body.grant_scope)

    async def inspect(*, subscribe: bool) -> tuple[str, bool, str | None]:
        async with device_tx(svc, connector_id, authorization) as (conn, uid, _):
            row = await live_approval_question(
                conn, connector_id, question_id, uid, body.lease_token
            )
            ids = row["approval_ids"]
            active = row["approval_lease"] == body.lease_token
            if body.approval_id in ids:
                if not active or ids[-1] != body.approval_id:
                    raise HTTPException(409, "this approval is no longer current")
                try:
                    labels = await approval_labels(svc, conn, uid, row)
                except DeliveryExpired as exc:
                    raise HTTPException(409, "this approval delivery has expired") from exc
                if labels != identity:
                    raise HTTPException(409, "this approval ID is already in use")
                decision = row["approval_decision"] or "pending"
                # Fetching private delivery or the account key can take time. Recheck
                # the lease after that I/O before releasing an affirmative decision.
                if decision == "allow":
                    await live_approval_question(
                        conn, connector_id, question_id, uid, body.lease_token
                    )
                # Capture the stream cursor under the same lock as the owner decision.
                since = (
                    await wake.cursor(svc.valkey, channel)
                    if subscribe and decision == "pending"
                    else None
                )
                return decision, False, since
            if active and row["approval_decision"] is None:
                raise HTTPException(409, "another approval is still pending")
            if len(ids) >= 64:
                raise HTTPException(409, "this question has reached its approval request limit")
            # Old meeting clients cannot present a challenge. The capability belongs to
            # this question's encrypted envelope and cannot be inferred from question text.
            supports_approvals = False
            if row["question_envelope"]:
                try:
                    payload = await unseal(
                        svc,
                        conn,
                        uid,
                        f"{connector_id}:{question_id}:question",
                        row["question_enc"],
                        row["question_key_version"],
                    )
                    supports_approvals = json.loads(payload).get("accepts_approvals") is True
                except DeliveryExpired as exc:
                    raise HTTPException(409, "this question delivery has expired") from exc
            if not supports_approvals:
                raise HTTPException(409, "this meeting client does not accept approval requests")
            key = f"{connector_id}:{question_id}:approval:{body.approval_id}"
            encrypted, version = await seal(
                svc,
                conn,
                uid,
                key,
                json.dumps(identity),
                memory=row["question_key_version"] == MEMORY_VERSION,
            )
            await conn.execute(
                """update app.work_connector_questions
                   set approval_ids=array_append(approval_ids,$3), approval_lease=$4,
                       approval_enc=$5,approval_key_version=$6,approval_decision=null
                   where connector_id=$1 and id=$2""",
                connector_id,
                question_id,
                body.approval_id,
                body.lease_token,
                encrypted,
                version,
            )
            return "pending", True, None

    decision, created, since = await inspect(subscribe=wait)
    if created:
        await wake.notify(svc.valkey, channel)
    elif since is not None:
        await wake.wait(svc.valkey, channel, since)
        decision, _, _ = await inspect(subscribe=False)
    return {"approval_id": body.approval_id, "decision": decision}


@router.post(
    "/{connector_id}/questions/{question_id}/approval/decision",
    dependencies=[Depends(require_link)],
)
async def decide_approval(
    connector_id: UUID,
    question_id: UUID,
    body: ApprovalDecision,
    account: AccountDep,
    svc: SvcDep,
    response: Response,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        await locked_connector(conn, connector_id, account.user_id)
        row = await live_approval_question(conn, connector_id, question_id, account.user_id)
        if (
            row["approval_lease"] != row["lease_token"]
            or row["approval_ids"][-1] != body.approval_id
        ):
            raise HTTPException(409, "this approval is no longer current")
        previous = row["approval_decision"]
        if previous is not None and previous != body.decision:
            raise HTTPException(409, "this approval already has a different decision")
        if previous is None:
            changed = await conn.fetchval(
                """update app.work_connector_questions set approval_decision=$3
                   where connector_id=$1 and id=$2
                     and least(lease_until,expires_at)>clock_timestamp() returning true""",
                connector_id,
                question_id,
                body.decision,
            )
            if not changed:
                raise HTTPException(409, "this question lease is no longer current")
    if previous is None:
        await wake.notify(svc.valkey, wake.key(connector_id, question_id))
    return {"approval_id": body.approval_id, "decision": body.decision}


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
               where id=$1 and host_agents_digest is null""",
            connector_id,
            windows,
        )


@router.post("/{connector_id}/questions/{question_id}/progress", status_code=204)
async def progress(
    connector_id: UUID, question_id: UUID, body: Progress, svc: SvcDep, authorization: Bearer = None
) -> Response:
    async with device_tx(svc, connector_id, authorization) as (conn, uid, _):
        row = await conn.fetchrow(
            """select partial_enc, partial_key_version, question_key_version, usage
                 from app.work_connector_questions
               where connector_id=$1 and id=$2 and status='running' and lease_token=$3
                 and least(lease_until,expires_at)>now()""",
            connector_id,
            question_id,
            body.lease_token,
        )
        if row is None:
            raise HTTPException(409, "this question lease is no longer current")
        partial = body.partial_answer
        previous = None
        if partial is not None:
            key = f"{connector_id}:{question_id}:partial"
            if row["partial_enc"] is not None:
                try:
                    previous = await unseal(
                        svc, conn, uid, key, row["partial_enc"], row["partial_key_version"]
                    )
                except DeliveryExpired:
                    previous = ""
                if partial != previous and previous.startswith(partial):
                    return Response(status_code=204)
                if not partial.startswith(previous):
                    raise HTTPException(409, "partial answer must extend the previous text")
            if partial != previous:
                encrypted, version = await seal(
                    svc,
                    conn,
                    uid,
                    key,
                    partial,
                    memory=row["question_key_version"] == MEMORY_VERSION,
                )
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
    if partial is not None and row["partial_key_version"] == MEMORY_VERSION and partial != previous:
        await private_store(svc).retire(row["partial_enc"])
    await wake.notify(svc.valkey, wake.key(connector_id, question_id))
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
            """select status, result_enc, result_key_version, question_key_version, usage,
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
            try:
                previous = await unseal(
                    svc, conn, uid, record_key, row["result_enc"], row["result_key_version"]
                )
            except DeliveryExpired as exc:
                raise HTTPException(409, "this question delivery has expired") from exc
            if row["status"] != status or previous != text:
                raise HTTPException(409, "a different result was already recorded")
            if body.usage is not None:
                saved: dict[str, Any] = row["usage"] or {}
                if any(
                    saved.get(k) != v for k, v in body.usage.model_dump(exclude_none=True).items()
                ):
                    raise HTTPException(409, "different usage was already recorded for this result")
        elif row["current"]:
            encrypted, version = await seal(
                svc,
                conn,
                uid,
                record_key,
                text,
                memory=row["question_key_version"] == MEMORY_VERSION,
            )
            await conn.execute(
                """update app.work_connector_questions
                   set status=$3, result_enc=$4, result_key_version=$5,
                       partial_enc=null,partial_key_version=null,
                       approval_lease=null,approval_enc=null,approval_key_version=null,
                       approval_decision=null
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
    await wake.notify(svc.valkey, wake.key(connector_id, question_id))
    return Response(status_code=204)
