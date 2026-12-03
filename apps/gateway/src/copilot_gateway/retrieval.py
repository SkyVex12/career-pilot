"""Live memory search for standups and meetings at a company (ARCHITECTURE.md, "Realtime
pipeline" step 4 and "Hybrid memory search").

Meeting questions cannot all be prepared ahead, so each question searches the chosen
company's memory while the detector runs. The gateway connects as `app_gateway` (read only,
under row-level security) to Postgres on the same host, and every query is scoped to the
session's user and employer:

- Full text starts at once on the question's text (a few ms locally). The fast pass waits for
  it at most `memory_fast_wait_ms` and gets what came back as a small `<memory>` block.
- The vector half waits for the question's embedding, which prepared-answer matching makes
  anyway (shared, one embedding call per text), then the hybrid query runs. The deep pass,
  which starts at confirmation, waits at most `memory_deep_wait_ms` for it, and otherwise takes
  the full-text results.

Each query has the `retrieval_budget_ms` budget; past it, or on any error, the pass goes on
without memory (ARCHITECTURE.md, "Failure modes": Aurora slow or down).
"""

import asyncio
import contextlib
import logging
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from uuid import UUID

import asyncpg

from copilot_core import knowledge
from copilot_core.db import user_tx
from copilot_core.workplace import Hit, search, vector_literal

log = logging.getLogger(__name__)

type VectorSource = Callable[[], Awaitable[list[float] | None]]
SECTION_CANDIDATE_TTL_S = 1.0


@dataclass
class SectionLookup:
    text: str
    ids: set[UUID]
    started: float
    task: asyncio.Task[dict[UUID, float]]


@dataclass
class Lookup:
    """One text's search: full text first, then the hybrid result."""

    text: str
    started: float
    fts: "asyncio.Task[list[Hit]]"
    full: "asyncio.Task[list[Hit]]"
    ms: dict[str, int] = field(default_factory=dict[str, int])

    def cancel(self) -> None:
        self.fts.cancel()
        self.full.cancel()


