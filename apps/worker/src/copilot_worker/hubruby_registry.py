"""Deliver changed CoRuby payers to HubRuby. PostgreSQL owns the retry state."""

import asyncio
import logging
import re
from contextlib import suppress
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import asyncpg
import httpx2

from copilot_worker import hubruby_bootstrap as bootstrap

log = logging.getLogger(__name__)
CHANNEL = "hubruby_account_changed"
DEADLINE = 15

# The payer, all of its verified typed sign-ins, and its current grants are
# projected locally. No link secret, account key or session is selected.
PROJECTION = """
select a.id, a.display_name,
  case when lower(split_part(a.email,'@',2)) in ('career-os.invalid','profiles.invalid')
       then null else a.email end as email,
  a.status, claims.principal_kind,claims.career_os_id,claims.via,claims.hub_link_id
from app.accounts a left join lateral (
  select split_part(i.subject,':',1) as principal_kind,
         substring(i.subject from position(':' in i.subject)+1) as career_os_id,
         'sign_in'::text as via,null::text as hub_link_id
    from app.account_identities i where i.account_id=a.id and i.provider='career_os'
      and i.realm='default' and (i.subject like 'user:_%' or i.subject like 'admin:_%')
  union all
  select case when i.external_kind in ('admin','super_admin') then 'admin'
              when i.external_kind='user' then 'user' end, i.external_id,'integration',
         case when i.external_kind is not null then i.hub_link_id end
    from app.integrations i where i.user_id=a.id and i.provider='career_os'
      and i.status='active' and nullif(i.external_id,'') is not null
      and (i.external_kind in ('admin','super_admin','user') or i.external_kind is null)
) claims on true
"""
PAYER = PROJECTION + " where a.id=$1 order by claims.via,claims.principal_kind,claims.career_os_id"


def endpoint(origin: str) -> str:
    try:
        target = urlsplit(origin)
        _ = target.port
    except ValueError:
        raise ValueError("Configure a valid HubRuby registry origin") from None
    if (
        not target.hostname
        or target.username is not None
        or target.password is not None
        or target.path not in ("", "/")
        or "?" in origin
        or "#" in origin
        or target.scheme not in ("http", "https")
        or any(c.isspace() for c in origin)
        or (target.scheme == "http" and target.hostname not in ("127.0.0.1", "::1", "localhost"))
    ):
        raise ValueError("Configure a trusted HTTPS HubRuby origin or loopback test origin")
    return origin.rstrip("/") + "/v1/internal/coruby/account-registry/"


@dataclass(frozen=True)
class Delivery:
    payer: UUID
    revision: int
    lease: UUID
    attempts: int
    rows: list[dict[str, Any]]


def reporting_row(record: asyncpg.Record, payer: UUID) -> dict[str, Any]:
    item = {
        key: record[key]
        for key in ("display_name", "email", "status", "principal_kind", "career_os_id", "via")
    }
    item["account_id"] = str(payer)
    if record["hub_link_id"] is not None:
        item["hub_link_id"] = record["hub_link_id"]
    return item


async def claim(conn: asyncpg.Connection) -> Delivery | None:
    lease = uuid4()
    async with conn.transaction():
        row = await conn.fetchrow(
            """with next as (
                 select account_id from app.hubruby_account_delivery
                 where available_at <= clock_timestamp() order by available_at, account_id
                 limit 1 for update skip locked
               ) update app.hubruby_account_delivery q set lease_id=$1,
                 available_at=clock_timestamp()+interval '45 seconds',
                 attempts=least(q.attempts,30)+1
               from next where q.account_id=next.account_id
               returning q.account_id,q.revision,q.attempts""",
            lease,
        )
        if row is None:
            return None
        payer = row["account_id"]
        # Holding the per-payer revision lock during this single read prevents
        # a source transaction from committing a newer payload under this revision.
        rows = [reporting_row(record, payer) for record in await conn.fetch(PAYER, payer)]
        return Delivery(payer, row["revision"], lease, row["attempts"], rows)


