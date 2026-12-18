"""Billing authority shared by wallet display and interview authorization."""

import asyncio
import logging
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import httpx2

PAYER_BINDINGS = """
select substring(subject from position(':' in subject)+1) as member,
       case when subject like 'user:%' then 'user' else 'admin' end as actor_kind
from app.identities
where user_id=$1 and provider='career_os' and subject ~ '^(user|admin|super_admin):.+$'
union
select external_id, case when external_kind='user' then 'user' else 'admin' end
from app.integrations where user_id=$1 and provider='career_os'
  and status='active' and external_kind in ('user','admin','super_admin')
  and nullif(external_id,'') is not null
"""

PREFERENCE = """
select member,actor_kind,workspace_id,workspace_name,sponsorship_id
from app.coruby_billing_preferences where payer=$1
"""

SESSION_SOURCE = """
select member,actor_kind,workspace_id,sponsorship_id,paid,include_assigned
from app.coruby_session_billing where session_id=$1 and payer=$2
"""


@dataclass(frozen=True)
class Funding:
    member: str | None
    paid: bool
    actor_kind: str = "user"
    workspace_id: str | None = None
    sponsorship_id: UUID | None = None
    include_assigned: bool = False

    def reserve_fields(self) -> dict[str, str]:
        if not self.workspace_id:
            return {}
        fields = {"workspace_id": self.workspace_id, "actor_kind": self.actor_kind}
        if self.sponsorship_id:
            fields["sponsorship_id"] = str(self.sponsorship_id)
        return fields

    @classmethod
    def from_row(cls, row: Any) -> "Funding":
        return cls(
            row["member"],
            row.get("paid", True),
            row["actor_kind"],
            row["workspace_id"],
            row["sponsorship_id"],
            row.get("include_assigned", False),
        )


def binding(rows: Any, pinned: str | None) -> tuple[str | None, str]:
    member = rows[0]["member"] if rows else None
    kind = rows[0].get("actor_kind", "user") if rows else "user"
    if len(rows) > 1 or (pinned and (pinned != member or kind != "user")):
        raise ValueError("Ambiguous or changed billing identity")
    return member, kind


async def report_connection(origin: str, token: str, channel: str) -> None:
    """Only the service with the matching billing credential can refresh its own readiness."""
    if not billing_origin_valid(origin) or not token.strip() or channel not in {"wallet", "usage"}:
        raise ValueError("Invalid CoRuby billing connection.")
    url = origin.rstrip("/") + "/v1/xruby/billing/connections/" + channel
    logger = logging.getLogger(__name__)
    async with httpx2.AsyncClient(timeout=5, follow_redirects=False) as client:
        while True:
            try:
                response = await client.post(url, headers={"Authorization": "Bearer " + token})
                response.raise_for_status()
                if response.json() != {"channel": channel, "verified": True}:
                    raise ValueError("Unexpected connection result.")
            except (httpx2.HTTPError, ValueError):
                logger.warning("Could not verify CoRuby %s connection with HubRuby.", channel)
                await asyncio.sleep(15)
            else:
                await asyncio.sleep(60)


def billing_origin_valid(origin: str) -> bool:
    try:
        url = urlsplit(origin)
        return (
            url.scheme == "https"
            and bool(url.hostname)
            and url.username is None
            and url.password is None
            and url.path in {"", "/"}
            and not re.search(r"[\s\\?#]", origin)
        )
    except ValueError:
        return False
