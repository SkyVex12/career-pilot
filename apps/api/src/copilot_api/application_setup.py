"""Actor-private, deliberate selections for real interview setup."""

import json
import logging
from typing import Any
from uuid import UUID

from copilot_api.calendar_series_setup import SERIES_AAD, call_context
from copilot_api.deps import Services
from copilot_core.db import Conn

logger = logging.getLogger(__name__)


async def select_for_real_setup(
    conn: Conn, workspace: UUID, account: UUID, application: UUID
) -> None:
    """An explicit selection belongs to this actor in this workspace."""
    await conn.execute(
        "insert into app.application_setup_selections(application_id,workspace_id,account_id)"
        " values($1,$2,$3) on conflict do nothing",
        application,
        workspace,
        account,
    )


async def select_calendar_target(
    conn: Conn, workspace: UUID, account: UUID, target: dict[str, Any] | None
) -> None:
    if target and target.get("mode") == "interview" and target.get("application_id"):
        await select_for_real_setup(conn, workspace, account, UUID(str(target["application_id"])))


async def recover_calendar_selections(
    svc: Services, conn: Conn, workspace: UUID, account: UUID
) -> None:
    """Recover only this login's old encrypted selections, in bounded, resumable batches."""
    budget = 16
    for table, id_column, aad in (
        ("calendar_meeting_context", "id", "calendar_meeting_context"),
        ("calendar_series_setup", "id", SERIES_AAD),
        ("calendar_appointment_setups", "appointment_id", "calendar_appointment_setups"),
    ):
        rows = await conn.fetch(
            f"select {id_column} as id,context_enc,key_version from app.{table}"
            " where account_id=$1 and profile_id=$2 and setup_recovery_after<'infinity'"
            " and setup_recovery_after<=now() order by setup_recovery_after limit $3 for update"
            " skip locked",
            account,
            workspace,
            budget,
        )
        for row in rows:
            retry = False
            try:
                async with conn.transaction():
                    record = str(row["id"]) if id_column == "id" else f"{row['id']}:{workspace}"
                    value = json.loads(
                        await svc.crypto.decrypt(
                            conn, account, aad, record, row["context_enc"], row["key_version"]
                        )
                    )
                    target = call_context(value) if table == "calendar_meeting_context" else value
                    if (
                        target
                        and target.get("mode") == "interview"
                        and target.get("application_id")
                    ):
                        role = UUID(target["application_id"])
                        if await conn.fetchval(
                            "select 1 from app.applications where user_id=$1 and id=$2",
                            workspace,
                            role,
                        ):
                            await select_for_real_setup(conn, workspace, account, role)
            except Exception:
                # A missing key cannot prevent ordinary Tracker or Session catalog access.
                logger.warning("Deferred historical calendar setup recovery for %s", table)
                retry = True
            await conn.execute(
                f"update app.{table} set setup_recovery_after=case when $4 then now()+interval"
                " '1 hour' else 'infinity' end"
                f" where account_id=$1 and profile_id=$2 and {id_column}=$3",
                account,
                workspace,
                row["id"],
                retry,
            )
        budget -= len(rows)
        if budget == 0:
            break
