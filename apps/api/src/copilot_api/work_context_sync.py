"""Synchronize the ordinary fact and document records for an explicitly selected company."""

import hashlib
import json
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import date
from typing import Annotated, Any, Literal, cast
from uuid import UUID

from pydantic import Field, HttpUrl, StringConstraints, model_validator

from copilot_api.data_cache import resource_revision
from copilot_api.deps import Services
from copilot_api.routes import employers
from copilot_core import profiles, workplace
from copilot_core.auth import Principal
from copilot_core.db import Conn, actor_account, user_tx
from copilot_core.ids import uuid7
from copilot_core.personal_ai import ContextError, StrictModel


class ListWorkContextTargets(StrictModel):
    profile_id: UUID | None = Field(
        default=None,
        description="List companies for this profile. Defaults to your current personal profile.",
    )
    after_employer_id: UUID | None = None
    limit: int = Field(default=25, ge=1, le=50)


class GetWorkContext(StrictModel):
    profile_id: UUID
    employer_id: UUID
    after_fact_id: UUID | None = None
    after_document_id: UUID | None = None
    limit: int = Field(default=25, ge=1, le=50)


Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
Summary = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]
Words = Annotated[list[Title], Field(max_length=24)]
FactState = Literal["done", "in_progress", "planned", "blocked", "open", "dropped"]


FACT_STATES = {
    "work_item": ("done", "in_progress", "planned", "blocked"),
    "commitment": ("open", "done", "dropped"),
}
STATE_GUIDANCE = (
    "Work items accept done, in_progress, planned or blocked. Commitments accept open, done "
    "or dropped. For project status and other kinds, update the summary."
)


class WorkFactDetails(StrictModel):
    """Editable company memory fields. Omit a field to preserve it, or send null to clear it."""

    external_id: Title | None = None
    project: Title | None = None
    role: Title | None = None
    due_date: date | None = None
    stack: Words | None = None
    talks_to: Words | None = None
    why: Summary | None = None
    alternatives: Words | None = None
    tradeoff: Summary | None = None
    steps: Words | None = None


class WorkFactSource(StrictModel):
    provenance: Literal["sourced", "user_report", "inference"]
    label: Title = Field(
        description="Name the evidence, conversation, or user report for this change."
    )
    url: HttpUrl | None = None
    source_date: date | None = None


class CreateWorkFact(StrictModel):
    operation: Literal["create"]
    kind: str = Field(
        description="Choose one of supported_fact_kinds returned by get_work_context."
    )
    title: Title
    summary: Summary
    state: FactState | None = Field(default=None, description=STATE_GUIDANCE)
    valid_from: date | None = None
    details: WorkFactDetails | None = None
    source: WorkFactSource


class UpdateWorkFact(StrictModel):
    operation: Literal["update"]
    fact_id: UUID
    expected_revision: int = Field(ge=0)
    title: Title | None = None
    summary: Summary | None = None
    state: FactState | None = Field(default=None, description=STATE_GUIDANCE)
    valid_from: date | None = Field(
        default=None, description="Effective day of this updated work fact."
    )
    details: WorkFactDetails | None = None
    source: WorkFactSource


class SyncWorkFacts(StrictModel):
    profile_id: UUID
    employer_id: UUID
    idempotency_key: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
    ]
    changes: list[Annotated[CreateWorkFact | UpdateWorkFact, Field(discriminator="operation")]] = (
        Field(min_length=1, max_length=30)
    )

    @model_validator(mode="after")
    def validate_changes(self) -> "SyncWorkFacts":
        seen: set[UUID] = set()
        for change in self.changes:
            if isinstance(change, CreateWorkFact):
                if change.kind not in workplace.WORKPLACE_KINDS:
                    kinds = ", ".join(workplace.WORKPLACE_KINDS)
                    raise ValueError(f"Unsupported fact kind. Choose one of {kinds}")
                continue
            if change.fact_id in seen:
                raise ValueError("Each existing fact may be updated only once per sync")
            detail_update = change.details is not None and bool(change.details.model_fields_set)
            if not (
                change.title or change.summary or change.state or change.valid_from or detail_update
            ):
                raise ValueError("A fact update requires changed fields")
            seen.add(change.fact_id)
        return self


@asynccontextmanager
async def work_target(
    svc: Services, account: Principal, profile_id: UUID, employer_id: UUID, *, write: bool = False
) -> AsyncGenerator[tuple[Conn, Principal]]:
    profile = Principal(profile_id, account.display_name, account.expires_at)
    actor = actor_account.set(account.user_id)
    try:
        async with user_tx(svc.pool, profile_id, actor_account_id=account.user_id) as conn:
            if not await conn.fetchval("select app.has_workspace_access($1)", profile_id):
                raise ContextError(404, "Work profile is unavailable")
            if write and not await conn.fetchval("select app.has_workspace_write($1)", profile_id):
                raise ContextError(
                    403, "Writing work context requires editor access to the selected profile"
                )
            lock = " for no key update" if write else ""
            if not await conn.fetchval(
                "select 1 from app.employers where id=$1 and user_id=$2" + lock,
                employer_id,
                profile_id,
            ):
                raise ContextError(404, "Company is unavailable in the selected profile")
            yield conn, profile
    finally:
        actor_account.reset(actor)


