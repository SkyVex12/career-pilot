"""Count canonical lanes on older HubRuby links that expose numeric-offset application pages."""

import asyncio
from collections import Counter
from collections.abc import Callable
from typing import Any, cast

from fastapi import HTTPException

from copilot_api.deps import Services
from copilot_api.routes.career_os import (
    STAGES,
    Homes,
    client_of,
    obj,
    require_same_link,
    summary_out,
)
from copilot_api.tracker_pages import Position, changed, digest, invalid, local_catalog, matches
from copilot_core.auth import Principal


def flat_only() -> HTTPException:
    return HTTPException(501, "This HubRuby connection supports flat application pages")


MAX_OFFSET = 999_999  # The original connector accepts at most six decimal cursor digits.
WINDOW = 50
# The original scoped connector allows 60 requests per link per minute. Leave room for role
# opens and other reads even when several unusually large stages need more sparse probes.
MAX_READS = 36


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
) -> dict[str, Any]:
    if (first is not None and first.get("board") is not None) or (lane and lane not in STAGES):
        raise flat_only()
    own, saved = await local_catalog(svc, homes, selected, token, owner)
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
        # A complete, unfiltered first page proves membership even for locally moved or orphaned
        # source records. For larger/filtered feeds, only a real matching source row can do so.
        if first is None or q:
            raise flat_only()
        rows, more = verified(first, None, 0, limit)
        if more:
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
            stage = entry["pulled"]["tracker"]["stage"] if record else raw["stage"]
            if record and record["user_id"] == selected.user_id:
                linked.add(str(record["id"]))
                if record["stage"] in merged:
                    merged[record["stage"]]["total"] -= 1
            if stage in merged:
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

    async def count(stage: str | None, seed: tuple[list[dict[str, Any]], bool]) -> int:
        rows, more = seed
        if not more:
            return len(rows)
        # One-row probes bracket the terminal offset. Fetch the remaining gap once it fits
        # inside a normal page. This transfers bounded metadata even for thousands of cards.
        low = len(rows) + 1  # The cursor proves that at least one further row existed.
        high = min(low + WINDOW - 1, MAX_OFFSET)
        while True:
            one, another = await read(stage, high, 1)
            if not one:
                break
            if not another:
                return high + 1
            if high == MAX_OFFSET:
                raise flat_only()
            low, high = high + 2, min(MAX_OFFSET, 2 * high)
        while high - low > WINDOW:
            middle = (high + low) // 2
            one, another = await read(stage, middle, 1)
            if not one:
                high = middle
            elif not another:
                return middle + 1
            else:
                low = middle + 2
        if high < low:
            raise changed()
        if high == low:
            return low
        tail, another = await read(stage, low, high - low)
        if another:
            raise changed()
        return low + len(tail)

    async def lane_seed(stage: str) -> tuple[str, list[dict[str, Any]], int]:
        seed = await read(stage, 0, limit)
        return stage, seed[0], await count(stage, seed)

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
            stage_pages = await asyncio.gather(*(lane_seed(stage) for stage in STAGES))
            total = sum(n for _, _, n in stage_pages)
            if not total:
                raise flat_only()
            # Validate the sum with one global terminal-offset read. Original SQL allowed
            # null stages, so summing the four filtered feeds alone would not prove completeness.
            terminal, more = await read(None, total - 1, 2)
            if len(terminal) != 1 or more:
                raise flat_only()
            roots = {stage: (rows, n) for stage, rows, n in stage_pages}
        await homes.include({str(r["user"]["id"]) for rows, _count in roots.values() for r in rows})
        for stage in [lane] if lane else STAGES:
            rows, total = roots[stage]
            panels[stage] = response(stage, rows, total, 0)
    await require_same_link(svc, homes.account, token)
    return {"board": None, "panels": panels, "linked_local_ids": []}
