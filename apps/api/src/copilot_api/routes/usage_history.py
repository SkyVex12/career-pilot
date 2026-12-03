"""The authenticated payer's recorded changes to its minute balance."""

import base64
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import AwareDatetime, BaseModel

from copilot_api.deps import AccountDep, SvcDep
from copilot_core.auth import Principal

router = APIRouter()


class HistoryPosition(BaseModel):
    id: UUID
    kind: Literal["live_usage", "allocation"]
    occurred_at: AwareDatetime


class HistoryCursor(HistoryPosition):
    account_id: UUID


class HistoryEntry(HistoryPosition):
    delta_seconds: float
    mode: Literal["interview", "meeting", "standup"] | None


class HistoryPage(BaseModel):
    items: list[HistoryEntry]
    next_cursor: str | None


# Look up the first accepted checkpoint, which has an immutable date even if a
# later event fills a gap. Sum only each page's disjoint, confirmed ranges, exactly
# as /usage/totals does. The optional content join runs under workspace/privacy RLS.
HISTORY_SQL = """
    with activity as (
      select s.session_id as id, 'live_usage'::text as kind, first.started_at as occurred_at,
             s.workspace_id, s.covered, null::integer as delta_minutes
        from app.live_usage_sessions s
        cross join lateral (
          select e.started_at from app.live_usage_events e
           where e.session_id=s.session_id and e.payer_account_id=$1 and e.recorded_microseconds>0
           order by e.recorded_at,e.event_id limit 1
        ) first
        where s.payer_account_id=$1
      union all
      select a.id,'allocation',a.occurred_at,null,null,a.delta_minutes
        from app.minute_allocation_changes a where a.account_id=$1
    ), page as materialized (
      select * from activity
       where $2::timestamptz is null or (occurred_at,id,kind)<($2,$3::uuid,$4::text)
       order by occurred_at desc,id desc,kind desc limit $5
    )
    select p.id,p.kind,p.occurred_at,s.mode,
           case when p.workspace_id<>$1 and app.has_workspace_access(p.workspace_id)
                then p.workspace_id end as other_workspace,
           case when p.kind='allocation' then p.delta_minutes::numeric*60
                else -(select sum(extract(epoch from upper(r)-lower(r))) from unnest(p.covered) r)
           end as delta_seconds
      from page p
      left join app.sessions s on s.id=p.id and s.user_id=p.workspace_id
       and (s.private_context_account_id is null or s.private_context_account_id=$1)
      order by p.occurred_at desc,p.id desc,p.kind desc
"""


@router.get("/usage/history")
async def usage_history(
    svc: SvcDep,
    account: AccountDep,
    response: Response,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    cursor: Annotated[str | None, Query(max_length=1024)] = None,
    account_id: UUID | None = None,
) -> HistoryPage:
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Authorization"
    if account_id is not None and account_id != account.user_id:
        raise HTTPException(409, "account changed")

    position = None
    if cursor is not None:
        try:
            raw = base64.b64decode(cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True)
            position = HistoryCursor.model_validate_json(raw)
            if position.account_id != account.user_id:
                raise ValueError("foreign cursor")
        except ValueError as error:
            raise HTTPException(422, "invalid time history cursor") from error

    async with svc.tx(account) as conn:
        rows = await conn.fetch(
            HISTORY_SQL,
            account.user_id,
            position.occurred_at if position else None,
            position.id if position else None,
            position.kind if position else None,
            limit + 1,
        )
    items = [HistoryEntry.model_validate(dict(row)) for row in rows[:limit]]
    # The payer owns the time across workspaces. Content has narrower RLS: read
    # modes only from visible workspaces on this page under the actual payer's
    # membership, which the session policy checks again at the time of the read.
    grouped: dict[UUID, dict[UUID, HistoryEntry]] = {}
    for row, entry in zip(rows, items, strict=False):
        if workspace := row["other_workspace"]:
            grouped.setdefault(workspace, {})[entry.id] = entry
    for workspace, entries in grouped.items():
        async with svc.tx(Principal(workspace, "", account.expires_at)) as conn:
            modes = await conn.fetch(
                "select id,mode from app.sessions where id=any($1::uuid[]) and user_id=$2"
                " and (private_context_account_id is null or private_context_account_id=$3)",
                list(entries),
                workspace,
                account.user_id,
            )
        for row in modes:
            entries[row["id"]].mode = row["mode"]
    next_cursor = None
    if len(rows) > limit:
        last = items[-1]
        next_position = HistoryCursor(
            account_id=account.user_id, occurred_at=last.occurred_at, kind=last.kind, id=last.id
        )
        encoded = base64.urlsafe_b64encode(next_position.model_dump_json().encode())
        next_cursor = encoded.rstrip(b"=").decode()
    return HistoryPage(items=items, next_cursor=next_cursor)
