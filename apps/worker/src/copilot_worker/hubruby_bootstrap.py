"""Attested delivery from the production VM and its one-time consistent baseline."""

import asyncio
import hashlib
import json
import logging
import re
from time import monotonic

import asyncpg
import httpx2

log = logging.getLogger(__name__)
HUB = "https://career-os-backend-27mjonenmq-ue.a.run.app"
AUDIENCE = HUB + "/v1/internal/coruby/account-registry"
IDENTITY = "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/identity"
MAX_ROWS = 20_000
CAPTURE = """
select r.rolbypassrls and current_user='app_system' and not pg_is_in_recovery()
   and (select count(distinct c.relname)=3 from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid=t.tgrelid
        join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        join pg_catalog.pg_proc p on p.oid=t.tgfoid
        join pg_catalog.pg_namespace f on f.oid=p.pronamespace
        where n.nspname='app' and c.relname in ('accounts','account_identities','integrations')
          and t.tgname='xruby_account_registry_change' and not t.tgisinternal
          and t.tgenabled in ('O','A') and t.tgtype=29 and t.tgqual is null
          and t.tgattr=''::int2vector and f.nspname='app'
          and p.proname='capture_hubruby_account_change' and p.pronargs=0)
from pg_catalog.pg_roles r where r.rolname=current_user
"""


class BootstrapError(RuntimeError):
    """Operator-safe error text, without request contents."""


class WorkloadIdentity:
    def __init__(self):
        self._token = ""
        self._expires = 0.0
        self._lock = asyncio.Lock()

    async def attach(self, request):
        if not str(request.url).startswith(AUDIENCE + "/"):
            raise BootstrapError("Invalid HubRuby registry destination.")
        async with self._lock:
            if monotonic() >= self._expires:
                async with httpx2.AsyncClient(
                    trust_env=False, follow_redirects=False, timeout=5
                ) as metadata:
                    response = await metadata.get(
                        IDENTITY,
                        params={"audience": AUDIENCE, "format": "full"},
                        headers={"Metadata-Flavor": "Google"},
                    )
                if (
                    response.status_code != 200
                    or response.headers.get("Metadata-Flavor") != "Google"
                    or len(response.content) > 12000
                    or not re.fullmatch(
                        rb"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", response.content
                    )
                ):
                    raise BootstrapError("CoRuby workload identity is unavailable.")
                self._token = response.content.decode("ascii")
                self._expires = monotonic() + 120
            request.headers["X-CoRuby-Workload-Identity"] = self._token


def is_production_pair(settings):
    return (
        settings.env in ("staging", "prod")
        and settings.key_provider == "gcp_kms"
        and (settings.career_os_url or "").rstrip("/") == HUB
    )


def manifest_digest(rows):
    accounts, claims = {}, set()
    for row in rows:
        key = row["account_id"]
        accounts[key] = (row["display_name"], row["email"], row["status"])
        if row["via"] is not None:
            claim = (key, row["principal_kind"] or "untyped", row["career_os_id"], row["via"])
            claims.add((*claim, row["hub_link_id"]) if row.get("hub_link_id") else claim)
    canonical = json.dumps(
        [sorted(accounts.items()), sorted(claims)], separators=(",", ":"), ensure_ascii=True
    )
    return hashlib.sha256(canonical.encode("ascii")).hexdigest()


async def source_manifest(dsn, *, confirm_empty):
    from copilot_worker.hubruby_registry import PROJECTION, reporting_row

    conn = await asyncpg.connect(dsn, timeout=8)
    try:
        async with conn.transaction(isolation="repeatable_read", readonly=True):
            await conn.execute("SET LOCAL statement_timeout='30s'")
            if await conn.fetchval(CAPTURE) is not True:
                raise BootstrapError(
                    "The primary account database and three capture triggers are required."
                )
            observed = await conn.fetchval("select transaction_timestamp()")
            number = await conn.fetchval(
                "select count(*) from (select id from app.accounts limit $1) snapshot", MAX_ROWS + 1
            )
            if number > MAX_ROWS or (number == 0 and not confirm_empty):
                raise BootstrapError("Account count outside the approved migration bounds.")
            records = await conn.fetch(PROJECTION + " limit $1", MAX_ROWS + 1)
            if len(records) > MAX_ROWS or len({r["id"] for r in records}) != number:
                raise BootstrapError("Incomplete CoRuby account manifest.")
            rows = [reporting_row(r, r["id"]) for r in records]
    finally:
        await conn.close(timeout=5)
    return {
        "observed_at": observed.isoformat(),
        "account_count": number,
        "row_count": len(rows),
        "digest": manifest_digest(rows),
        "confirm_empty": confirm_empty,
        "rows": rows,
    }