class CompanyMemory:
    """Search over one company's memory for one session."""

    def __init__(
        self,
        pool: asyncpg.Pool,
        user_id: UUID,
        employer_id: UUID,
        *,
        embedding_model: str | None,
        budget_ms: int,
        limit: int,
        cache_size: int = 32,
    ) -> None:
        self.pool = pool
        self.user_id = user_id
        self.employer_id = employer_id
        self.embedding_model = embedding_model
        self.budget_s = budget_ms / 1000
        self.limit = limit
        self.cache_size = cache_size
        self.lookups: OrderedDict[str, Lookup] = OrderedDict()
        self.failures = 0
        self.pending_sections: SectionLookup | None = None

    def lookup(
        self, text: str, vector: VectorSource | None, *, refresh_completed: bool = False
    ) -> Lookup:
        """Share one turn's in-flight lookup; a new candidate turn can refresh old results.

        Memory can change without a new digest or pack. Legacy callers retain the old
        per-session text cache; candidate preloading refreshes completed prior lookups.
        """
        found = self.lookups.get(text)
        if found is not None:
            if not refresh_completed or not (found.fts.done() and found.full.done()):
                self.lookups.move_to_end(text)
                return found
            self.lookups.pop(text)
        started = time.monotonic()
        fts = asyncio.create_task(self._query(text, None, "memory_fts_ms", started))

        async def full() -> list[Hit]:
            vec = None
            if vector is not None and self.embedding_model:
                with contextlib.suppress(Exception):
                    vec = await vector()
            if vec is None:
                return await fts
            return await self._query(text, vec, "memory_hybrid_ms", started)

        item = Lookup(text, started, fts, asyncio.create_task(full()))
        self.lookups[text] = item
        while len(self.lookups) > self.cache_size:
            _, old = self.lookups.popitem(last=False)
            old.cancel()
        return item

    async def _query(
        self, text: str, vector: list[float] | None, name: str, started: float
    ) -> list[Hit]:
        t = time.monotonic()
        try:
            async with asyncio.timeout(self.budget_s):
                async with user_tx(self.pool, self.user_id) as conn:
                    hits = await search(
                        conn, self.user_id, self.employer_id, text, vector,
                        self.embedding_model, limit=self.limit,
                    )  # fmt: skip
        except TimeoutError:
            self.failures += 1
            log.warning("memory search over its %d ms budget", int(self.budget_s * 1000))
            return []
        except (OSError, asyncpg.PostgresError) as e:
            self.failures += 1
            log.warning("memory search failed: %s", e)
            return []
        lookup = self.lookups.get(text)
        if lookup is not None:
            lookup.ms[name] = int((time.monotonic() - t) * 1000)
        return hits

    async def hits(self, text: str, vector: VectorSource | None, deep: bool,
                   wait_ms: int) -> tuple[list[Hit], dict[str, int]]:  # fmt: skip
        """What the search has for a pass within `wait_ms` from now: the hybrid result for
        the deep pass if it is in, else the full-text one, else nothing."""
        item = self.lookup(text, vector)
        waited = time.monotonic()
        first = item.full if deep else item.fts
        if not first.done():
            # wait() never raises for the task, and a cancel of this pass still goes through.
            await asyncio.wait({first}, timeout=wait_ms / 1000)
        stats = dict(item.ms)
        stats["memory_wait_ms"] = int((time.monotonic() - waited) * 1000)
        for task in (first, item.fts):
            if task.done() and not task.cancelled() and task.exception() is None:
                return task.result(), stats
        return [], stats

    def close(self) -> None:
        if self.pending_sections is not None:
            self.pending_sections.task.cancel()
            self.pending_sections = None
        for item in self.lookups.values():
            item.cancel()
        self.lookups.clear()

    def prepare_sections(self, text: str, ids: set[UUID]) -> None:
        """Start the fast pass's scoped read with this turn's detector."""
        if self.pending_sections is not None:
            self.pending_sections.task.cancel()
            self.pending_sections = None
        if ids:
            task = asyncio.create_task(self.section_sources(ids, int(self.budget_s * 1000)))
            self.pending_sections = SectionLookup(text, ids, time.monotonic(), task)

    async def fast_section_sources(
        self, text: str, ids: set[UUID], wait_ms: int
    ) -> dict[UUID, float]:
        pending = self.pending_sections
        if pending is None:
            return await self.section_sources(ids, wait_ms)
        self.pending_sections = None
        if (
            pending.text != text
            or pending.ids != ids
            or time.monotonic() - pending.started > SECTION_CANDIDATE_TTL_S
        ):
            pending.task.cancel()
            return await self.section_sources(ids, wait_ms)
        try:
            async with asyncio.timeout(wait_ms / 1000):
                return await pending.task
        except TimeoutError:
            return {}

    async def section_sources(self, chunk_ids: set[UUID], wait_ms: int) -> dict[UUID, float]:
        """Verify only candidates from the warm index against current approved source revisions."""
        if not chunk_ids:
            return {}
        try:
            async with asyncio.timeout(min(self.budget_s, wait_ms / 1000)):
                async with user_tx(self.pool, self.user_id) as conn:
                    rows = await conn.fetch(
                        "select k.id, s.source_updated_at from app.knowledge_chunks k "
                        "join app.work_session_documents($1,$2) s on s.document_id=k.document_id "
                        "join app.company_documents d on d.id=k.document_id "
                        " and d.current_revision_id=k.document_revision_id "
                        "where k.user_id=$1 and k.employer_id=$2 and k.id=any($3::uuid[])",
                        self.user_id,
                        self.employer_id,
                        list(chunk_ids),
                    )
        except TimeoutError:
            return {}
        except (OSError, asyncpg.PostgresError) as exc:
            log.warning("section eligibility lookup failed: %s", exc)
            return {}
        return {r["id"]: r["source_updated_at"].timestamp() for r in rows}

    async def section_ids(
        self, vector: VectorSource | None, limit: int, wait_ms: int
    ) -> list[UUID]:
        """The ids of the document sections nearest the question's vector, within `wait_ms`
        (the embedding included); none past it, on any error, or without an embedder. The
        gateway reads ids only: the sections' text is sealed, and it searches its own live
        copy by keyword."""
        if vector is None or not self.embedding_model:
            return []
        try:
            async with asyncio.timeout(wait_ms / 1000):
                vec = await vector()
                if vec is None:
                    return []
                async with user_tx(self.pool, self.user_id) as conn:
                    rows = await conn.fetch(
                        knowledge.SESSION_VECTOR_SQL, self.user_id, self.employer_id,
                        vector_literal(vec), self.embedding_model, limit,
                    )  # fmt: skip
        except TimeoutError:
            return []
        except (OSError, asyncpg.PostgresError) as e:
            self.failures += 1
            log.warning("section search failed: %s", e)
            return []
        return [r["id"] for r in rows]
