"""CoRuby authorizes connected interview time against the payer's own allowance."""

import asyncio
import logging
import math
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, cast
from uuid import UUID, uuid4

import asyncpg
import httpx2

from copilot_core.db import user_tx
from copilot_core.ruby_billing import (
    PAYER_BINDINGS,
    PREFERENCE,
    SESSION_SOURCE,
    Funding,
    billing_origin_valid,
    binding,
)

log = logging.getLogger(__name__)
WINDOW = 60
MEMBER_LIMIT = "Your team member spending limit has been reached for this billing period."
RENEWAL_REQUIRED = "Renew the Team subscription to use team Rubies."


class UsageDenied(Exception):
    """A sanitized denial suitable for the host's WebSocket."""


class UsageUnavailable(UsageDenied):
    pass


@dataclass
class Window:
    payer: UUID
    operation: UUID
    seconds: int
    expires_mono: float
    local: bool = False

    def deadline(self, start: float) -> float:
        return min(start + self.seconds, self.expires_mono)


class Billing:
    def __init__(self, pool: asyncpg.Pool, origin: str = "", token: str = ""):
        self.pool = pool
        self.http: httpx2.AsyncClient | None = None
        if origin or token:
            if not billing_origin_valid(origin) or not token.strip():
                raise ValueError(
                    "Configure an HTTPS HubRuby billing origin and the CoRuby usage token."
                )
            self.http = httpx2.AsyncClient(
                base_url=origin.rstrip("/") + "/v1/xruby/billing/usage/",
                headers={"Authorization": "Bearer " + token},
                timeout=3,
                follow_redirects=False,
            )
        self.wake = asyncio.Event()

    async def call(
        self, path: str, *, params: dict[str, str] | None = None, body: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        if self.http is None:
            raise UsageUnavailable("Interview billing is temporarily unavailable.")
        try:
            if body is None:
                res = await self.http.get(path, params=params)
            else:
                res = await self.http.post(path, json=body)
            if path == "reserve" and body and body.get("workspace_id"):
                if res.status_code in {403, 404}:
                    raise UsageDenied("Team billing access ended. Check your source in Credits.")
                if res.status_code == 402:
                    # Only identify the reason on a direct team reservation. Never relay
                    # arbitrary upstream details or change the interview's funding source.
                    if not body.get("sponsorship_id"):
                        with suppress(ValueError):
                            payload = res.json()
                            detail = (
                                cast(dict[str, object], payload).get("detail")
                                if isinstance(payload, dict)
                                else None
                            )
                            if detail == RENEWAL_REQUIRED:
                                raise UsageDenied(
                                    "Team renewal required. Ask a team admin to renew the plan."
                                )
                            if detail == MEMBER_LIMIT:
                                raise UsageDenied(
                                    "You reached your team spending limit for this billing period. "
                                    "Ask a team admin to review your limit."
                                )
                    raise UsageDenied(
                        "No team interview time remains. Check your source in Credits."
                    )
            if res.status_code == 402:
                raise UsageDenied(
                    "No interview time remains. Check your Ruby balance and source in Credits."
                )
            if res.status_code == 404 and path == "release":
                # A gateway may crash after journaling its intent, before submitting reserve.
                return {"state": "released"}
            if res.status_code == 409 and path in {"commit", "release"}:
                return {"state": "conflict"}
            res.raise_for_status()
            data = res.json()
            if not isinstance(data, dict):
                raise ValueError()
            result = cast(dict[str, Any], data)
            if body and (
                result.get("workspaceId") != body.get("workspace_id")
                or (
                    body.get("workspace_id")
                    and result.get("operationId") != body.get("operation_id")
                )
            ):
                raise UsageUnavailable("Interview billing could not confirm the original source.")
            return result
        except (httpx2.HTTPError, ValueError, TypeError):
            raise UsageUnavailable("Interview billing is temporarily unavailable.") from None

    async def open(
        self, payer: UUID, session: UUID, generation: int | None, workspace: UUID | None = None
    ) -> Window:
        try:
            return await self._open(payer, session, generation, workspace or payer)
        except (asyncpg.PostgresError, OSError, TimeoutError, ValueError, KeyError, TypeError):
            raise UsageUnavailable("Interview billing is temporarily unavailable.") from None

    async def _hub_payer(self, payer: UUID, session: UUID) -> Funding:
        async with user_tx(self.pool, payer, actor_account_id=payer) as db:
            pinned = await db.fetchrow(SESSION_SOURCE, session, payer)
            if not pinned and await db.fetchval("select app.new_interview_paused()"):
                raise UsageDenied("New interviews are paused. Contact support for help.")
            preference = None if pinned else await db.fetchrow(PREFERENCE, payer)
            remembered = await db.fetchval(
                "select paid_member from app.coruby_ruby_payers where payer=$1", payer
            )
            if self.http is None:
                if preference or remembered or (pinned and pinned["paid"]):
                    raise UsageUnavailable("Interview billing is temporarily unavailable.")
                return Funding.from_row(pinned) if pinned else Funding(None, False)
            ids = await db.fetch(PAYER_BINDINGS, payer)
            has_assigned = (
                not pinned
                and not preference
                and await db.fetchval("select available_seconds > 0 from app.coruby_wallet_state()")
            )
        try:
            member, kind = binding(ids, remembered)
        except ValueError:
            raise UsageDenied(
                "Reconnect the HubRuby account used for your interview subscription."
            ) from None
        if pinned or preference:
            source = Funding.from_row(pinned or preference)
            if (source.member, source.actor_kind) != (member, kind):
                raise UsageDenied(
                    "Reconnect the HubRuby account that selected this billing source."
                )
            return source
        paid = bool(remembered)
        include_assigned = False
        if member and kind == "user" and (not paid or has_assigned):
            state = await self.call("balance", params={"user_id": member})
            # The server can switch new personal interviews together with resume billing.
            # A session already admitted above keeps its original decision.
            policy = state.get("personalRubyBilling", state.get("hasPaidHistory"))
            if type(policy) is not bool or type(state.get("hasPaidHistory")) is not bool:
                raise UsageUnavailable("Interview billing is temporarily unavailable.")
            paid = paid or policy
            include_assigned = bool(
                has_assigned and policy and state.get("includeAssignedMinutes") is True
            )
            if include_assigned:
                quote = await self.call(
                    "interview-rate", body={"user_id": member, "interview_id": str(session)}
                )
                rate = quote.get("interviewRubiesPerHour")
                if type(rate) is not int or rate < 1:
                    raise UsageUnavailable("Interview pricing could not be confirmed.")
        return Funding(member, paid, kind, include_assigned=include_assigned)

    async def _pin(self, db: Any, session: UUID, payer: UUID, funding: Funding) -> None:
        # The payer row is locked. A competing host connection can only reuse this exact source.
        await db.execute(
            "insert into app.coruby_session_billing(session_id,payer,member,actor_kind,"
            "workspace_id,sponsorship_id,paid,include_assigned)"
            " values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing",
            session,
            payer,
            funding.member,
            funding.actor_kind,
            funding.workspace_id,
            funding.sponsorship_id,
            funding.paid,
            funding.include_assigned,
        )
        saved = await db.fetchrow(SESSION_SOURCE, session, payer)
        if saved is None or Funding.from_row(saved) != funding:
            raise UsageDenied(
                "The interview's billing source changed. Reconnect before continuing."
            )

    async def _open(
        self, payer: UUID, session: UUID, generation: int | None, workspace: UUID
    ) -> Window:
        operation = uuid4()
        source = await self._hub_payer(payer, session)
        member, paid = source.member, source.paid
        async with user_tx(self.pool, workspace, actor_account_id=payer) as db:
            await db.execute(
                "insert into app.coruby_ruby_payers(payer,opening_seconds)"
                " select $1,used from app.coruby_legacy_allowance()"
                " where not exists (select 1 from app.coruby_ruby_payers where payer=$1)"
                " on conflict do nothing",
                payer,
            )
            record = await db.fetchrow(
                "select paid_member from app.coruby_ruby_payers where payer=$1 for update",
                payer,
            )
            if record is None:
                raise UsageUnavailable("Interview billing is temporarily unavailable.")
            if record["paid_member"] and self.http is None:
                raise UsageUnavailable("Interview billing is temporarily unavailable.")
            if record["paid_member"] and record["paid_member"] != member:
                raise UsageDenied(
                    "Reconnect the HubRuby account used for your interview subscription."
                )
            await self._pin(db, session, payer, source)
            if paid and not source.workspace_id:
                await db.execute(
                    "update app.coruby_ruby_payers set paid_member=$2 where payer=$1", payer, member
                )
            if not paid or source.include_assigned:
                # Charge the personal assignment first, never as a fallback for a
                # declined paid hold. Both the display and admission use this ledger.
                available = await db.fetchval(
                    "select available_seconds from app.coruby_wallet_state()"
                )
                if available is None:
                    raise UsageUnavailable("Interview allowance is temporarily unavailable.")
                seconds = min(WINDOW, available)
                if seconds > 0:
                    await db.execute(
                        "insert into app.coruby_ruby_windows(operation,payer,session_id,generation,"
                        "seconds) values($1,$2,$3,$4,$5)",
                        operation,
                        payer,
                        session,
                        generation,
                        seconds,
                    )
                    return Window(
                        payer, operation, seconds, time.monotonic() + seconds + 20, local=True
                    )
                if not paid:
                    if self.http is None:
                        raise UsageDenied(
                            "No interview time available. Check your assigned minutes."
                        )
                    if member is None:
                        raise UsageDenied("Connect your HubRuby account to use your subscription.")
                    raise UsageDenied(
                        "No interview time available. Check your subscription or assigned minutes."
                    )
            # Journal before the network call. Recovery can release even if its reply was lost.
            await db.execute(
                "insert into app.coruby_ruby_windows(operation,payer,session_id,generation,"
                "member,seconds,hub_workspace_id,actor_kind)"
                " values($1,$2,$3,$4,$5,$6,$7,$8)",
                operation,
                payer,
                session,
                generation,
                member,
                WINDOW,
                source.workspace_id,
                source.actor_kind,
            )
        try:
            hold = await self.call(
                "reserve",
                body={
                    "user_id": member,
                    **source.reserve_fields(),
                    "operation_id": str(operation),
                    "interview_id": str(session),
                    "action": "interview_time",
                    "seconds": WINDOW,
                },
            )
        except UsageUnavailable:
            # A lost acknowledgement may still represent a real reservation.
            raise
        except UsageDenied:
            async with user_tx(self.pool, payer, actor_account_id=payer) as db:
                await db.execute("select app.coruby_remove_window($1,0)", operation)
            raise
        seconds = hold.get("authorizedSeconds")
        if (
            hold.get("state") != "reserved"
            or hold.get("operationId") != str(operation)
            or type(seconds) is not int
            or not 1 <= seconds <= WINDOW
        ):
            raise UsageUnavailable("The interview reservation could not be confirmed.")
        expiry = datetime.fromisoformat(hold["expiresAt"].replace("Z", "+00:00"))
        expires_mono = time.monotonic() + (expiry - datetime.now(UTC)).total_seconds()
        if expires_mono - time.monotonic() < 1:
            await self.finish(payer, operation, 0)
            raise UsageDenied("Your current paid subscription period has ended.")
        return Window(payer, operation, seconds, expires_mono)

    async def observed(self, payer: UUID, operation: UUID, seconds: int) -> None:
        async with user_tx(self.pool, payer, actor_account_id=payer) as db:
            await db.execute(
                "update app.coruby_ruby_windows set observed=greatest(observed,$2)"
                " where operation=$1 and not sealed",
                operation,
                seconds,
            )

    async def record_service_period(
        self, payer: UUID, operation: UUID, start: datetime, end: datetime
    ) -> None:
        async with user_tx(self.pool, payer, actor_account_id=payer) as db:
            await db.execute(
                "update app.coruby_ruby_windows set service_period=tstzrange($2,$3,'[)')"
                " where operation=$1 and member is null and not sealed",
                operation,
                start,
                end,
            )

    async def finish(
        self,
        payer: UUID,
        operation: UUID,
        seconds: int,
        service_period: tuple[datetime, datetime] | None = None,
    ) -> None:
        # A durable record survives WebSocket closure, replacement and a lost HTTP response.
        async with user_tx(self.pool, payer, actor_account_id=payer) as db:
            await db.execute(
                "update app.coruby_ruby_windows set observed=case when sealed then observed"
                " else greatest(observed,$2) end,"
                " service_period=case when sealed then service_period"
                " when $3::timestamptz is not null then tstzrange($3,$4,'[)') end,"
                " retry_at=now() where operation=$1"
                " and retry_at<'infinity'",
                operation,
                seconds,
                *(service_period or (None, None)),
            )
            row = await db.fetchrow("select * from app.coruby_claim_billing_window($1)", operation)
        self.wake.set()
        if row is not None:
            await self._settle(row)

    async def drain(self) -> bool:
        row = await self.pool.fetchrow("select * from app.coruby_claim_billing_window(null)")
        if row is None:
            return False
        await self._settle(row)
        return True

    async def _settle(self, row: asyncpg.Record) -> None:
        op, payer, member, used = row["operation"], row["payer"], row["member"], row["observed"]
        if member is not None:
            payload = {"user_id": member, "operation_id": str(op)}
            if row["hub_workspace_id"]:
                payload.update(workspace_id=row["hub_workspace_id"], actor_kind=row["actor_kind"])
            if used:
                payload["seconds"] = used
            result = await self.call("commit" if used else "release", body=payload)
            if result.get("state") == "conflict":
                # A refund or an expired hold cannot be settled. Keep an audit receipt.
                log.warning("HubRuby ended interview reservation %s before settlement.", op)
                async with user_tx(self.pool, payer, actor_account_id=payer) as db:
                    await db.execute(
                        "update app.coruby_ruby_windows set retry_at='infinity' where operation=$1",
                        op,
                    )
                return
            if result.get("state") != ("committed" if used else "released"):
                raise UsageUnavailable("Interview settlement could not be confirmed.")
        async with user_tx(self.pool, payer, actor_account_id=payer) as db:
            deleted = await db.fetchval("select app.coruby_remove_window($1,$2)", op, used)
            if member is None and deleted is not None:
                await db.execute(
                    "update app.coruby_ruby_payers"
                    " set spent_legacy_seconds=spent_legacy_seconds+$2"
                    " where payer=$1",
                    payer,
                    deleted,
                )

    async def worker(self) -> None:
        while True:
            try:
                if await self.drain():
                    continue
            except (UsageDenied, asyncpg.PostgresError, OSError, TimeoutError):
                log.warning("Interview settlement will retry.")
            self.wake.clear()
            with suppress(TimeoutError):
                await asyncio.wait_for(self.wake.wait(), 5)


class InterviewClock:
    """Reserve before serving; only confirmed host connection time is chargeable."""

    def __init__(
        self,
        billing: Billing,
        renew: Callable[[], Awaitable[Window]],
        window: Window,
        denied: Callable[[UsageDenied], Awaitable[None]],
    ):
        self.billing = billing
        self.renew = renew
        self.window = window
        self.denied = denied
        self.started: float | None = None
        self.utc_at: Callable[[float], datetime] | None = None
        self.stopped: float | None = None
        self.changed = asyncio.Event()
        self.permit = asyncio.Event()
        self.task = asyncio.create_task(self.run())

    def start(self, utc_at: Callable[[float], datetime] | None) -> None:
        if self.started is None and self.stopped is None:
            self.utc_at = utc_at
            self.started = time.monotonic()
            self.permit.set()
            self.changed.set()

    def stop(self) -> None:
        if self.stopped is None:
            self.stopped = time.monotonic()
            self.changed.set()
            self.permit.set()

    async def allowed(self) -> bool:
        while self.stopped is None:
            if self.started is not None and time.monotonic() < self.window.deadline(self.started):
                return True
            self.permit.clear()
            await self.permit.wait()
        return False

    def used(self) -> int:
        if self.started is None:
            return 0
        end = min(self.stopped or time.monotonic(), self.window.deadline(self.started))
        return math.ceil(max(0.0, end - self.started))

    def service_period(self, end: float) -> tuple[datetime, datetime] | None:
        if not self.window.local or self.utc_at is None or self.started is None:
            return None
        return self.utc_at(self.started), self.utc_at(min(end, self.window.deadline(self.started)))

    async def run(self) -> None:
        pending = True
        record_period = True
        try:
            # An attachment which never sends its ready replay cannot hold funds indefinitely.
            await asyncio.wait_for(self.changed.wait(), 20)
            while self.stopped is None and self.started is not None:
                self.changed.clear()
                if record_period:
                    record_period = False
                    period = self.service_period(self.window.deadline(self.started))
                    if period is not None:
                        await self.billing.record_service_period(
                            self.window.payer, self.window.operation, *period
                        )
                    if self.stopped is not None:
                        break
                left = self.window.deadline(self.started) - time.monotonic()
                if left > 0:
                    try:
                        await asyncio.wait_for(self.changed.wait(), min(left, 5))
                    except TimeoutError:
                        await self.billing.observed(
                            self.window.payer, self.window.operation, self.used()
                        )
                    continue
                self.permit.clear()
                elapsed = self.used()
                await self.billing.finish(
                    self.window.payer,
                    self.window.operation,
                    elapsed,
                    self.service_period(time.monotonic()),
                )
                self.started = None
                pending = False
                if self.stopped is not None:
                    break
                self.window = await self.renew()
                pending = True
                record_period = True
                if self.stopped is None:
                    self.started = time.monotonic()
                    self.permit.set()
        except (UsageDenied, asyncpg.PostgresError, OSError, TimeoutError) as exc:
            if self.stopped is None:
                await self.denied(
                    exc
                    if isinstance(exc, UsageDenied)
                    else UsageUnavailable("Interview billing is temporarily unavailable.")
                )
        finally:
            self.stop()
            if pending:
                try:
                    await self.billing.finish(
                        self.window.payer,
                        self.window.operation,
                        self.used(),
                        self.service_period(self.stopped or time.monotonic()),
                    )
                except (UsageDenied, asyncpg.PostgresError, OSError, TimeoutError):
                    log.warning("Interview charge remains in the settlement queue.")
