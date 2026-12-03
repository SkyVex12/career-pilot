"""Valkey state, events and log streams (ARCHITECTURE.md, "Valkey key design").

Writes for a live session go through `SessionWriter`, an in-memory buffer drained by one task:
- Every batch runs as one Lua script that first checks `sess:{sid}:lease` still names this
  gateway task. A task that lost the session to a resume elsewhere can therefore never write
  into it again (fencing); the writer reports the loss and the session stops.
- Server messages go to `sess:{sid}:events` with the stream id `<seq>-0`, so a resume replays
  with XRANGE from `<last_seq + 1>-0`, and Valkey itself rejects a seq that goes backwards.
- When Valkey is unavailable, the writer retries from a bounded memory buffer. Retained
  history is never evicted: exceeding its limit fails the session explicitly, while already
  accepted entries remain buffered for a final drain.
"""

import asyncio
import json
import logging
import time
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, cast
from uuid import UUID, uuid4

import asyncpg
import valkey.asyncio as valkey_async
from valkey.asyncio.cluster import ValkeyCluster
from valkey.exceptions import ConnectionError as ValkeyConnectionError
from valkey.exceptions import TimeoutError as ValkeyTimeoutError

from copilot_core import keys
from copilot_core.knowledge import LiveChunk, LiveIndex
from copilot_core.packs import Digest, SessionPack
from copilot_gateway.admission import DurableSession, WriterOwnershipLost
from copilot_gateway.config import Settings

log = logging.getLogger(__name__)

UNAVAILABLE = (ValkeyConnectionError, ValkeyTimeoutError, ConnectionError, OSError)

# valkey-py types its commands as "value or awaitable" for the sync and async clients alike,
# so the client is used untyped here and results are cast where they are read.
type Client = Any

APPEND_LUA = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {0, ''} end
if redis.call('HGET', KEYS[4], '_append_batch_id') == ARGV[3] then
  return {1, redis.call('HGET', KEYS[4], '_append_log_id') or ''}
end
local p = cjson.decode(ARGV[2])
for _, e in ipairs(p.events) do
  redis.call('XADD', KEYS[2], 'MAXLEN', '~', p.maxlen, e[1] .. '-0', 'm', e[2])
end
local last = ''
for _, entry in ipairs(p.log) do
  last = redis.call('XADD', KEYS[3], '*', 'e', entry)
end
if #p.state > 0 then
  redis.call('HSET', KEYS[4], unpack(p.state))
end
redis.call('HSET', KEYS[4], '_append_batch_id', ARGV[3], '_append_log_id', last)
if #p.events > 0 then redis.call('EXPIRE', KEYS[2], p.ttl) end
redis.call('EXPIRE', KEYS[4], p.ttl)
return {1, last}
"""

RENEW_LUA = """
local holder = redis.call('GET', KEYS[1])
if holder == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if not holder and redis.call('EXISTS', KEYS[2]) == 1 and
   redis.call('HGET', KEYS[2], 'status') ~= 'ended' then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 2
end
return 0
"""

RESUME_LEASE_LUA = """
if redis.call('EXISTS', KEYS[2]) == 0 or
   redis.call('HGET', KEYS[2], 'status') == 'ended' then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
"""

EXPIRE_IF_LUA = """
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return 0
"""

# The host's view snapshot for guests, fenced like every other write of the session.
PUT_VIEW_LUA = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
return 1
"""

DEL_IF_LUA = """
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
"""


CLAIM_ACTIVE_LUA = """
local current = redis.call('GET', KEYS[1])
if current then return current end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return ''
"""