def _json_hash(value: object) -> str:
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


async def replay_sync(
    conn: Conn,
    account_id: UUID,
    profile_id: UUID,
    employer_id: UUID,
    operation: str,
    idempotency_key: str,
    payload: dict[str, Any],
) -> dict[str, Any] | None:
    # work_target(write=True) holds the company lock throughout this write and receipt.
    if not idempotency_key.strip() or "\x00" in idempotency_key:
        raise ContextError(422, "A nonblank text idempotency key is required")
    row = await conn.fetchrow(
        "select input_hash,result from app.work_context_sync_receipts where account_id=$1 "
        "and user_id=$2 and employer_id=$3 and operation=$4 and idempotency_key=$5",
        account_id,
        profile_id,
        employer_id,
        operation,
        idempotency_key,
    )
    if row is None:
        return None
    if row["input_hash"] != _json_hash(payload):
        raise ContextError(409, "This idempotency key was already used for different content")
    return cast(dict[str, Any], row["result"])


async def record_sync(
    conn: Conn,
    account_id: UUID,
    profile_id: UUID,
    employer_id: UUID,
    operation: str,
    idempotency_key: str,
    payload: dict[str, Any],
    result: dict[str, Any],
) -> None:
    await conn.execute(
        "insert into app.work_context_sync_receipts "
        "(account_id,user_id,employer_id,operation,idempotency_key,input_hash,result) "
        "values($1,$2,$3,$4,$5,$6,$7::jsonb)",
        account_id,
        profile_id,
        employer_id,
        operation,
        idempotency_key,
        _json_hash(payload),
        result,
    )


async def list_work_context_targets(
    svc: Services, account: Principal, arguments: ListWorkContextTargets
) -> dict[str, Any]:
    async with user_tx(svc.pool, account.user_id, actor_account_id=account.user_id) as conn:
        rows = await conn.fetch(
            "select id,name,app.has_workspace_write(id) as can_write "
            "from app.account_workspaces() order by name,id"
        )
    allowed = {row["id"]: row for row in rows}
    selected = arguments.profile_id
    if selected is None:
        try:
            selected = (await profiles.me_of(svc.pool, account)).user_id
        except profiles.ProfileError as exc:
            raise ContextError(404, "Work profile is unavailable") from exc
    if selected not in allowed:
        raise ContextError(404, "Work profile is unavailable")
    async with user_tx(svc.pool, selected, actor_account_id=account.user_id) as conn:
        companies = await conn.fetch(
            "select id,name,title,team,status from app.employers where user_id=$1 "
            "and ($2::uuid is null or id>$2) order by id limit $3",
            selected,
            arguments.after_employer_id,
            arguments.limit + 1,
        )
    page = companies[: arguments.limit]
    return {
        "profiles": [
            {"profile_id": str(row["id"]), "name": row["name"], "can_write": row["can_write"]}
            for row in allowed.values()
        ],
        "selected_profile_id": str(selected),
        "targets": [
            {
                "profile_id": str(selected),
                "employer_id": str(row["id"]),
                "name": row["name"],
                "title": row["title"],
                "team": row["team"],
                "status": row["status"],
            }
            for row in page
        ],
        "next_employer_id": str(page[-1]["id"]) if len(companies) > len(page) else None,
    }


_FACT_REVISION = (
    "coalesce((select revision from app.data_changes dc where dc.user_id=n.user_id "
    "and dc.domain='work' and dc.resource='memory_nodes' and dc.resource_id=n.id::text),0)"
)


def _fact(row: Any) -> dict[str, Any]:
    body = workplace.body_of(row)
    return {
        "id": str(row["id"]),
        "revision": row["revision"],
        "kind": row["kind"],
        "title": row["title"],
        "summary": row["summary"],
        "details": {k: v for k, v in body.items() if k in WorkFactDetails.model_fields},
        "state": body.get("state"),
        "source": row["source"],
        "last_sync_source": body.get("last_sync_source"),
        "evidence": body.get("evidence"),
        "valid_from": row["valid_from"].isoformat() if row["valid_from"] else None,
    }


