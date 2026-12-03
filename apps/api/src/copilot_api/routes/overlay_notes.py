"""Reusable notes owned by the signed-in account across calls and profiles."""

from datetime import datetime
from typing import Annotated
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.deps import AccountDep, SvcDep
from copilot_core.db import Conn

router = APIRouter(prefix="/me/overlay-notes")
NOTE_LIMIT = 30


class NoteText(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(max_length=160)
    body: str = Field(max_length=50_000)


class NewNote(NoteText):
    account_id: UUID
    id: UUID


class NoteEdit(NoteText):
    account_id: UUID
    revision: int = Field(ge=1)


class Note(NoteText):
    id: UUID
    revision: int
    updated_at: datetime


class NoteList(BaseModel):
    account_id: UUID
    limit: int
    notes: list[Note]


def _check_account(actual: UUID, expected: UUID) -> None:
    if actual != expected:
        raise HTTPException(409, "The signed-in account changed. Reopen Notes.")


async def _read(svc: SvcDep, conn: Conn, account_id: UUID, row: asyncpg.Record) -> Note:
    data = await svc.crypto.decrypt(
        conn, account_id, "overlay_notes", str(row["id"]), row["content_enc"], row["key_version"]
    )
    content = NoteText.model_validate_json(data)
    return Note(
        **content.model_dump(), id=row["id"], revision=row["revision"], updated_at=row["updated_at"]
    )


async def _encrypt(
    svc: SvcDep, conn: Conn, account_id: UUID, note_id: UUID, note: NoteText
) -> tuple[bytes, int]:
    data = note.model_dump_json(include={"title", "body"})
    return await svc.crypto.encrypt(conn, account_id, "overlay_notes", str(note_id), data)


async def _locked_note(conn: Conn, account_id: UUID, note_id: UUID) -> asyncpg.Record | None:
    return await conn.fetchrow(
        "select * from app.overlay_notes where account_id=$1 and id=$2 for update",
        account_id,
        note_id,
    )


def _check_revision(row: asyncpg.Record | None, expected: int) -> None:
    if row is None:
        raise HTTPException(404, "This note no longer exists.")
    if row["revision"] != expected:
        raise HTTPException(409, "This note changed on another device. Reload it before saving.")


@router.get("")
async def list_notes(
    svc: SvcDep, account: AccountDep, response: Response, account_id: UUID | None = None
) -> NoteList:
    if account_id is not None:
        _check_account(account.user_id, account_id)
    response.headers["Cache-Control"] = "private, no-store"
    async with svc.tx(account) as conn:
        rows = await conn.fetch(
            "select * from app.overlay_notes where account_id=$1 order by updated_at desc, id",
            account.user_id,
        )
        notes = [await _read(svc, conn, account.user_id, row) for row in rows]
    return NoteList(account_id=account.user_id, limit=NOTE_LIMIT, notes=notes)


@router.post("")
async def create_note(note: NewNote, svc: SvcDep, account: AccountDep) -> Note:
    owner = account.user_id
    _check_account(owner, note.account_id)
    async with svc.tx(account) as conn:
        # Concurrent creates must see one another before checking the account's limit.
        await conn.execute("select id from app.accounts where id=$1 for no key update", owner)
        existing = await _locked_note(conn, owner, note.id)
        if existing is not None:
            saved = await _read(svc, conn, owner, existing)
            if saved.title == note.title and saved.body == note.body:
                return saved
            raise HTTPException(409, "A note with this ID already exists.")
        count = await conn.fetchval(
            "select count(*) from app.overlay_notes where account_id=$1", owner
        )
        if count >= NOTE_LIMIT:
            raise HTTPException(409, f"You can save up to {NOTE_LIMIT} notes.")
        sealed, version = await _encrypt(svc, conn, owner, note.id, note)
        row = await conn.fetchrow(
            "insert into app.overlay_notes (account_id, id, content_enc, key_version)"
            " values ($1, $2, $3, $4) returning revision, updated_at",
            owner,
            note.id,
            sealed,
            version,
        )
        assert row is not None
        return Note(id=note.id, title=note.title, body=note.body, **dict(row))


@router.put("/{note_id}")
async def update_note(note_id: UUID, note: NoteEdit, svc: SvcDep, account: AccountDep) -> Note:
    owner = account.user_id
    _check_account(owner, note.account_id)
    async with svc.tx(account) as conn:
        row = await _locked_note(conn, owner, note_id)
        _check_revision(row, note.revision)
        sealed, version = await _encrypt(svc, conn, owner, note_id, note)
        updated = await conn.fetchrow(
            "update app.overlay_notes set content_enc=$3, key_version=$4, revision=revision+1,"
            " updated_at=clock_timestamp() where account_id=$1 and id=$2"
            " returning revision, updated_at",
            owner,
            note_id,
            sealed,
            version,
        )
        assert updated is not None
        return Note(id=note_id, title=note.title, body=note.body, **dict(updated))


@router.delete("/{note_id}")
async def delete_note(
    note_id: UUID,
    account_id: UUID,
    revision: Annotated[int, Query(ge=1)],
    svc: SvcDep,
    account: AccountDep,
) -> dict[str, bool]:
    _check_account(account.user_id, account_id)
    async with svc.tx(account) as conn:
        row = await _locked_note(conn, account.user_id, note_id)
        _check_revision(row, revision)
        await conn.execute(
            "delete from app.overlay_notes where account_id=$1 and id=$2", account.user_id, note_id
        )
    return {"deleted": True}
