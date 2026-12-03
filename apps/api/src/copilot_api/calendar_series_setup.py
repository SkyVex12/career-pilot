"""Resolve account-private call setup across individual occurrences and recurring series."""

import json
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

from copilot_api.deps import Services
from copilot_core.calendars import occurrence_series_start
from copilot_core.db import Conn
from copilot_core.ids import uuid7

type SeriesScope = Literal["following", "series"]
type SetupScope = Literal["occurrence", "following", "series"]
type Target = dict[str, Any] | None
SERIES_AAD = "calendar_meeting_context:series"


@dataclass(frozen=True)
class SeriesRule:
    target: Target
    scope: SeriesScope
    revision: int


type SeriesRules = dict[tuple[str, str], SeriesRule]


def call_context(saved: dict[str, Any]) -> Target:
    if "call_context" in saved:
        return saved["call_context"]
    # Earlier clients explicitly saved an interview application in this field.
    if saved.get("application_id"):
        return {"mode": "interview", "application_id": saved["application_id"]}
    return None


async def next_setup_revision(conn: Conn) -> int:
    return int(await conn.fetchval("select nextval('app.calendar_setup_revision_seq')"))


async def load_series_rules(
    svc: Services,
    conn: Conn,
    account_id: UUID,
    connection_id: UUID,
    profile_id: UUID,
    events: Sequence[dict[str, Any]],
) -> SeriesRules:
    recurring = [event for event in events if event.get("series_id")]
    if not recurring:
        return {}
    # Match just the applicable rule for each instance. Group by rule so a long
    # series decrypts the shared setup once, regardless of the number of events.
    rows = await conn.fetch(
        """
        select r.*, chosen.instances
        from app.calendar_series_setup r join (
            select applicable.id, array_agg(e.instance_id) as instances
            from unnest($2::text[], $3::text[], $4::text[], $5::timestamptz[])
              as e(calendar_id, series_id, instance_id, original_start)
            cross join lateral (
                select s.id from app.calendar_series_setup s
                where s.connection_id=$1 and s.profile_id=$6
                  and s.calendar_id=e.calendar_id and s.series_id=e.series_id
                  and (s.effective_from is null or s.effective_from <= e.original_start)
                order by s.effective_from desc nulls last limit 1
            ) applicable
            group by applicable.id
        ) chosen on chosen.id=r.id
        """,
        connection_id,
        [e["calendar_id"] for e in recurring],
        [e["series_id"] for e in recurring],
        [e["instance_id"] for e in recurring],
        [occurrence_series_start(e) for e in recurring],
        profile_id,
    )
    rules: SeriesRules = {}
    for row in rows:
        payload = await svc.crypto.decrypt(
            conn,
            account_id,
            SERIES_AAD,
            str(row["id"]),
            bytes(row["context_enc"]),
            row["key_version"],
        )
        rule = SeriesRule(
            json.loads(payload),
            "series" if row["effective_from"] is None else "following",
            row["setup_revision"],
        )
        for instance_id in row["instances"]:
            rules[(row["calendar_id"], instance_id)] = rule
    return rules


def effective_call_context(
    event: dict[str, Any], saved: dict[str, Any], occurrence_revision: int, rules: SeriesRules
) -> tuple[Target, SetupScope | None]:
    rule = rules.get((event["calendar_id"], event["instance_id"]))
    local = call_context(saved)
    # An explicit null is a removal. A record containing only notes can still inherit.
    has_local = local is not None or "call_context" in saved
    if rule and (not has_local or occurrence_revision <= rule.revision):
        return rule.target, rule.scope if rule.target is not None else None
    return local, "occurrence" if local is not None else None


async def save_series_rule(
    svc: Services,
    conn: Conn,
    account_id: UUID,
    connection_id: UUID,
    profile_id: UUID,
    event: dict[str, Any],
    scope: SeriesScope,
    target: Target,
) -> None:
    """Replace matching rules inside the transaction holding the connection write lock."""
    boundary = occurrence_series_start(event) if scope == "following" else None
    await conn.execute(
        "delete from app.calendar_series_setup where connection_id=$1 and calendar_id=$2"
        " and series_id=$3 and ($4::timestamptz is null or effective_from >= $4) and profile_id=$5",
        connection_id,
        event["calendar_id"],
        event["series_id"],
        boundary,
        profile_id,
    )
    rule_id = uuid7()
    sealed, version = await svc.crypto.encrypt(
        conn, account_id, SERIES_AAD, str(rule_id), json.dumps(target)
    )
    await conn.execute(
        "insert into app.calendar_series_setup"
        " (id,account_id,connection_id,profile_id,calendar_id,series_id,"
        "effective_from,context_enc,key_version)"
        " values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        rule_id,
        account_id,
        connection_id,
        profile_id,
        event["calendar_id"],
        event["series_id"],
        boundary,
        sealed,
        version,
    )
