"""Available interview time for the authenticated payer, using the gateway's billing identity."""

from typing import Annotated, Literal
from uuid import UUID

import httpx2
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from copilot_api.deps import AccountDep, SvcDep
from copilot_core.ruby_billing import (
    PAYER_BINDINGS,
    PREFERENCE,
    Funding,
    billing_origin_valid,
    binding,
)

router = APIRouter()
PRIVATE = {"Cache-Control": "private, no-store", "Vary": "Authorization"}


class TeamSeats(BaseModel):
    """Counts from HubRuby for members of a team wallet, never for sponsored candidates."""

    model_config = ConfigDict(strict=True)

    planName: str | None = None
    seatLimit: Annotated[int, Field(ge=0)] | None = None
    used: Annotated[int, Field(ge=0)]
    reserved: Annotated[int, Field(ge=0)]
    available: Annotated[int, Field(ge=0)] | None = None
    overLimit: bool
    renewalRequired: bool = False


class Wallet(BaseModel):
    mode: Literal["paid", "legacy"]
    available_rubies: float | None = None
    rubies_per_hour: int | None = None
    estimated_minutes: float | None = None
    assigned_minutes: float | None = None
    workspace_id: str | None = None
    sponsorship_id: UUID | None = None
    workspace_name: str | None = None
    sponsored: bool = False
    member_limited: bool = False
    seats: TeamSeats | None = None


class HubWallet(BaseModel):
    model_config = ConfigDict(strict=True)

    memberId: str
    actorKind: Literal["user", "admin"] = "user"
    workspaceId: str | None = None
    sponsorshipId: str | None = None
    workspaceName: str | None = None
    memberLimited: bool = False
    seats: TeamSeats | None = None
    unitsPerRuby: Literal[3600]
    # HubRuby serializes unit counts above JavaScript's safe integer range as digits.
    availableUnits: (
        Annotated[int, Field(ge=0, le=2**53 - 1)]
        | Annotated[str, StringConstraints(pattern=r"^[0-9]+$", max_length=100)]
    )
    hasPaidHistory: bool
    personalRubyBilling: bool = False
    includeAssignedMinutes: bool = False
    interviewRubiesPerHour: Annotated[int, Field(gt=0, le=2**53 - 1)] | None


async def read_hub_wallet(
    origin: str,
    token: str,
    member: str,
    source: Funding | None = None,
) -> HubWallet:
    if not billing_origin_valid(origin) or not token.strip():
        raise HTTPException(503, "Ruby balance is unavailable.", headers=PRIVATE)
    try:
        async with httpx2.AsyncClient(timeout=3, follow_redirects=False) as client:
            response = await client.get(
                origin.rstrip("/") + "/v1/xruby/billing/wallet",
                params={"user_id": member, **(source.reserve_fields() if source else {})},
                headers={"Authorization": f"Bearer {token}"},
            )
        response.raise_for_status()
        wallet = HubWallet.model_validate_json(response.content)
        expected = source or Funding(member, True)
        grant = str(expected.sponsorship_id) if expected.sponsorship_id else None
        if (wallet.memberId, wallet.actorKind, wallet.workspaceId, wallet.sponsorshipId) != (
            member,
            expected.actor_kind,
            expected.workspace_id,
            grant,
        ):
            raise ValueError("Wallet owner mismatch")
        return wallet
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError):
        raise HTTPException(503, "Ruby balance is unavailable.", headers=PRIVATE) from None