REPLACE_ACTIVE_LUA = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
"""


def make_client(settings: Settings) -> Client:
    opts: dict[str, Any] = {"socket_timeout": 1.0, "socket_connect_timeout": 1.0}
    if settings.valkey_cluster:
        return ValkeyCluster.from_url(settings.valkey_url, **opts)
    return valkey_async.Valkey.from_url(settings.valkey_url, **opts)


def make_blocking_client(settings: Settings) -> Client:
    """For blocking stream reads (guest seats) only: a socket timeout past the longest block,
    and connections of its own, so a read that waits never holds one the session's writes
    need."""
    timeout = settings.seat_block_ms / 1000 + 4.0
    opts: dict[str, Any] = {"socket_timeout": timeout, "socket_connect_timeout": 1.0}
    if settings.valkey_cluster:
        return ValkeyCluster.from_url(settings.valkey_url, **opts)
    return valkey_async.Valkey.from_url(settings.valkey_url, **opts)


def _s(value: Any) -> str:
    return value.decode() if isinstance(value, bytes) else str(value)


class LeaseLostError(Exception):
    pass


class RetainedLogOverflowError(Exception):
    """The session cannot accept more retained history without exceeding its memory budget."""


class GatewayStore:
    """Valkey access shared by all sessions on this gateway task."""

    def __init__(self, client: Client, settings: Settings, blocking: Client | None = None) -> None:
        self.client = client
        # Blocking stream reads (guest seats) go through their own client when one is given.
        self.blocking = blocking if blocking is not None else client
        self.settings = settings
        self._append = client.register_script(APPEND_LUA)
        self._renew = client.register_script(RENEW_LUA)
        self._resume_lease = client.register_script(RESUME_LEASE_LUA)
        self._del_if = client.register_script(DEL_IF_LUA)
        self._expire_if = client.register_script(EXPIRE_IF_LUA)
        self._put_view = client.register_script(PUT_VIEW_LUA)
        self._claim_active = client.register_script(CLAIM_ACTIVE_LUA)
        self._replace_active = client.register_script(REPLACE_ACTIVE_LUA)

    async def ping(self) -> bool:
        try:
            return bool(await self.client.ping())  # pyright: ignore[reportUnknownMemberType]
        except UNAVAILABLE:
            return False

    # One live session per user.

    async def claim_active(self, uid: UUID, sid: UUID) -> str | None:
        """Claim the user's live-session slot; returns the other session id if it is taken."""
        key = keys.user_active_session(uid)
        current = _s(
            await self._claim_active(keys=[key], args=[str(sid), self.settings.state_ttl_s])
        )
        return current or None

    async def replace_active(self, uid: UUID, old_sid: str, sid: UUID) -> bool:
        """Take the slot from a stale session, only if it still names that session."""
        key = keys.user_active_session(uid)
        return bool(
            await self._replace_active(
                keys=[key], args=[old_sid, str(sid), self.settings.state_ttl_s]
            )
        )

    async def refresh_active(self, uid: UUID, sid: UUID) -> bool:
        """Extend the slot's TTL, only while it still names this session."""
        key = keys.user_active_session(uid)
        return bool(await self._expire_if(keys=[key], args=[str(sid), self.settings.state_ttl_s]))

    async def set_active(self, uid: UUID, sid: UUID) -> None:
        await self.client.set(keys.user_active_session(uid), str(sid), ex=self.settings.state_ttl_s)

    async def release_active(self, uid: UUID, sid: UUID) -> None:
        await self._del_if(keys=[keys.user_active_session(uid)], args=[str(sid)])

    # Lease: the task holding the live connection.

    async def take_lease(self, sid: UUID, task_id: str) -> None:
        """Take the lease even from another task: the newest connection wins."""
        ttl_ms = int(self.settings.lease_ttl_s * 1000)
        await self.client.set(keys.sess_lease(sid), task_id, px=ttl_ms)

    async def take_resume_lease(self, sid: UUID, task_id: str) -> bool:
        """Take over only while the same-slot state still exists and has not ended."""
        ttl_ms = int(self.settings.lease_ttl_s * 1000)
        return bool(
            await self._resume_lease(
                keys=[keys.sess_lease(sid), keys.sess_state(sid)], args=[task_id, ttl_ms]
            )
        )

    async def lease_holder(self, sid: UUID | str) -> str | None:
        value = await self.client.get(keys.sess_lease(sid))
        return None if value is None else _s(value)

    async def renew_lease(self, sid: UUID, task_id: str) -> bool:
        """Renew, or retake after an outage let it expire; False when another task holds it."""
        ttl_ms = int(self.settings.lease_ttl_s * 1000)
        result = await self._renew(
            keys=[keys.sess_lease(sid), keys.sess_state(sid)], args=[task_id, ttl_ms]
        )
        return int(cast(int, result)) != 0

    async def release_lease(self, sid: UUID, task_id: str) -> None:
        await self._del_if(keys=[keys.sess_lease(sid)], args=[task_id])

    # Session state and events.

    async def load_state(self, sid: UUID | str) -> dict[str, str]:
        raw = await self.client.hgetall(keys.sess_state(sid))  # pyright: ignore[reportUnknownMemberType]
        return {_s(k): _s(v) for k, v in cast(dict[Any, Any], raw).items()}

    async def events_after(self, sid: UUID, seq: int) -> list[tuple[int, str]]:
        entries = await self.client.xrange(keys.sess_events(sid), min=f"{seq + 1}-0", max="+")
        out: list[tuple[int, str]] = []
        for entry_id, fields in cast(list[tuple[Any, dict[Any, Any]]], entries):
            message = fields.get(b"m", fields.get("m"))
            out.append((int(_s(entry_id).split("-")[0]), _s(message)))
        return out

    async def last_event_seq(self, sid: UUID) -> int:
        entries = await self.client.xrevrange(keys.sess_events(sid), count=1)
        entries = cast(list[tuple[Any, Any]], entries)
        return int(_s(entries[0][0]).split("-")[0]) if entries else 0

    async def append(
        self,
        sid: UUID,
        task_id: str,
        events: list[tuple[int, str]],
        log_entries: list[str],
        state: Mapping[str, str],
        *,
        batch_id: str | None = None,
    ) -> str:
        """One fenced batch; its stable ID recovers an acknowledgement lost in transport.

        The writer serializes batches, so one receipt in the existing state hash suffices.
        A retry still checks the lease before consulting that receipt.
        """
        flat: list[str] = []
        for k, v in state.items():
            flat += [k, v]
        payload = json.dumps(
            {
                "events": [[str(seq), m] for seq, m in events],
                "log": log_entries,
                "state": flat,
                "maxlen": self.settings.events_maxlen,
                "ttl": self.settings.state_ttl_s,
            },
            separators=(",", ":"),
        )
        result = cast(
            list[Any],
            await self._append(
                keys=[
                    keys.sess_lease(sid),
                    keys.sess_events(sid),
                    keys.sess_log(sid),
                    keys.sess_state(sid),
                ],
                args=[task_id, payload, batch_id or str(uuid4())],
            ),
        )
        if int(result[0]) == 0:
            raise LeaseLostError(str(sid))
        return _s(result[1])

    async def end_session(self, sid: UUID, task_id: str) -> None:
        await self.mark_ended(sid, "ended")
        await self.release_lease(sid, task_id)

    async def mark_ended(self, sid: UUID | str, reason: str) -> None:
        await self.client.hset(
            keys.sess_state(sid),
            mapping={"status": "ended", "ended_reason": reason, "updated_at": str(time.time())},
        )

    # Guest seats (ARCHITECTURE.md, "Guest seats").

    async def put_view(self, sid: UUID, task_id: str, view: str) -> bool:
        """Write the guests' view snapshot, only while this task holds the session."""
        result = await self._put_view(
            keys=[keys.sess_lease(sid), keys.sess_view(sid)],
            args=[task_id, view, self.settings.state_ttl_s],
        )
        return int(cast(int, result)) == 1

    async def get_view(self, sid: UUID | str) -> str | None:
        raw = await self.client.get(keys.sess_view(sid))
        return None if raw is None else _s(raw)

    async def has_seats(self, sid: UUID | str) -> bool:
        return bool(await self.client.exists(keys.sess_seats(sid)))

    async def read_ctl(
        self, sid: UUID, after: str, block_ms: int
    ) -> list[tuple[str, dict[str, str]]]:
        """Entries of the session's control stream after `after`, waiting up to block_ms."""
        reply = await self.blocking.xread({keys.sess_ctl(sid): after}, count=100, block=block_ms)
        out: list[tuple[str, dict[str, str]]] = []
        for _, entries in cast(list[tuple[Any, list[tuple[Any, dict[Any, Any]]]]], reply or []):
            for entry_id, fields in entries:
                out.append((_s(entry_id), {_s(k): _s(v) for k, v in fields.items()}))
        return out

    async def add_ctl(self, sid: UUID | str, fields: Mapping[str, str]) -> None:
        key = keys.sess_ctl(sid)
        async with self.client.pipeline(transaction=False) as pipe:
            pipe.xadd(key, dict(fields), maxlen=1000, approximate=True)
            pipe.expire(key, self.settings.state_ttl_s)
            await pipe.execute()

    async def put_result(self, sid: UUID | str, seat_id: str, command_id: str, result: str) -> None:
        key = keys.sess_ctl_results(sid)
        async with self.client.pipeline(transaction=False) as pipe:
            pipe.xadd(
                key, {"s": seat_id, "c": command_id, "r": result}, maxlen=1000, approximate=True
            )
            pipe.expire(key, self.settings.state_ttl_s)
            await pipe.execute()

    async def stream_tail(self, sid: UUID | str) -> tuple[str, str]:
        """The last ids of the event and result streams ('0-0' when empty)."""
        ids: list[str] = []
        for key in (keys.sess_events(sid), keys.sess_ctl_results(sid)):
            entries = cast(list[tuple[Any, Any]], await self.client.xrevrange(key, count=1))
            ids.append(_s(entries[0][0]) if entries else "0-0")
        return ids[0], ids[1]

    async def read_feed(
        self, sid: UUID | str, events_after: str, results_after: str, block_ms: int
    ) -> tuple[list[tuple[str, str]], list[tuple[str, dict[str, str]]]]:
        """New host messages (entry id, JSON) and command results, waiting up to block_ms."""
        reply = await self.blocking.xread(
            {keys.sess_events(sid): events_after, keys.sess_ctl_results(sid): results_after},
            count=500,
            block=block_ms,
        )
        events: list[tuple[str, str]] = []
        results: list[tuple[str, dict[str, str]]] = []
        for stream, entries in cast(
            list[tuple[Any, list[tuple[Any, dict[Any, Any]]]]], reply or []
        ):
            name = _s(stream)
            for entry_id, fields in entries:
                f = {_s(k): _s(v) for k, v in fields.items()}
                if name == keys.sess_events(sid):
                    events.append((_s(entry_id), f.get("m", "")))
                else:
                    results.append((_s(entry_id), f))
        return events, results

    async def claim_seat_conn(self, seat_id: str, conn_id: str) -> None:
        await self.client.set(keys.seat_conn(seat_id), conn_id, ex=self.settings.state_ttl_s)

    async def seat_conn(self, seat_id: str) -> str | None:
        raw = await self.client.get(keys.seat_conn(seat_id))
        return None if raw is None else _s(raw)

    async def release_seat_conn(self, seat_id: str, conn_id: str) -> None:
        await self._del_if(keys=[keys.seat_conn(seat_id)], args=[conn_id])

    # Digest, packs and the exact-repeat cache.

    async def get_digest(self, uid: UUID) -> Digest | None:
        raw = await self.client.get(keys.digest(uid))
        return None if raw is None else Digest.model_validate_json(raw)

    async def get_pack(
        self, uid: UUID, job_id: UUID | None, mode: str, interview_id: UUID | None = None
    ) -> SessionPack | None:
        """The pack the index names for this call: the interview's, then the job's newest,
        then the mode's."""
        index_key = keys.pack_index(uid)
        pack_id = None
        if interview_id is not None:
            pack_id = await self.client.hget(index_key, f"interview:{interview_id}")  # pyright: ignore[reportUnknownMemberType]
        if pack_id is None and job_id is not None:
            pack_id = await self.client.hget(index_key, f"job:{job_id}")  # pyright: ignore[reportUnknownMemberType]
        if pack_id is None:
            pack_id = await self.client.hget(index_key, f"mode:{mode}")  # pyright: ignore[reportUnknownMemberType]
        if pack_id is None:
            return None
        return await self.get_pack_by_id(uid, _s(pack_id))

    async def pack_index(self, uid: UUID) -> dict[str, str]:
        raw = await self.client.hgetall(keys.pack_index(uid))  # pyright: ignore[reportUnknownMemberType]
        return {_s(k): _s(v) for k, v in cast(dict[Any, Any], raw).items()}

    async def get_pack_by_id(self, uid: UUID, pack_id: str) -> SessionPack | None:
        raw = await self.client.get(keys.pack(uid, pack_id))
        return None if raw is None else SessionPack.model_validate_json(raw)

    async def get_employer_pack(
        self, uid: UUID, employer_id: UUID, mode: str
    ) -> SessionPack | None:
        """The worker's newest pack for a company and mode (`employer:{id}:{mode}`)."""
        field = keys.employer_pack_field(employer_id, mode)
        pack_id = await self.client.hget(keys.pack_index(uid), field)  # pyright: ignore[reportUnknownMemberType]
        return None if pack_id is None else await self.get_pack_by_id(uid, _s(pack_id))

    async def get_knowledge(self, uid: UUID, employer_id: UUID) -> LiveIndex | None:
        """A company's document sections, as a worker opened them for live calls."""
        raw = await self.client.get(keys.knowledge(uid, employer_id))
        if raw is None:
            return None
        live = LiveIndex.model_validate_json(raw)
        if live.overflow and await self.client.hlen(keys.knowledge_bodies(uid, employer_id)) != len(
            live.overflow
        ):
            # A missing or independently evicted body hash needs a worker republish.
            # Keeping the original total marks this as an incomplete warm copy.
            live.overflow = []
        return live

    async def knowledge_bodies(
        self, uid: UUID, employer: UUID, ids: list[UUID]
    ) -> dict[UUID, LiveChunk]:
        rows = await self.client.hmget(keys.knowledge_bodies(uid, employer), [str(i) for i in ids])
        chunks: dict[UUID, LiveChunk] = {}
        for expected, raw in zip(ids, rows, strict=True):
            if raw is not None:
                chunk = LiveChunk.model_validate_json(raw)
                if chunk.id == expected and chunk.terms is None:
                    chunks[expected] = chunk
        return chunks

    async def put_session_pack(self, uid: UUID, pack: SessionPack, ttl_s: int) -> None:
        """A pack the gateway made for one session (rendered at start, or with the meeting's
        agenda), kept as long as the session state so a resume on any task finds it. The index
        stays the workers'."""
        data = pack.model_dump_json(by_alias=True, exclude_none=True)
        await self.client.set(keys.pack(uid, pack.pack_id), data, ex=ttl_s)

    async def qa_get(self, uid: UUID, qhash: str) -> dict[str, Any] | None:
        raw = await self.client.get(keys.qa(uid, qhash))
        return None if raw is None else cast(dict[str, Any], json.loads(raw))

    async def qa_put(self, uid: UUID, qhash: str, value: Mapping[str, Any]) -> None:
        await self.client.set(keys.qa(uid, qhash), json.dumps(value), ex=7 * 24 * 3600)


