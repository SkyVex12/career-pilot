"""Available interview time for the authenticated payer, using the gateway's billing identity."""

from typing import Annotated, Literal

import httpx2
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from copilot_api.deps import AccountDep, SvcDep
from copilot_core.ruby_billing import PAYER_BINDINGS, billing_origin_valid

router = APIRouter()
PRIVATE = {"Cache-Control": "private, no-store", "Vary": "Authorization"}


class Wallet(BaseModel):
    mode: Literal["paid", "legacy"]
    available_rubies: float | None = None
    rubies_per_hour: int | None = None
    estimated_minutes: float | None = None


class HubWallet(BaseModel):
    model_config = ConfigDict(strict=True)

    memberId: str
    unitsPerRuby: Literal[3600]
    # HubRuby serializes unit counts above JavaScript's safe integer range as digits.
    availableUnits: (
        Annotated[int, Field(ge=0, le=2**53 - 1)]
        | Annotated[str, StringConstraints(pattern=r"^[0-9]+$", max_length=100)]
    )
    hasPaidHistory: bool
    interviewRubiesPerHour: Annotated[int, Field(gt=0, le=2**53 - 1)] | None


async def read_hub_wallet(origin: str, token: str, member: str) -> HubWallet:
    if not billing_origin_valid(origin) or not token.strip():
        raise HTTPException(503, "Ruby balance is unavailable.", headers=PRIVATE)
    try:
        async with httpx2.AsyncClient(timeout=3, follow_redirects=False) as client:
            response = await client.get(
                origin.rstrip("/") + "/v1/xruby/billing/wallet",
                params={"user_id": member},
                headers={"Authorization": f"Bearer {token}"},
            )
        response.raise_for_status()
        wallet = HubWallet.model_validate_json(response.content)
        if wallet.memberId != member:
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
        state = await conn.fetchrow("select * from app.coruby_wallet_state()")
        if state is None:
            raise HTTPException(503, "Interview allowance is unavailable.", headers=PRIVATE)
        local_wallet = Wallet(mode="legacy", estimated_minutes=state["available_seconds"] / 60)
        if not origin and not reader:
            if state["paid_member"]:
                raise HTTPException(503, "Ruby balance is unavailable.", headers=PRIVATE)
            return local_wallet
        members = await conn.fetch(PAYER_BINDINGS, user.user_id)
    member = members[0]["member"] if len(members) == 1 else None
    pinned = state["paid_member"]
    if len(members) > 1 or (pinned and pinned != member):
        raise HTTPException(
            409,
            "Reconnect the HubRuby account used for your interview subscription.",
            headers=PRIVATE,
        )
    if member:
        wallet = await read_hub_wallet(origin, reader.get_secret_value() if reader else "", member)
        if pinned or wallet.hasPaidHistory:
            units = int(wallet.availableUnits)
            rate = wallet.interviewRubiesPerHour
            return Wallet(
                mode="paid",
                available_rubies=units / wallet.unitsPerRuby,
                rubies_per_hour=rate,
                estimated_minutes=(units // rate) / 60 if rate else None,
            )
    return local_wallet
