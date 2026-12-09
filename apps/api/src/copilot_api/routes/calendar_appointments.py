"""Calendar slots created in CoRuby and their private, per-workspace call setup."""

import hashlib
import json
from datetime import UTC, date, datetime, time
from typing import Annotated, Any, Self
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from copilot_api.application_setup import select_calendar_target
from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.routes import calendar
from copilot_core.db import Conn

router = APIRouter()
SLOTS = "calendar_appointments"
SETUPS = "calendar_appointment_setups"
CONFLICT = "This appointment changed. Reopen it to see the latest version."
PROFILE_ROWS = """
    select a.*, s.context_enc, s.key_version as setup_key, s.revision as setup_revision
    from app.calendar_appointments a
    left join app.calendar_appointment_setups s
      on s.account_id=a.account_id and s.appointment_id=a.id and s.profile_id=$2
    where a.account_id=$1
"""
LOCK_SLOT = "select id from app.calendar_appointments where account_id=$1 and id=$2 for update"


class AppointmentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=200)
    start: str = Field(min_length=10, max_length=64)
    end: str = Field(min_length=10, max_length=64)
    all_day: bool = False
    call_context: (
        Annotated[
            calendar.InterviewCallContext | calendar.WorkCallContext, Field(discriminator="mode")
        ]
        | None
    ) = None
    expected_setup_version: str | None = Field(default=None, min_length=1, max_length=128)

    @field_validator("title")
    @classmethod
    def clean_title(cls, value: str) -> str:
        if not (value := value.strip()):
            raise ValueError("Enter an appointment title")
        return value

    def instant(self, value: str) -> datetime:
        if self.all_day:
            day = date.fromisoformat(value)
            if day.isoformat() != value:
                raise ValueError("All-day appointments require a date in YYYY-MM-DD format")
            return datetime.combine(day, time.min, tzinfo=UTC)
        moment = datetime.fromisoformat(value)
        if moment.tzinfo is None:
            raise ValueError("Timed appointments require a time and timezone offset")
        try:
            return moment.astimezone(UTC)
        except OverflowError as error:
            raise ValueError("Appointment time is out of range") from error

    @model_validator(mode="after")
    def check_interval(self) -> Self:
        if self.instant(self.end) <= self.instant(self.start):
            raise ValueError("The appointment must end after it starts")
        return self


def setup_aad(appointment: UUID, profile: UUID) -> str:
    return f"{appointment}:{profile}"


def version_of(row: Any, profile: UUID) -> str:
    stamp = (
        f"{row['account_id']}:{row['id']}:{row['revision']}:{profile}:{row['setup_revision'] or 0}"
    )
    return hashlib.sha256(stamp.encode()).hexdigest()


async def read_setup(svc: Services, conn: Conn, row: Any, profile: UUID) -> dict[str, Any] | None:
    if row["context_enc"] is None:
        return None
    return json.loads(
        await svc.crypto.decrypt(
            conn,
            row["account_id"],
            SETUPS,
            setup_aad(row["id"], profile),
            row["context_enc"],
            row["setup_key"],
        )
    )


async def read_title(svc: Services, conn: Conn, row: Any) -> str:
    return await svc.crypto.decrypt(
        conn,
        row["account_id"],
        SLOTS,
        str(row["id"]),
        row["title_enc"],
        row["key_version"],
    )


def event_time(row: Any, key: str) -> str:
    moment = row[key].astimezone(UTC)
    return moment.date().isoformat() if row["all_day"] else moment.isoformat()


async def event_for_profile(svc: Services, conn: Conn, row: Any, profile: UUID) -> dict[str, Any]:
    return {
        "provider": "coruby",
        "connection_id": str(row["account_id"]),
        "calendar_id": "local",
        "instance_id": str(row["id"]),
        "account_label": "CoRuby",
        "calendar_name": "CoRuby Calendar",
        "title": await read_title(svc, conn, row),
        "all_day": row["all_day"],
        "start": event_time(row, "starts_at"),
        "end": event_time(row, "ends_at"),
        "is_recurring": False,
        "supports_series_setup": False,
        "call_context": await read_setup(svc, conn, row, profile),
        "setup_version": version_of(row, profile),
    }