def completed(receipt):
    return (
        isinstance(receipt, dict)
        and receipt.get("state") == "completed"
        and type(receipt.get("generation")) is int
        and receipt.get("generation") == 1
        and type(receipt.get("accounts")) is int
        and receipt["accounts"] >= 0
        and isinstance(receipt.get("sha256"), str)
        and re.fullmatch("[a-f0-9]{64}", receipt["sha256"]) is not None
    )


async def bootstrap_once(dsn, client, *, confirm_empty=False):
    url = AUDIENCE + "/bootstrap"
    status = await client.get(url)
    if status.status_code != 200:
        raise BootstrapError(f"HubRuby migration status unavailable (HTTP {status.status_code}).")
    receipt = status.json()
    if completed(receipt):
        return receipt
    if receipt != {"state": "pending"}:
        raise BootstrapError("Unrecognized HubRuby migration receipt.")
    snapshot = await source_manifest(dsn, confirm_empty=confirm_empty)
    body = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode()
    if len(body) > 24 * 1024 * 1024:
        raise BootstrapError("The complete migration exceeds the payload limit.")
    result = await client.post(
        url, content=body, headers={"Content-Type": "application/json"}, timeout=100
    )
    if result.status_code != 200:
        raise BootstrapError(f"HubRuby did not accept the baseline (HTTP {result.status_code}).")
    receipt = result.json()
    if (
        not completed(receipt)
        or receipt["accounts"] != snapshot["account_count"]
        or receipt["sha256"] != snapshot["digest"]
    ):
        raise BootstrapError("The migration receipt differs from the submitted manifest.")
    return receipt


async def ensure_baseline(dsn, client, *, confirm_empty=False):
    delay = 5
    while True:
        try:
            result = await bootstrap_once(dsn, client, confirm_empty=confirm_empty)
            log.info("HubRuby baseline is complete (%d accounts)", result["accounts"])
            return
        except BootstrapError as exc:
            log.warning("HubRuby account baseline pending: %s", exc)
        except (httpx2.HTTPError, asyncpg.PostgresError, OSError, TimeoutError, ValueError):
            log.warning("HubRuby account baseline unavailable; retrying")
        await asyncio.sleep(delay)
        delay = min(delay * 2, 300)


async def release_status():
    """Read the receipt through the worker's normal workload identity after a deployment."""
    from copilot_worker.config import WorkerSettings

    settings = WorkerSettings()
    if settings.hubruby_registry_paused:
        print("CoRuby directory delivery is explicitly paused.")
        return 0
    if not is_production_pair(settings) or (
        settings.hubruby_registry_url and settings.hubruby_registry_url.rstrip("/") != HUB
    ):
        print("This deployment does not use the production HubRuby workload connection.")
        return 0
    async with httpx2.AsyncClient(
        trust_env=False,
        follow_redirects=False,
        timeout=8,
        event_hooks={"request": [WorkloadIdentity().attach]},
    ) as client:
        until = monotonic() + 180
        while monotonic() < until:
            try:
                response = await client.get(AUDIENCE + "/bootstrap")
                if response.status_code == 200 and completed(response.json()):
                    print("HubRuby confirmed the one-time account migration.")
                    return 0
            except (httpx2.HTTPError, BootstrapError, ValueError):
                pass
            await asyncio.sleep(5)
    print("HubRuby migration is pending. The worker will retry.")
    return 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(release_status()))
