"""Private, per-occurrence invitation material made available to a calendar call."""

import json
from typing import Any
from uuid import UUID

from copilot_core.crypto import UserCrypto
from copilot_core.db import Conn

TABLE = "calendar_event_materials"
INVITATION_CHARS = 6000
FILE_CHARS = 6000
MAX_IMPORTED_FILES = 4


async def material_sync_enabled(conn: Conn, account_id: UUID, *, lock: bool = False) -> bool:
    """Only the signed-in account can enable invitation use for its workspaces."""
    return bool(
        await conn.fetchval(
            "select coalesce(settings->'sync_invitation_materials', 'true'::jsonb) = 'true'::jsonb"
            " from app.accounts where id=$1" + (" for share" if lock else ""),
            account_id,
        )
    )


def file_access_granted(provider: str, tokens: dict[str, Any]) -> bool:
    return tokens.get("event_files_granted") is True or (
        provider == "outlook" and tokens.get("event_details_granted") is True
    )


def render_material_context(snapshot: dict[str, Any]) -> str:
    parts: list[str] = []
    if invitation := snapshot.get("invitation"):
        parts.append("Calendar invitation\n" + invitation[:INVITATION_CHARS])
    imported = [file for file in snapshot.get("attachments", []) if file.get("text")]
    for file in imported[:MAX_IMPORTED_FILES]:
        parts.append(f"Invitation attachment: {file['name']}\n{file['text'][:FILE_CHARS]}")
    return "\n\n".join(parts)


async def read_calendar_material_context(
    conn: Conn, crypto: UserCrypto, account_id: UUID, profile_id: UUID, material_id: UUID
) -> str | None:
    if not await material_sync_enabled(conn, account_id, lock=True):
        return None
    row = await conn.fetchrow(
        "select m.content_enc,m.key_version,m.calendar_id,m.instance_id,c.id as connection_id,"
        "c.provider,c.cache_enc,c.cache_key_version,c.token_enc,c.token_key_version"
        " from app.calendar_event_materials m"
        " join app.calendar_connections c on c.id=m.connection_id and c.user_id=m.account_id"
        " where m.id=$1 and m.account_id=$2 and m.profile_id=$3 and m.content_enc is not null"
        " and app.has_workspace_access(m.profile_id) and c.status='active'"
        " and m.calendar_id=any(c.selected_calendars) for share of c",
        material_id,
        account_id,
        profile_id,
    )
    if row is None or row["cache_enc"] is None or row["token_enc"] is None:
        return None
    cache = json.loads(
        await crypto.decrypt(
            conn,
            account_id,
            "calendar_connections:cache",
            str(row["connection_id"]),
            bytes(row["cache_enc"]),
            row["cache_key_version"],
        )
    )
    if not any(
        event["calendar_id"] == row["calendar_id"] and event["instance_id"] == row["instance_id"]
        for event in cache.get("events", [])
    ):
        return None
    snapshot = json.loads(
        await crypto.decrypt(
            conn,
            account_id,
            TABLE,
            str(material_id),
            bytes(row["content_enc"]),
            row["key_version"],
        )
    )
    # A token refresh may narrow an optional grant after this snapshot was imported.
    tokens = json.loads(
        await crypto.decrypt(
            conn,
            account_id,
            "calendar_connections:tokens",
            str(row["connection_id"]),
            bytes(row["token_enc"]),
            row["token_key_version"],
        )
    )
    if not file_access_granted(row["provider"], tokens):
        snapshot.pop("attachments", None)
    if row["provider"] == "outlook" and tokens.get("event_details_granted") is False:
        snapshot["invitation"] = snapshot.get("basic_invitation")
    return render_material_context(snapshot) or None
