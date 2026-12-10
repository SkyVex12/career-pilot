"""Count canonical lanes on older HubRuby links that expose numeric-offset application pages."""

import asyncio
import hashlib
import hmac
import json
from collections import Counter
from collections.abc import Callable
from typing import Any, cast

from fastapi import HTTPException
from valkey.exceptions import ValkeyError

from copilot_api.deps import Services
from copilot_api.routes.career_os import (
    STAGES,
    Homes,
    client_of,
    obj,
    require_same_link,
    summary_out,
)
from copilot_api.tracker_pages import (
    LocalCatalog,
    Position,
    changed,
    digest,
    invalid,
    local_catalog,
    matches,
)
from copilot_core.auth import Principal


def flat_only() -> HTTPException:
    return HTTPException(501, "This HubRuby connection supports flat application pages")


MAX_OFFSET = 999_999  # The original connector accepts at most six decimal cursor digits.
WINDOW = 50
# The original scoped connector allows 60 requests per link per minute. Leave room for role
# opens and other reads even when several unusually large stages need more sparse probes.
MAX_READS = 36
HINT_SLOTS = 256
HINT_SECONDS = 180


def hint_identity(
    token: str,
    homes: Homes,
    selected: Principal,
    owner: str | None,
    query: str | None,
    provider: str,
) -> tuple[str, str]:
    # Include the live link, not just its user ID: reconnecting invalidates all prior hints.
    scope = json.dumps([str(homes.account.user_id), str(selected.user_id), owner, query, provider])
    identity = hmac.new(token.encode(), scope.encode(), hashlib.sha256).hexdigest()
    # Fixed slots bound memory even across arbitrary searches. A collision is just a cache miss.
    return f"tracker:legacy-counts:{int(identity[:8], 16) % HINT_SLOTS}", identity


async def previous_counts(svc: Services, key: str, identity: str) -> dict[str, int]:
    try:
        async with asyncio.timeout(0.15):
            raw = await svc.valkey.get(key)
        if raw:
            entry = obj(json.loads(raw))
            values = obj(entry.get("counts"))
            if (
                entry.get("scope") == identity
                and set(values) == set(STAGES)
                and all(type(n) is int and 0 <= n <= MAX_OFFSET + 1 for n in values.values())
            ):
                return values
    except (OSError, ValueError, TypeError, ValkeyError):
        pass
    return {}


async def remember_counts(svc: Services, key: str, identity: str, counts: dict[str, int]) -> None:
    try:
        async with asyncio.timeout(0.15):
            await svc.valkey.set(
                key, json.dumps({"scope": identity, "counts": counts}), ex=HINT_SECONDS
            )
    except (OSError, ValkeyError):
        pass