async def profile_appointments(
    svc: Services, conn: Conn, account: UUID, profile: UUID
) -> list[dict[str, Any]]:
    rows = await conn.fetch(PROFILE_ROWS, account, profile)
    return [await event_for_profile(svc, conn, row, profile) for row in rows]


async def appointment_reminders(
    svc: Services,
    conn: Conn,
    account: UUID,
    items: list[dict[str, Any]],
    candidates: dict[UUID, list[tuple[dict[str, Any], str, tuple[str, str] | None]]],
    *,
    all_meetings: bool,
) -> None:
    # The desktop schedules upcoming reminders. Match the provider snapshot horizon.
    # Only load accessible setups, then use the same workspace target checks as provider events.
    rows = await conn.fetch(
        """
        select a.*, s.profile_id, s.context_enc, s.key_version as setup_key
        from app.calendar_appointments a
        left join app.calendar_appointment_setups s
          on s.account_id=a.account_id and s.appointment_id=a.id
        where a.account_id=$1 and a.starts_at <= now()+interval '14 days'
          and case when $2::boolean then not a.all_day and a.ends_at > now()
                   else a.starts_at >= now()-interval '1 day' end
        order by a.id
    """,
        account,
        all_meetings,
    )
    by_id: dict[UUID, dict[str, Any]] = {}
    for row in rows:
        appointment = row["id"]
        if appointment not in by_id:
            by_id[appointment] = {
                "provider": "coruby",
                "connection_id": str(account),
                "calendar_id": "local",
                "instance_id": str(appointment),
                "start": event_time(row, "starts_at"),
                **({"end": event_time(row, "ends_at")} if all_meetings else {}),
                "all_day": row["all_day"],
                "title": await read_title(svc, conn, row),
                "setup_mode": None,
            }
            items.append(by_id[appointment])
        if row["profile_id"] and (target := await read_setup(svc, conn, row, row["profile_id"])):
            mode = "interview" if target["mode"] == "interview" else "work"
            candidates.setdefault(row["profile_id"], []).append(
                (by_id[appointment], mode, calendar.target_key(target))
            )


async def load_row(conn: Conn, account: UUID, profile: UUID, appointment: UUID) -> Any:
    row = await conn.fetchrow(PROFILE_ROWS + " and a.id=$3", account, profile, appointment)
    if row is None:
        raise HTTPException(404, "Appointment not found")
    return row


async def details(svc: Services, conn: Conn, row: Any, profile: UUID) -> dict[str, Any]:
    result = await event_for_profile(svc, conn, row, profile)
    (target,) = await calendar.visible_call_contexts(conn, [result["call_context"]])
    label, documents = await calendar.context_labels(svc, conn, profile, target)
    return {**result, "call_context": target, "target_label": label, "material_labels": documents}


@router.get("/calendars/appointments/{appointment_id}")
async def get_appointment(
    appointment_id: UUID, svc: SvcDep, account: AccountDep, user: UserDep
) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        row = await load_row(conn, account.user_id, user.user_id, appointment_id)
        return await details(svc, conn, row, user.user_id)