@router.get("/usage/wallet")
async def get_wallet(svc: SvcDep, user: AccountDep, response: Response) -> Wallet:
    response.headers.update(PRIVATE)
    origin = svc.settings.hubruby_billing_origin
    reader = svc.settings.xruby_billing_read_token
    async with svc.tx(user, isolation="repeatable_read") as conn:
        state = await conn.fetchrow(
            "select w.*,p.member,p.actor_kind,p.workspace_id,p.workspace_name,p.sponsorship_id "
            "from app.coruby_wallet_state() w "
            "left join app.coruby_billing_preferences p on p.payer=$1",
            user.user_id,
        )
        if state is None:
            raise HTTPException(503, "Interview allowance is unavailable.", headers=PRIVATE)
        local_wallet = Wallet(mode="legacy", estimated_minutes=state["available_seconds"] / 60)
        if not origin and not reader:
            if state["paid_member"] or state.get("workspace_id"):
                raise HTTPException(503, "Ruby balance is unavailable.", headers=PRIVATE)
            return local_wallet
        members = await conn.fetch(PAYER_BINDINGS, user.user_id)
    pinned = state["paid_member"]
    source = Funding.from_row(state) if state.get("workspace_id") else None
    try:
        member, kind = binding(members, pinned)
        if source and (source.member, source.actor_kind) != (member, kind):
            raise ValueError("Source owner changed")
    except ValueError:
        raise HTTPException(
            409,
            "Reconnect the HubRuby account used for your interview subscription.",
            headers=PRIVATE,
        ) from None
    if member and (kind == "user" or source):
        wallet = await read_hub_wallet(
            origin, reader.get_secret_value() if reader else "", member, source
        )
        # Older HubRuby deployments only report payment history. An explicit policy also
        # covers a newly launched customer with no prior purchase or a zero balance.
        personal = (
            wallet.personalRubyBilling
            if "personalRubyBilling" in wallet.model_fields_set
            else wallet.hasPaidHistory
        )
        if source or pinned or personal:
            units = int(wallet.availableUnits)
            rate = wallet.interviewRubiesPerHour
            carry = (
                state["available_seconds"]
                if source is None and personal and wallet.includeAssignedMinutes
                else 0
            )
            direct_team = bool(source and not source.sponsorship_id)
            seats = wallet.seats if direct_team else None
            minutes = (carry + units // rate) / 60 if rate else None
            return Wallet(
                mode="paid",
                seats=seats,
                workspace_id=source.workspace_id if source else None,
                sponsorship_id=source.sponsorship_id if source else None,
                member_limited=direct_team and wallet.memberLimited,
                workspace_name=(wallet.workspaceName or state.get("workspace_name"))
                if source
                else None,
                sponsored=bool(source and source.sponsorship_id),
                available_rubies=units / wallet.unitsPerRuby,
                rubies_per_hour=rate,
                estimated_minutes=0 if seats and seats.renewalRequired else minutes,
                assigned_minutes=carry / 60 if carry else None,
            )
    return local_wallet


WorkspaceId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")]


class HubSource(BaseModel):
    model_config = ConfigDict(strict=True)

    workspaceId: WorkspaceId
    name: Annotated[str, StringConstraints(min_length=1, max_length=255)]
    sponsorshipId: UUID | None = None
    remainingSeconds: Annotated[int, Field(ge=0)] | None = None
    seats: TeamSeats | None = None


class HubSources(BaseModel):
    memberId: str
    actorKind: Literal["user", "admin"]
    items: list[HubSource]


class WalletSources(BaseModel):
    workspace_id: str | None = None
    sponsorship_id: UUID | None = None
    items: list[HubSource]


class ChangeSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    workspace_id: WorkspaceId | None
    sponsorship_id: UUID | None = None
    previous_workspace_id: WorkspaceId | None
    previous_sponsorship_id: UUID | None = None


async def available_sources(svc: SvcDep, member: str, kind: str) -> list[HubSource]:
    origin = svc.settings.hubruby_billing_origin
    reader = svc.settings.xruby_billing_read_token
    if not billing_origin_valid(origin) or not reader or not reader.get_secret_value().strip():
        raise HTTPException(503, "Interview billing sources are unavailable.", headers=PRIVATE)
    try:
        async with httpx2.AsyncClient(timeout=4, follow_redirects=False) as client:
            result = await client.get(
                origin.rstrip("/") + "/v1/xruby/billing/wallet/sources",
                headers={"Authorization": "Bearer " + reader.get_secret_value()},
                params={"user_id": member, "actor_kind": kind},
            )
        result.raise_for_status()
        sources = HubSources.model_validate_json(result.content)
        if (sources.memberId, sources.actorKind) != (member, kind):
            raise ValueError("Source owner mismatch")
        for source in sources.items:
            if source.sponsorshipId:
                source.seats = None
        return sources.items
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError):
        raise HTTPException(
            503, "Interview billing sources are unavailable.", headers=PRIVATE
        ) from None


