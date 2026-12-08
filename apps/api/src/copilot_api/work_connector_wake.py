"""Cross-replica wakeups for paired laptops. Postgres remains the source of truth."""

import asyncio
from uuid import UUID

from valkey.exceptions import ValkeyError

from copilot_core.valkey_client import Valkey, text

# XREAD's bounded wait stays below the API Valkey client's socket timeout. One
# short-lived entry retains a wake that races with starting the blocking read.
_PUBLISH = """
redis.call('XADD', KEYS[1], 'MAXLEN', '=', 1, '*', 'wake', '1')
return redis.call('EXPIRE', KEYS[1], 60)
"""


def key(connector_id: UUID, question_id: UUID | None = None) -> str:
    return f"work-connector:{{{connector_id}}}:{question_id or 'queue'}"


async def notify(valkey: Valkey, channel: str) -> None:
    """Signal only committed data. The broker never receives tokens or question contents."""
    try:
        async with asyncio.timeout(0.25):
            await valkey.eval(_PUBLISH, 1, channel)
    except (TimeoutError, OSError, ValkeyError):
        pass


async def cursor(valkey: Valkey, channel: str) -> str | None:
    try:
        async with asyncio.timeout(0.25):
            latest = await valkey.xrevrange(channel, count=1)
            return text(latest[0][0]) if latest else "0-0"
    except (TimeoutError, OSError, ValkeyError):
        return None


async def wait(valkey: Valkey, channel: str, since: str) -> bool:
    """Return after any wake after the cursor, or the heartbeat timeout."""
    try:
        async with asyncio.timeout(4):
            await valkey.xread({channel: since}, count=1, block=3000)
        return True
    except (TimeoutError, OSError, ValkeyError):
        return False