async def deliver(
    conn: asyncpg.Connection, client: httpx2.AsyncClient, url: str, job: Delivery
) -> None:
    status = 0
    accepted = None
    try:
        async with asyncio.timeout(DEADLINE):
            async with client.stream(
                "PUT",
                url + str(job.payer),
                json={
                    "revision": job.revision,
                    "deleted": not job.rows,
                    "rows": job.rows,
                },
            ) as response:
                status = response.status_code
                if status == 204:
                    header = response.headers.get("X-HubRuby-Payer-Revision", "")
                    if re.fullmatch(r"[1-9][0-9]{0,18}", header):
                        parsed = int(header)
                        if parsed <= 2**63 - 1:
                            accepted = parsed
    except (httpx2.HTTPError, TimeoutError, bootstrap.BootstrapError):
        pass
    # A stale response or an expired lease cannot acknowledge a newer change.
    where = " where account_id=$1 and revision=$2 and lease_id=$3"
    args = (job.payer, job.revision, job.lease)
    conflict = status == 409 or (accepted is not None and accepted > job.revision)
    if accepted == job.revision or conflict:
        updated = await conn.execute(
            "update app.hubruby_account_delivery set available_at=null,lease_id=null,conflict=$4"
            + where,
            *args,
            conflict,
        )
        if conflict and updated == "UPDATE 1":
            log.error("HubRuby registry revision conflict; inspect blocked deliveries")
        return
    delay = min(300, 2 ** min(job.attempts, 9))
    await conn.execute(
        "update app.hubruby_account_delivery set lease_id=null,"
        "available_at=clock_timestamp()+$4::int*interval '1 second'" + where,
        *args,
        delay,
    )
    log.warning("HubRuby registry change awaits a matching acknowledgement (HTTP %d)", status)


async def listen(conn: asyncpg.Connection, client: httpx2.AsyncClient, url: str) -> None:
    wake = asyncio.Event()

    def notified(*_: object) -> None:
        wake.set()

    conn.add_termination_listener(notified)
    # Register before the startup drain so a commit cannot race the idle wait.
    await conn.add_listener(CHANNEL, notified)
    while not conn.is_closed():
        wake.clear()
        job = await claim(conn)
        if job:
            await deliver(conn, client, url, job)
            continue
        delay = await conn.fetchval(
            "select extract(epoch from min(available_at)-clock_timestamp())::float8 "
            "from app.hubruby_account_delivery where available_at is not null"
        )
        if delay is not None and delay <= 0:
            await asyncio.sleep(0.05)  # Another worker briefly holds the ready row.
            continue
        # Idle listeners have no deadline unless a pending retry or abandoned lease does.
        with suppress(TimeoutError):
            await asyncio.wait_for(wake.wait(), timeout=delay)


async def run(
    dsn: str, url: str, token: str | None, *, workload: bool = False, confirm_empty: bool = False
) -> None:
    async with (
        httpx2.AsyncClient(
            headers={"Authorization": "Bearer " + token} if token and not workload else {},
            event_hooks={"request": [bootstrap.WorkloadIdentity().attach]} if workload else {},
            follow_redirects=False,
            trust_env=False,
            timeout=DEADLINE,
        ) as client,
        asyncio.TaskGroup() as group,
    ):
        if workload:
            group.create_task(bootstrap.ensure_baseline(dsn, client, confirm_empty=confirm_empty))
        delay = 1
        while True:
            conn = None
            try:
                conn = await asyncpg.connect(dsn, timeout=10)
                await listen(conn, client, url)
                delay = 1
            except (asyncpg.PostgresError, asyncpg.InterfaceError, OSError, TimeoutError):
                log.warning("HubRuby registry listener unavailable; reconnecting")
            finally:
                if conn is not None:
                    conn.terminate()
            await asyncio.sleep(delay)
            delay = min(60, delay * 2)