async def wallet_identity(svc: SvcDep, user: AccountDep) -> tuple[str | None, str, Funding | None]:
    async with svc.tx(user, isolation="repeatable_read") as conn:
        rows = await conn.fetch(PAYER_BINDINGS, user.user_id)
        saved = await conn.fetchrow(PREFERENCE, user.user_id)
        pinned = await conn.fetchval("select paid_member from app.coruby_wallet_state()")
    try:
        member, kind = binding(rows, pinned)
    except ValueError:
        raise HTTPException(
            409, "Reconnect your original HubRuby billing account.", headers=PRIVATE
        ) from None
    return member, kind, Funding.from_row(saved) if saved else None


@router.get("/usage/wallet/sources")
async def list_sources(svc: SvcDep, user: AccountDep, response: Response) -> WalletSources:
    response.headers.update(PRIVATE)
    member, kind, source = await wallet_identity(svc, user)
    items = []
    # A relink can lead to the same team through another principal. Require a new
    # choice before showing that principal as the owner of an existing default.
    binding_matches = not source or (source.member, source.actor_kind) == (member, kind)
    if member and binding_matches and svc.settings.hubruby_billing_origin:
        items = await available_sources(svc, member, kind)
    return WalletSources(
        workspace_id=source.workspace_id if source else None,
        sponsorship_id=source.sponsorship_id if source else None,
        items=items,
    )


@router.put("/usage/wallet/source")
async def choose_source(
    data: ChangeSource,
    svc: SvcDep,
    user: AccountDep,
    response: Response,
) -> WalletSources:
    response.headers.update(PRIVATE)
    member, kind, _ = await wallet_identity(svc, user)
    items = await available_sources(svc, member, kind) if member and data.workspace_id else []
    selected = next(
        (
            i
            for i in items
            if i.workspaceId == data.workspace_id and i.sponsorshipId == data.sponsorship_id
        ),
        None,
    )
    if selected and selected.seats and selected.seats.renewalRequired:
        raise HTTPException(
            409, "This team needs to renew before it can be selected.", headers=PRIVATE
        )
    if (data.workspace_id or data.sponsorship_id) and not selected:
        raise HTTPException(403, "This source is unavailable for interviews.", headers=PRIVATE)
    async with svc.tx(user) as conn:
        await conn.execute(
            "select pg_advisory_xact_lock(hashtextextended($1,0))", "billing/" + str(user.user_id)
        )
        current = await conn.fetchrow(PREFERENCE, user.user_id)
        previous = (current["workspace_id"], current["sponsorship_id"]) if current else (None, None)
        rows = await conn.fetch(PAYER_BINDINGS, user.user_id)
        if previous != (data.previous_workspace_id, data.previous_sponsorship_id) or (
            selected
            and (len(rows) != 1 or (rows[0]["member"], rows[0]["actor_kind"]) != (member, kind))
        ):
            raise HTTPException(
                409, "Your billing settings changed. Reload before saving.", headers=PRIVATE
            )
        await conn.execute(
            "delete from app.coruby_billing_preferences where payer=$1", user.user_id
        )
        if selected:
            await conn.execute(
                "insert into app.coruby_billing_preferences(payer,member,actor_kind,workspace_id,"
                "workspace_name,sponsorship_id) values($1,$2,$3,$4,$5,$6)",
                user.user_id,
                member,
                kind,
                selected.workspaceId,
                selected.name,
                selected.sponsorshipId,
            )
    return WalletSources(
        workspace_id=data.workspace_id, sponsorship_id=data.sponsorship_id, items=items
    )