@dataclass
class _Batch:
    id: str
    events: list[tuple[int, str]]
    log: list[str]
    state: dict[str, str]


class SessionWriter:
    """Buffered, fenced writes for one session; see the module docstring."""

    def __init__(
        self,
        store: GatewayStore,
        sid: UUID,
        task_id: str,
        on_lost: Callable[[], None],
        on_availability: Callable[[bool], None] | None = None,
        buffer_max: int = 50_000,
        on_overflow: Callable[[RetainedLogOverflowError], None] | None = None,
    ) -> None:
        self.store = store
        self.sid = sid
        self.task_id = task_id
        self.on_lost = on_lost
        self.on_availability = on_availability
        self.on_overflow = on_overflow
        self.durable: DurableSession | None = None
        self.buffer_max = buffer_max
        self.events: deque[tuple[int, str]] = deque()
        self.log: deque[str] = deque()
        # Entries stay in this deque while append is in flight, so limits include both the
        # queued and in-flight data. Failed append attempts must not release this budget.
        self.retained_log_bytes = 0
        self.retention_error: RetainedLogOverflowError | None = None
        self.state: dict[str, str] = {}
        self.available = True
        self.last_log_id = ""
        self._wake = asyncio.Event()
        self._idle = asyncio.Event()
        self._idle.set()
        self.dropped_events = 0

    def event(self, seq: int, message: str) -> None:
        self.events.append((seq, message))
        while len(self.events) > self.buffer_max:  # an outage that long loses the oldest
            self.events.popleft()
            self.dropped_events += 1
        self._kick()

    def log_entry(self, entry: Mapping[str, Any]) -> None:
        if self.retention_error is not None:
            raise self.retention_error
        value = json.dumps(entry, separators=(",", ":"), default=str)
        size = len(value.encode("utf-8"))
        settings = self.store.settings
        if (
            len(self.log) >= settings.retained_log_max_entries
            or self.retained_log_bytes + size > settings.retained_log_max_bytes
        ):
            self.retention_error = RetainedLogOverflowError(
                f"retained history buffer exhausted for session {self.sid} "
                f"({len(self.log)} entries, {self.retained_log_bytes} bytes pending)"
            )
            if self.on_overflow is not None:
                self.on_overflow(self.retention_error)
            raise self.retention_error
        self.log.append(value)
        self.retained_log_bytes += size
        self._kick()

    def set_state(self, **fields: object) -> None:
        for k, v in fields.items():
            self.state[k] = v if isinstance(v, str) else json.dumps(v, default=str)
        self._kick()

    def _kick(self) -> None:
        self._idle.clear()
        self._wake.set()

    def pending(self) -> bool:
        return bool(self.events or self.log or self.state)

    async def drain(self, within_s: float) -> bool:
        """Wait for accepted writes; False on timeout or any rejected retained history."""
        try:
            await asyncio.wait_for(self._idle.wait(), within_s)
            return self.retention_error is None
        except TimeoutError:
            return False

    async def run(self) -> None:
        backoff = 0.1
        batch: _Batch | None = None
        while True:
            await self._wake.wait()
            self._wake.clear()
            while self.pending():
                if batch is None:
                    batch = _Batch(
                        id=str(uuid4()),
                        events=[self.events[i] for i in range(min(len(self.events), 200))],
                        log=[self.log[i] for i in range(min(len(self.log), 200))],
                        state=dict(self.state),
                    )
                try:
                    if self.durable is not None and batch.log:
                        async with self.durable.batch(batch.id, batch.log) as retained:
                            # Keep the parent lock bounded. No provider/model work runs in
                            # this transaction; only the one local retention transport call.
                            async with asyncio.timeout(0.75):
                                last = await self.store.append(
                                    self.sid,
                                    self.task_id,
                                    batch.events,
                                    retained,
                                    batch.state,
                                    batch_id=batch.id,
                                )
                    else:
                        last = await self.store.append(
                            self.sid,
                            self.task_id,
                            batch.events,
                            batch.log,
                            batch.state,
                            batch_id=batch.id,
                        )
                except (LeaseLostError, WriterOwnershipLost):
                    log.warning("session %s: lease lost, stopping writes", self.sid)
                    self.on_lost()
                    return
                except (*UNAVAILABLE, TimeoutError, asyncpg.PostgresError) as e:
                    if self.available:
                        log.warning("valkey unavailable (%s); buffering session %s", e, self.sid)
                        self.available = False
                        if self.on_availability:
                            self.on_availability(False)
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, 2.0)
                    continue
                backoff = 0.1
                if not self.available:
                    self.available = True
                    log.info("valkey back; session %s buffer flushed", self.sid)
                    if self.on_availability:
                        self.on_availability(True)
                # Replay events may be evicted while append awaits Valkey. Remove only
                # events that were actually acknowledged, preserving newer arrivals.
                if batch.events:
                    acknowledged_seq = batch.events[-1][0]
                    while self.events and self.events[0][0] <= acknowledged_seq:
                        self.events.popleft()
                for _ in batch.log:
                    self.retained_log_bytes -= len(self.log.popleft().encode("utf-8"))
                for k, v in batch.state.items():
                    if self.state.get(k) == v:
                        del self.state[k]
                if last:
                    self.last_log_id = last
                batch = None
            self._idle.set()