async def legacy_panels(
    svc: Services,
    homes: Homes,
    selected: Principal,
    token: str,
    owner: str | None,
    q: str | None,
    lane: str | None,
    limit: int,
    state: Position,
    scope: Callable[[str | None], str],
    first: dict[str, Any] | None,
    catalog: LocalCatalog | None = None,
) -> dict[str, Any]:
    if (first is not None and first.get("board") is not None) or (lane and lane not in STAGES):
        raise flat_only()
    own, saved = (
        catalog if catalog is not None else await local_catalog(svc, homes, selected, token, owner)
    )
    local = Counter(row["stage"] for row in own if matches(row["company"], row["role"], q))
    client = client_of(svc)
    concurrent = asyncio.Semaphore(3)
    reads = 1 if first is not None else 0

    def verified(
        data: dict[str, Any], stage: str | None, offset: int, size: int
    ) -> tuple[list[dict[str, Any]], bool]:
        if data.get("board") is not None or "next_cursor" not in data:
            raise flat_only()
        if not isinstance(data.get("items"), list):
            raise invalid()
        rows = [obj(i) for i in cast(list[Any], data["items"])]
        nxt = data["next_cursor"]
        if len(rows) > size or (
            nxt is not None and (str(offset + size) != nxt or len(rows) != size)
        ):
            raise flat_only()
        for row in rows:
            user = obj(row.get("user")).get("id")
            if not isinstance(user, str) or not user or (owner is not None and user != owner):
                raise invalid()
            if (
                not isinstance(row.get("id"), str)
                or row.get("stage") not in STAGES
                or (stage is not None and row["stage"] != stage)
            ):
                raise flat_only()
        if len({(r["user"]["id"], r["id"]) for r in rows}) != len(rows):
            raise invalid()
        return rows, nxt is not None

    if saved:
        # A complete source page accounts for moved/locally renamed cards and native roles.
        # When filtered, an absent source with a matching local label needs live resolution.
        if first is None:
            raise flat_only()
        rows, more = verified(first, None, 0, limit)
        if more:
            raise flat_only()
        if q:
            # The legacy provider matches one SQL substring. Its page cannot rule out
            # multi-word matches assembled across source and locally edited fields.
            term = q.strip()
            if len(term.split()) != 1 or "%" in term or "_" in term:
                raise flat_only()
            found = {(r["user"]["id"], r["id"]) for r in rows}
            if any(
                k not in found and matches(r["company"], r["role"], term) for k, r in saved.items()
            ):
                raise flat_only()
        visible = [lane] if lane else list(STAGES)
        merged: dict[str, dict[str, Any]] = {
            name: {"items": [], "total": local[name], "next_cursor": None} for name in visible
        }
        linked: set[str] = set()
        await homes.include({str(r["user"]["id"]) for r in rows})
        for raw in rows:
            key = (str(raw["user"]["id"]), str(raw["id"]))
            record = saved.get(key)
            entry = summary_out(
                {**raw, "board_list_id": raw["stage"]}, homes.of(key[0]), record, None, set(STAGES)
            )
            tracker = entry["pulled"]["tracker"] if record else raw
            stage = tracker["stage"]
            if record and record["user_id"] == selected.user_id:
                linked.add(str(record["id"]))
                if record["stage"] in merged and matches(record["company"], record["role"], q):
                    merged[record["stage"]]["total"] -= 1
            still_matches = (tracker["company"], tracker["role"]) == (
                raw["company"],
                raw["role"],
            ) or matches(tracker["company"], tracker["role"], q)
            if stage in merged and still_matches:
                merged[stage]["items"].append(entry)
                merged[stage]["total"] += 1
        await require_same_link(svc, homes.account, token)
        return {"board": None, "panels": merged, "linked_local_ids": sorted(linked)}

    async def read(stage: str | None, offset: int, size: int) -> tuple[list[dict[str, Any]], bool]:
        if offset < 0 or offset > MAX_OFFSET:
            raise flat_only()
        params = {"limit": str(size), "include_board": "true"}
        if offset:
            params["cursor"] = str(offset)
        if owner:
            params["user_id"] = owner
        if q:
            params["q"] = q
        if stage:
            params["stage"] = stage
        nonlocal reads
        async with concurrent:
            if reads >= MAX_READS:
                raise HTTPException(
                    501, "HubRuby count budget reached. Retry background counts in 60 seconds."
                )
            reads += 1
            data = await client.search(token, params)
        return verified(data, stage, offset, size)

    hint: dict[str, int] = {}
    checked_counts: dict[str, int] | None = None
    hint_key, identity = hint_identity(token, homes, selected, owner, q, client.base_url)

    async def count(stage: str, seed: tuple[list[dict[str, Any]], bool]) -> int:
        rows, more = seed
        if not more:
            return len(rows)
        # One-row probes bracket the terminal offset. Fetch the remaining gap once it fits
        # inside a normal page. This transfers bounded metadata even for thousands of cards.
        low = len(rows) + 1  # The cursor proves that at least one further row existed.
        high = min(low + WINDOW - 1, MAX_OFFSET)
        bounded = False
        while not bounded or high - low > WINDOW:
            if not bounded:
                offsets = sorted({high, min(4 * high, MAX_OFFSET)})
            elif high - low > 900:
                width = high - low
                offsets = [low + width // 3, low + (2 * width) // 3]
            else:
                offsets = [(high + low) // 2]
            probes = await asyncio.gather(*(read(stage, off, 1) for off in offsets))
            for index, (off, (one, another)) in enumerate(zip(offsets, probes, strict=True)):
                if not another and any(rows for rows, _ in probes[index + 1 :]):
                    raise changed()
                if not one:
                    high, bounded = off, True
                    break
                if not another:
                    return off + 1
                low = off + 2
            else:
                if not bounded:
                    if offsets[-1] == MAX_OFFSET:
                        raise flat_only()
                    high = min(4 * offsets[-1], MAX_OFFSET)
        if high < low:
            raise changed()
        if high == low:
            return low
        tail, another = await read(stage, low, high - low)
        if another:
            raise changed()
        return low + len(tail)

    async def lane_seed(stage: str) -> tuple[str, list[dict[str, Any]], int]:
        expected = hint.get(stage, 0)
        if expected > limit:
            seed, terminal = await asyncio.gather(
                read(stage, 0, limit), read(stage, expected - 1, WINDOW)
            )
            end, more = terminal
            if not seed[1]:
                if end:
                    raise changed()
                return stage, seed[0], len(seed[0])
            if end and not more:
                return stage, seed[0], expected - 1 + len(end)
            if not end:
                # A small deletion can also be verified in one additional terminal window.
                start = max(len(seed[0]), expected - WINDOW)
                end, more = await read(stage, start, WINDOW)
                if end and not more:
                    return stage, seed[0], start + len(end)
        else:
            seed = await read(stage, 0, limit)
        return stage, seed[0], await count(stage, seed)

    async def exact_global_sum(total: int) -> bool:
        if total <= 0 or total - 1 > MAX_OFFSET:
            return False
        terminal, more = await read(None, total - 1, 2)
        return len(terminal) == 1 and not more

    def response(stage: str, rows: list[dict[str, Any]], total: int, offset: int) -> dict[str, Any]:
        cursor = None
        if offset + len(rows) < total:
            if not rows:
                raise changed()
            last = rows[-1]
            next_state = Position(
                delivered=offset + len(rows),
                page_hash=digest([last["user"]["id"], last["id"]]),
                revision=f"flat-offset:{total}",
            )
            cursor = next_state.encode(token, scope(stage))
        return {
            "items": [
                summary_out(
                    {**r, "board_list_id": stage},
                    homes.of(r["user"]["id"]),
                    None,
                    None,
                    set(STAGES),
                )
                for r in rows
            ],
            "total": total + local[stage],
            "next_cursor": cursor,
        }

    panels: dict[str, Any] = {}
    if state.revision.startswith("flat-offset:"):
        if lane is None or not state.delivered:
            raise changed()
        total = int(state.revision.removeprefix("flat-offset:"))
        offset = state.delivered
        segment, last = await asyncio.gather(
            read(lane, offset - 1, limit + 1), read(lane, total - 1, 1)
        )
        rows, more = segment
        # A single read at the known final offset certifies the total again. The overlapping
        # card catches insertions or removals above this page even when the total is unchanged.
        if (
            len(last[0]) != 1
            or last[1]
            or not rows
            or digest([rows[0]["user"]["id"], rows[0]["id"]]) != state.page_hash
            or len(rows) - 1 != min(limit, total - offset)
            or more != (total > offset + limit)
        ):
            raise changed()
        await homes.include({str(r["user"]["id"]) for r in rows})
        panels[lane] = response(lane, rows[1:], total, offset)
    else:
        if state.revision or first is None:
            raise changed()
        global_seed = verified(first, None, 0, limit)
        roots: dict[str, tuple[list[dict[str, Any]], int]] = {}
        if not global_seed[1]:
            for stage in STAGES:
                rows = [r for r in global_seed[0] if r["stage"] == stage]
                roots[stage] = (rows, len(rows))
        else:
            hint = await previous_counts(svc, hint_key, identity)
            stages = asyncio.gather(*(lane_seed(stage) for stage in STAGES))
            guessed_total = sum(hint.values())
            # The old connector permits nullable stages. Check the global boundary too,
            # alongside the independent stage reads when we already know where to look.
            if hint:
                stage_pages, exact = await asyncio.gather(stages, exact_global_sum(guessed_total))
            else:
                stage_pages, exact = await stages, False
            total = sum(n for _, _, n in stage_pages)
            if not (total == guessed_total and exact) and not await exact_global_sum(total):
                raise flat_only()
            roots = {stage: (rows, n) for stage, rows, n in stage_pages}
            checked_counts = {stage: n for stage, _, n in stage_pages}
        await homes.include({str(r["user"]["id"]) for rows, _count in roots.values() for r in rows})
        for stage in [lane] if lane else STAGES:
            rows, total = roots[stage]
            panels[stage] = response(stage, rows, total, 0)
    await require_same_link(svc, homes.account, token)
    if checked_counts is not None:
        await remember_counts(svc, hint_key, identity, checked_counts)
    return {"board": None, "panels": panels, "linked_local_ids": []}
