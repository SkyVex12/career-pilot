"""Short-lived encrypted delivery bodies. Persistent rows contain only random handles."""

import asyncio
import secrets

from fastapi import HTTPException
from valkey.exceptions import ValkeyError

from copilot_core.valkey_client import Valkey, text

# Actual account encryption key versions start at one. Zero identifies a memory handle.
MEMORY_VERSION = 0
TTL_SECONDS = 600


class DeliveryExpired(Exception):
    pass


class PrivateDelivery:
    def __init__(self, client: Valkey) -> None:
        self.client = client

    async def put(self, ciphertext: bytes, version: int) -> bytes:
        handle = secrets.token_bytes(24)
        try:
            async with asyncio.timeout(2):
                # Verify before every write. The ordinary cache persists snapshots and AOF.
                config = await self.client.config_get(
                    "save", "appendonly", "slowlog-log-slower-than"
                )
                config = {text(k): text(v) for k, v in config.items()}
                if (
                    config.get("save") != ""
                    or config.get("appendonly") != "no"
                    or config.get("slowlog-log-slower-than") != "-1"
                ):
                    raise HTTPException(
                        503, "Private delivery is unavailable. Retry when the relay is ready."
                    )
                await self.client.set(
                    "body:" + handle.hex(), version.to_bytes(4, "big") + ciphertext, ex=TTL_SECONDS
                )
        except (TimeoutError, OSError, ValkeyError) as exc:
            raise HTTPException(
                503, "Private delivery is unavailable. Retry when the relay is ready."
            ) from exc
        return handle

    async def get(self, handle: bytes) -> tuple[bytes, int]:
        try:
            async with asyncio.timeout(2):
                body = await self.client.get("body:" + handle.hex())
        except (TimeoutError, OSError, ValkeyError) as exc:
            raise HTTPException(
                503, "Private delivery is unavailable. Retry when the relay is ready."
            ) from exc
        if body is None:
            raise DeliveryExpired
        return body[4:], int.from_bytes(body[:4], "big")

    async def retire(self, handle: bytes) -> None:
        # Allow an in-flight reader to finish with its previous database snapshot.
        try:
            async with asyncio.timeout(0.25):
                await self.client.expire("body:" + handle.hex(), 15, lt=True)
        except (TimeoutError, OSError, ValkeyError):
            pass
