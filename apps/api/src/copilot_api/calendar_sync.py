"""Coordinate provider refreshes across API workers without storing calendar contents in Valkey."""

import asyncio
import json
import secrets
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder

from copilot_core.valkey_client import Valkey, text

COOLDOWN_SECONDS = 300
REFRESH_TIMEOUT_SECONDS = 600
JOIN_SECONDS = 3

# Join an existing provider read before considering the automatic cooldown. The keys
# share the hash slot of the existing cooldown key, including during a rolling upgrade.
_START = """
local pause = redis.call('TTL', KEYS[3])
if pause >= 0 then return {'provider', math.max(1,pause)} end
local running = redis.call('GET', KEYS[2])
if running then return {'join',running} end
local cooldown = redis.call('TTL', KEYS[1])
if ARGV[2]=='auto' and cooldown >= 0 then return {'cooldown',math.max(1,cooldown)} end
redis.call('SET',KEYS[1],'1','EX',ARGV[3])
redis.call('SET',KEYS[2],ARGV[1],'EX',ARGV[4])
return {'start',0}
"""

_FINISH = """
if redis.call('GET',KEYS[2]) ~= ARGV[1] then return 0 end
local pause = tonumber(ARGV[3])
if pause > 0 then
  redis.call('SET',KEYS[3],'1','EX',pause)
  if redis.call('TTL',KEYS[1]) < pause then redis.call('SET',KEYS[1],'1','EX',pause) end
end
redis.call('SET',KEYS[4],ARGV[2],'EX',15)
return redis.call('DEL',KEYS[2])
"""


async def run_sync(
    store: Valkey,
    connection_id: UUID,
    manual: bool,
    selected: list[str],
    refresh: Callable[[], Awaitable[dict[str, Any]]],
) -> dict[str, Any]:
    cooldown = f"calendar:sync:{connection_id}"
    prefix = f"{{{cooldown}}}"
    flight, pause = prefix + ":running", prefix + ":provider"
    token = secrets.token_hex(16)
    action, value = await store.eval(
        _START,
        3,
        cooldown,
        flight,
        pause,
        token,
        "manual" if manual else "auto",
        COOLDOWN_SECONDS,
        REFRESH_TIMEOUT_SECONDS + 30,
    )
    match text(action):
        case "provider" | "cooldown":
            message = (
                "Calendar provider rate limit; try again later"
                if text(action) == "provider"
                else "Calendar sync is on cooldown"
            )
            raise HTTPException(429, message, headers={"Retry-After": text(value)})
        case "join":
            result_key = f"{prefix}:result:{text(value)}"
            try:
                async with asyncio.timeout(JOIN_SECONDS):
                    while not (raw := await store.get(result_key)):  # noqa: ASYNC110 - producer can be another process
                        await asyncio.sleep(0.1)
            except TimeoutError:
                return {"sync_in_progress": True}
            outcome = json.loads(raw)
            if "error" in outcome:
                raise HTTPException(**outcome["error"])
            return {**outcome["result"], "selected_calendars": selected}
        case "start":
            pass
        case _:
            raise RuntimeError("Unexpected calendar refresh coordination result")

    # An interrupted producer releases its lease and tells any joined clients to retry.
    outcome: dict[str, Any] = {
        "error": {"status_code": 503, "detail": "Calendar sync was interrupted; try again"}
    }
    retry_after = 0
    try:
        async with asyncio.timeout(REFRESH_TIMEOUT_SECONDS):
            result = await refresh()
        # Cached calendar identifiers can be addresses. Joined requests already read
        # their own selection under account RLS, so only publish the completion metadata.
        fields = (
            "selection_synced",
            "event_count",
            "synced_at",
            "sync_warning",
            "outlook_shared_consent_required",
        )
        outcome = {"result": {key: result[key] for key in fields if key in result}}
        return result
    except HTTPException as failure:
        outcome = {
            "error": {
                "status_code": failure.status_code,
                "detail": failure.detail,
                "headers": failure.headers,
            }
        }
        if failure.status_code == 429 and failure.headers:
            retry_after = int(failure.headers.get("Retry-After", "0"))
        raise
    except TimeoutError:
        outcome = {
            "error": {"status_code": 504, "detail": "Calendar provider timed out; try again"}
        }
        raise HTTPException(504, outcome["error"]["detail"]) from None
    finally:
        await store.eval(
            _FINISH,
            4,
            cooldown,
            flight,
            pause,
            f"{prefix}:result:{token}",
            token,
            json.dumps(jsonable_encoder(outcome)),
            retry_after,
        )