@router.put("/calendars/appointments/{appointment_id}")
async def save_appointment(
    appointment_id: UUID,
    body: AppointmentInput,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, Any]:
    owner, profile = account.user_id, user.user_id
    starts_at, ends_at = body.instant(body.start), body.instant(body.end)
    submitted = (
        body.call_context.model_dump(mode="json", exclude_unset=True) if body.call_context else None
    )
    calendar.validate_launch_language(svc, submitted)
    async with svc.tx(user) as conn:
        if submitted and (await calendar.visible_call_contexts(conn, [submitted]))[0] != submitted:
            raise HTTPException(
                404, "Session context or focused document is unavailable for this profile"
            )
        # All writers lock the base row before reading the profile setup. A competing create
        # is serialized by its unique key. The second SELECT sees the winning transaction.
        locked = await conn.fetchval(
            LOCK_SLOT,
            owner,
            appointment_id,
        )
        created = False
        if locked is None:
            if body.expected_setup_version:
                raise HTTPException(404, "Appointment not found")
            encrypted, key = await svc.crypto.encrypt(
                conn, owner, SLOTS, str(appointment_id), body.title
            )
            created = bool(
                await conn.fetchval(
                    "insert into app.calendar_appointments"
                    "(account_id,id,title_enc,key_version,starts_at,ends_at,all_day)"
                    " values($1,$2,$3,$4,$5,$6,$7) on conflict(account_id,id) do nothing"
                    " returning id",
                    owner,
                    appointment_id,
                    encrypted,
                    key,
                    starts_at,
                    ends_at,
                    body.all_day,
                )
            )
            if not created:
                await conn.fetchval(
                    LOCK_SLOT,
                    owner,
                    appointment_id,
                )
        row = await load_row(conn, owner, profile, appointment_id)
        previous = await read_setup(svc, conn, row, profile)
        update_setup = "call_context" in body.model_fields_set
        target = submitted if update_setup else previous
        changed_slot = (
            row["starts_at"] != starts_at
            or row["ends_at"] != ends_at
            or row["all_day"] != body.all_day
            or body.title != await read_title(svc, conn, row)
        )
        if not created:
            if body.expected_setup_version:
                if version_of(row, profile) != body.expected_setup_version:
                    raise HTTPException(409, CONFLICT)
            elif changed_slot or previous != submitted:
                raise HTTPException(409, CONFLICT)
        if changed_slot:
            encrypted, key = await svc.crypto.encrypt(
                conn, owner, SLOTS, str(appointment_id), body.title
            )
            await conn.execute(
                "update app.calendar_appointments set title_enc=$3,key_version=$4,"
                "starts_at=$5,ends_at=$6,all_day=$7,revision=nextval('app.calendar_setup_revision_seq')"
                " where account_id=$1 and id=$2",
                owner,
                appointment_id,
                encrypted,
                key,
                starts_at,
                ends_at,
                body.all_day,
            )
        if target != previous:
            encrypted, key = await svc.crypto.encrypt(
                conn,
                owner,
                SETUPS,
                setup_aad(appointment_id, profile),
                json.dumps(target),
            )
            await conn.execute(
                "insert into app.calendar_appointment_setups"
                "(account_id,appointment_id,profile_id,context_enc,key_version)"
                " values($1,$2,$3,$4,$5)"
                " on conflict(account_id,appointment_id,profile_id) do update set"
                " context_enc=excluded.context_enc,key_version=excluded.key_version,"
                "revision=excluded.revision",
                owner,
                appointment_id,
                profile,
                encrypted,
                key,
            )
        if update_setup:
            await select_calendar_target(conn, profile, owner, target)
        return await details(
            svc, conn, await load_row(conn, owner, profile, appointment_id), profile
        )


@router.delete("/calendars/appointments/{appointment_id}")
async def delete_appointment(
    appointment_id: UUID,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    expected_setup_version: Annotated[str, Query(min_length=1, max_length=128)],
) -> dict[str, bool]:
    async with svc.tx(user) as conn:
        await conn.fetchval(
            LOCK_SLOT,
            account.user_id,
            appointment_id,
        )
        row = await load_row(conn, account.user_id, user.user_id, appointment_id)
        if version_of(row, user.user_id) != expected_setup_version:
            raise HTTPException(409, CONFLICT)
        await conn.execute(
            "delete from app.calendar_appointments where account_id=$1 and id=$2",
            account.user_id,
            appointment_id,
        )
    return {"deleted": True}