async def get_work_context(
    svc: Services, account: Principal, arguments: GetWorkContext
) -> dict[str, Any]:
    from copilot_api.work_context_documents import list_work_documents

    async with work_target(svc, account, arguments.profile_id, arguments.employer_id) as (
        conn,
        profile,
    ):
        company = await conn.fetchval(
            "select name from app.employers where id=$1", arguments.employer_id
        )
        rows = await conn.fetch(
            f"select {employers.NODE_COLUMNS}, {_FACT_REVISION} as revision "
            "from app.memory_nodes n where n.user_id=$1 and n.employer_id=$2 "
            "and n.domain='workplace' and n.status='active' "
            "and ($3::uuid is null or n.id>$3) order by n.id limit $4",
            profile.user_id,
            arguments.employer_id,
            arguments.after_fact_id,
            arguments.limit + 1,
        )
        documents = await list_work_documents(
            svc,
            conn,
            profile,
            arguments.employer_id,
            arguments.limit + 1,
            arguments.after_document_id,
        )
    facts = [_fact(row) for row in rows[: arguments.limit]]
    page = documents[: arguments.limit]
    return {
        "profile_id": str(profile.user_id),
        "employer_id": str(arguments.employer_id),
        "company": company,
        "facts": facts,
        "documents": page,
        "supported_fact_kinds": list(workplace.WORKPLACE_KINDS),
        "supported_fact_states": FACT_STATES,
        "next_fact_id": facts[-1]["id"] if len(rows) > len(facts) else None,
        "next_document_id": page[-1]["id"] if len(documents) > len(page) else None,
    }


def _fact_body(kind: str, change: CreateWorkFact | UpdateWorkFact) -> dict[str, Any]:
    body = change.details.model_dump(mode="json", exclude_unset=True) if change.details else {}
    if change.state is not None:
        if change.state not in FACT_STATES.get(kind, ()):
            raise ContextError(
                422, f"Invalid state for {kind}. Use {FACT_STATES.get(kind, ())} or omit state"
            )
        body["state"] = change.state
        if kind == "commitment":
            body["closed_by"] = None
    return body


async def sync_work_facts(
    svc: Services, account: Principal, arguments: SyncWorkFacts
) -> dict[str, Any]:
    profile_id, employer_id = arguments.profile_id, arguments.employer_id
    # A missing detail preserves its value; explicit null clears it.
    payload = arguments.model_dump(mode="json", exclude_unset=True)
    async with work_target(svc, account, profile_id, employer_id, write=True) as (conn, profile):
        receipt = (
            account.user_id,
            profile_id,
            employer_id,
            "sync_work_facts",
            arguments.idempotency_key,
        )
        prior = await replay_sync(conn, *receipt, payload)
        if prior is not None:
            return prior
        # Lock all update targets before changing any row or its revision counter.
        requested = [c.fact_id for c in arguments.changes if isinstance(c, UpdateWorkFact)]
        rows = await conn.fetch(
            f"select {employers.NODE_COLUMNS} from app.memory_nodes where user_id=$1 "
            "and employer_id=$2 and domain='workplace' and status='active' "
            "and id=any($3::uuid[]) order by id for update",
            profile_id,
            employer_id,
            requested,
        )
        existing = {row["id"]: row for row in rows}
        changed: list[dict[str, Any]] = []
        for change in arguments.changes:
            attribution = change.source.model_dump(mode="json", exclude_none=True)
            if isinstance(change, CreateWorkFact):
                node_id = uuid7()
                body = {**_fact_body(change.kind, change), "edited": True}
                await conn.execute(
                    "insert into app.memory_nodes (id,user_id,employer_id,kind,domain,title,"
                    "summary,body,source,valid_from) "
                    "values ($1,$2,$3,$4,'workplace',$5,$6,$7,$8,$9)",
                    node_id,
                    profile_id,
                    employer_id,
                    change.kind,
                    change.title,
                    change.summary,
                    body,
                    {"type": "mcp", **attribution},
                    change.valid_from,
                )
            else:
                node_id = change.fact_id
                row = existing.get(node_id)
                if row is None:
                    raise ContextError(404, "Fact is unavailable in the selected company")
                before = await resource_revision(
                    conn, profile_id, "work", "memory_nodes", str(node_id)
                )
                if before != change.expected_revision:
                    raise ContextError(
                        409, f"Fact {node_id} changed. Read its current revision before syncing."
                    )
                body = {**_fact_body(row["kind"], change), "last_sync_source": attribution}
                patch = employers.NodePatch(title=change.title, summary=change.summary, body=body)
                await employers.edit_memory_node(
                    conn, node_id, row, patch, valid_from=change.valid_from
                )
            current = await resource_revision(
                conn, profile_id, "work", "memory_nodes", str(node_id)
            )
            changed.append({"id": str(node_id), "operation": change.operation, "revision": current})
        await employers.refresh_work_memory(svc, conn, profile, employer_id)
        result = {"profile_id": str(profile_id), "employer_id": str(employer_id), "facts": changed}
        await record_sync(conn, *receipt, payload, result)
    return result
