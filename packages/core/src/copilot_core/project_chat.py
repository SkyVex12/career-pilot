"""Encrypted, account-owned meeting evidence shared by the API and post-call worker."""

import base64
import json
from typing import Any
from uuid import UUID

from copilot_core.crypto import UserCrypto
from copilot_core.db import Conn

TABLE = "project_chat_archive"


def turn_key(workspace: UUID, session: UUID, connector: UUID, turn: UUID) -> str:
    return f"{workspace}:{session}:{connector}:{turn}"


async def read_turn(crypto: UserCrypto, conn: Conn, row: Any) -> dict[str, Any]:
    key = turn_key(row["workspace_id"], row["session_id"], row["connector_id"], row["turn_id"])
    raw = await crypto.decrypt(
        conn, row["account_id"], TABLE, key, row["snapshot_enc"], row["key_version"]
    )
    return json.loads(raw)


async def seal_proposal(
    crypto: UserCrypto, conn: Conn, account: UUID, proposal: UUID, payload: dict[str, Any]
) -> dict[str, Any]:
    encrypted, version = await crypto.encrypt(
        conn, account, TABLE + ":proposal", str(proposal), json.dumps(payload)
    )
    return {"sealed": base64.b64encode(encrypted).decode(), "version": version}


async def proposal_payload(crypto: UserCrypto, conn: Conn, row: Any) -> dict[str, Any]:
    payload = json.loads(row["payload"]) if isinstance(row["payload"], str) else row["payload"]
    source = json.loads(row["source"]) if isinstance(row["source"], str) else row["source"]
    if source.get("type") != "project_chat":
        return dict(payload)
    raw = await crypto.decrypt(
        conn,
        UUID(source["account"]),
        TABLE + ":proposal",
        str(row["id"]),
        base64.b64decode(payload["sealed"]),
        payload["version"],
    )
    return json.loads(raw)


async def ended_meeting(conn: Conn, workspace: UUID, account: UUID, session: UUID) -> Any:
    return await conn.fetchrow(
        """select s.id,s.employer_id,s.store_transcript from app.sessions s
           where s.id=$1 and s.user_id=$2 and s.mode in ('meeting','standup')
             and s.employer_id is not null and s.ended_at is not null
             and s.project_evidence_allowed is true
             and s.private_context_account_id is null and app.has_workspace_write(s.user_id)
             and (s.created_by_account_id=$3
                  or (s.created_by_account_id is null and s.user_id=$3))""",
        session,
        workspace,
        account,
    )
