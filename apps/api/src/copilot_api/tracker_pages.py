"""Present the linked Applications board using its per-list counts and cursors.

The connector supplies the actor's board and authorized source rows. CoRuby reconciles only
saved roles from the selected workspace and accessible mapped owners. No materialization occurs.
"""

import asyncio
import base64
import hashlib
import hmac
import json
from collections import Counter, defaultdict
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any, cast
from urllib.parse import quote

from fastapi import HTTPException

from copilot_api.deps import Services
from copilot_api.routes.career_os import (
    STAGES,
    Homes,
    client_of,
    obj,
    remote_failed,
    require_same_link,
    summary_out,
)
from copilot_api.tracker_board import TrackerBoard, stored_placement
from copilot_core.auth import Principal
from copilot_core.careeros import CareerOsClient, CareerOsError


def invalid() -> HTTPException:
    return HTTPException(502, "HubRuby returned an invalid board page")


def changed() -> HTTPException:
    return HTTPException(409, "The application board changed. Refresh the tracker.")


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()[:24]


@dataclass
class Position:
    delivered: int = 0
    extra: int = 0
    upstream: str | None = None
    skip: int = 0
    page_hash: str = ""
    revision: str = ""

    def encode(self, token: str, scope: str) -> str:
        body = json.dumps(
            [
                scope,
                self.delivered,
                self.extra,
                self.upstream,
                self.skip,
                self.page_hash,
                self.revision,
            ],
            separators=(",", ":"),
        ).encode()
        sig = hmac.digest(token.encode(), body, "sha256")
        return base64.urlsafe_b64encode(sig + body).decode().rstrip("=")

    @classmethod
    def decode(cls, value: str | None, token: str, scope: str) -> "Position":
        if not value:
            return cls()
        try:
            packet = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
            body = packet[32:]
            if not hmac.compare_digest(packet[:32], hmac.digest(token.encode(), body, "sha256")):
                raise ValueError
            data = json.loads(body)
            if len(data) != 7 or data[0] != scope:
                raise ValueError
            return cls(*data[1:])
        except (TypeError, ValueError, UnicodeError) as exc:
            raise changed() from exc


def matches(company: str, role: str, q: str | None) -> bool:
    label = (company + " " + role).casefold()
    return all(word in label for word in (q or "").casefold().split())


def destination(board: TrackerBoard | None, stage: str, placement: Any, source: str | None) -> str:
    if not board:
        return stage if stage in STAGES else STAGES[0]
    lists = board.lists
    if (
        placement
        and placement["board_id"] == board.id
        and any(x.id == placement["list_id"] for x in lists)
    ):
        return str(placement["list_id"])
    if source and any(x.id == source for x in lists):
        return source
    return next(
        (x.id for x in lists if stage in x.default_for_stages),
        next((x.id for x in lists if x.on_enter_stage == stage), lists[0].id),
    )


LOCAL_SQL = """
select a.id, a.user_id, career_os_application_id, career_os_hash, pulled_at, updated_at,
       tracker_edited_at, career_os_baseline as baseline, career_os_stage_override,
       company, role, stage,
       p.board_id as tracker_board_id, p.list_id as tracker_list_id
from app.applications a left join app.tracker_placements p on p.application_id=a.id
"""


async def local_catalog(
    svc: Services, homes: Homes, selected: Principal, token: str, owner: str | None
) -> tuple[list[Any], dict[tuple[str, str], Any]]:
    # Only currently granted remote owners can supply adjusted rows or counts in admin Me.
    if owner is not None:
        await homes.include({owner})
    elif homes.kind in ("admin", "super_admin"):
        async with svc.tx(homes.account) as conn:
            mapped = {
                r["career_os_user_id"]
                for r in await conn.fetch(
                    "select career_os_user_id from app.account_workspaces()"
                    " where career_os_user_id is not null"
                )
            }
        if mapped:
            grants = await client_of(svc).users(token)
            allowed = {obj(i).get("id") for i in cast(list[Any], grants.get("items") or [])}
            await homes.include(mapped.intersection(allowed))
    own: list[Any] = []
    sources: dict[tuple[str, str], Any] = {}
    workspaces = {
        p.user_id: p for remote, p in homes.by_cos.items() if owner is None or remote == owner
    }
    if owner is None or homes.cos_of.get(selected.user_id) == owner:
        workspaces[selected.user_id] = selected
    for uid, principal in workspaces.items():
        is_selected = uid == selected.user_id
        async with svc.tx(principal) as conn:
            rows = await conn.fetch(
                LOCAL_SQL + ("" if is_selected else " where career_os_application_id is not null")
            )
        if is_selected:
            own.extend(rows)
        mapped_owner = homes.cos_of.get(uid)
        if mapped_owner is not None:
            for row in rows:
                if ext := row["career_os_application_id"]:
                    sources[(mapped_owner, ext)] = row
    return own, sources


def key_of(raw: dict[str, Any], owner: str | None, ids: set[str]) -> tuple[str, str]:
    candidate = obj(raw.get("user")).get("id")
    ext = raw.get("id")
    if not isinstance(ext, str) or not ext or not isinstance(candidate, str) or not candidate:
        raise invalid()
    if (owner is not None and candidate != owner) or raw.get("board_list_id") not in ids:
        raise invalid()
    if not isinstance(raw.get("company"), str) or not isinstance(raw.get("role"), str):
        raise invalid()
    return candidate, ext


@dataclass
class Changes:
    delta: Counter[str] = field(default_factory=Counter[str])
    local: Counter[str] = field(default_factory=Counter[str])
    linked: set[str] = field(default_factory=set[str])
    removed: set[tuple[str, str]] = field(default_factory=set[tuple[str, str]])
    added: dict[str, list[dict[str, Any]]] = field(default_factory=lambda: defaultdict(list))

    def revision(self, board: TrackerBoard | None) -> str:
        return digest(
            [
                board.model_dump() if board else None,
                sorted(self.removed),
                self.delta,
                self.local,
                {p: [(r["user"]["id"], r["id"]) for r in rr] for p, rr in self.added.items()},
            ]
        )


async def lookup_batches(
    client: CareerOsClient, token: str, ids: list[str], owner: str | None, q: str | None
) -> AsyncIterator[tuple[list[str], dict[str, Any]]]:
    """Use the integration's full 100-ID batch without exceeding common proxy URL limits."""
    chunks: list[list[str]] = []
    current: list[str] = []
    length = 0
    for source in ids:
        size = len(quote(source, safe="")) + len("&source_id=")
        if current and (len(current) == 100 or length + size > 5_000):
            chunks.append(current)
            current, length = [], 0
        current.append(source)
        length += size
    if current:
        chunks.append(current)
    for start in range(0, len(chunks), 3):
        group = chunks[start : start + 3]
        pages = await asyncio.gather(*(client.board_lookup(token, ids, owner, q) for ids in group))
        for batch, page in zip(group, pages, strict=True):
            yield batch, page


async def adjustments(
    svc: Services,
    homes: Homes,
    selected: Principal,
    token: str,
    owner: str | None,
    q: str | None,
    board: TrackerBoard | None,
    lanes: set[str],
    own: list[Any],
    saved: dict[tuple[str, str], Any],
) -> Changes:
    changes = Changes()
    confirmed: set[str] = set()
    identity = {"id": board.id, "version": board.version} if board else None
    ids = sorted({k[1] for k in saved})
    async for batch, result in lookup_batches(client_of(svc), token, ids, owner, q):
        if "board" not in result or result["board"] != identity:
            raise changed()
        if not isinstance(result.get("items"), list):
            raise invalid()
        for raw_value in result["items"]:
            raw = obj(raw_value)
            key = key_of(raw, owner, lanes)
            if key[1] not in batch or not isinstance(raw.get("matches_query"), bool):
                raise invalid()
            record = saved.get(key)
            if record is None:
                continue
            local_id = str(record["id"])
            if local_id in confirmed:
                raise invalid()
            confirmed.add(local_id)
            if record["user_id"] == selected.user_id:
                changes.linked.add(local_id)
            projected = summary_out(raw, homes.of(key[0]), record, board, lanes)
            tracker = projected["pulled"]["tracker"]
            before = raw["matches_query"]
            after = (
                before
                if (tracker["company"], tracker["role"]) == (raw["company"], raw["role"])
                else matches(tracker["company"], tracker["role"], q)
            )
            origin = raw["board_list_id"]
            dest = destination(
                board,
                tracker["stage"],
                tracker["tracker_placement"],
                origin if tracker["stage"] == raw["stage"] else None,
            )
            if before and (not after or dest != origin):
                changes.delta[origin] -= 1
                changes.removed.add(key)
            if after and (not before or dest != origin):
                changes.delta[dest] += 1
                changes.added[dest].append(projected)
    for values in changes.added.values():
        values.sort(key=lambda r: (r["created_at"] or "", r["id"]), reverse=True)
    for row in own:
        if str(row["id"]) not in confirmed and matches(row["company"], row["role"], q):
            changes.local[destination(board, row["stage"], stored_placement(row), None)] += 1
    return changes


async def grouped(
    svc: Services,
    homes: Homes,
    selected: Principal,
    token: str,
    owner: str | None,
    q: str | None,
    list_id: str | None,
    cursor: str | None,
    limit: int,
) -> dict[str, Any]:
    client = client_of(svc)

    def scope(lane: str | None) -> str:
        return digest([str(homes.account.user_id), str(selected.user_id), owner, q, lane, limit])

    if cursor and not list_id:
        raise HTTPException(422, "A board cursor requires a list")
    position = Position.decode(cursor, token, scope(list_id))

    async def fetch(lane: str | None, upstream: str | None) -> dict[str, Any]:
        params = {
            k: v
            for k, v in (("user_id", owner), ("q", q), ("list_id", lane), ("cursor", upstream))
            if v
        }
        params["limit"] = str(limit)
        page = await client.board(token, params)
        if "panels" not in page and isinstance(page.get("items"), list):
            return page
        if "board" not in page or not isinstance(page.get("panels"), dict):
            raise invalid()
        return page

    try:
        from copilot_api.tracker_legacy_pages import legacy_panels

        if position.revision.startswith("flat-offset:"):
            return await legacy_panels(
                svc, homes, selected, token, owner, q, list_id, limit, position, scope, None
            )
        page = await fetch(list_id, position.upstream)
        if "panels" not in page:
            return await legacy_panels(
                svc, homes, selected, token, owner, q, list_id, limit, position, scope, page
            )
        board = TrackerBoard.from_provider(page["board"])
        if page["board"] is not None and board is None:
            raise invalid()
        lane_ids = [x.id for x in board.lists] if board else list(STAGES)
        lanes = set(lane_ids)
        if list_id and list_id not in lanes:
            raise changed()
        requested = [list_id] if list_id else lane_ids
        if set(page["panels"]) != set(requested):
            raise invalid()
        own, saved = await local_catalog(svc, homes, selected, token, owner)
        changes = await adjustments(svc, homes, selected, token, owner, q, board, lanes, own, saved)
        revision = changes.revision(board)
        if cursor and position.revision != revision:
            raise changed()
        response: dict[str, Any] = {}
        for lane in requested:
            state = position if list_id else Position()
            state.revision = revision
            raw_page = obj(page["panels"][lane])
            total = raw_page.get("total")
            if type(total) is not int or total < 0:
                raise invalid()
            remote_total = total + changes.delta[lane]
            if remote_total < 0 or state.delivered > remote_total:
                raise changed()
            take = min(limit, remote_total - state.delivered)
            items = changes.added[lane][state.extra : state.extra + take]
            state.extra += len(items)
            visited = {state.upstream}
            while True:
                raw_items = raw_page.get("items")
                if (
                    not isinstance(raw_items, list)
                    or "next_cursor" not in raw_page
                    or len(cast(list[Any], raw_items)) > min(total, limit)
                ):
                    raise invalid()
                rows = [obj(r) for r in cast(list[Any], raw_items)]
                keys = [key_of(r, owner, lanes) for r in rows]
                if any(r["board_list_id"] != lane for r in rows) or len(set(keys)) != len(keys):
                    raise invalid()
                if len(items) == take:
                    break
                signature = digest(keys)
                if state.skip > len(rows) or (state.page_hash and state.page_hash != signature):
                    raise changed()
                # Profiles without previously materialized roles can still be known to this account.
                await homes.include({k[0] for k in keys})
                for index in range(state.skip, len(rows)):
                    state.skip = index + 1
                    key = keys[index]
                    if key not in changes.removed:
                        items.append(
                            summary_out(rows[index], homes.of(key[0]), saved.get(key), board, lanes)
                        )
                        if len(items) == take:
                            break
                if state.skip < len(rows):
                    state.page_hash = signature
                    break
                nxt = raw_page.get("next_cursor")
                if nxt is not None and (not isinstance(nxt, str) or not nxt or nxt in visited):
                    raise invalid()
                state.upstream, state.skip, state.page_hash = nxt, 0, ""
                if len(items) >= take:
                    if nxt is None and state.delivered + len(items) < remote_total:
                        raise changed()
                    break
                if nxt is None:
                    raise changed()
                visited.add(nxt)
                following = await fetch(lane, nxt)
                if (
                    following.get("board") != page["board"]
                    or "panels" not in following
                    or set(following["panels"]) != {lane}
                ):
                    raise changed()
                raw_page = obj(following["panels"][lane])
                if raw_page.get("total") != total:
                    raise changed()
            state.delivered += len(items)
            response[lane] = {
                "items": items,
                "total": remote_total + changes.local[lane],
                "next_cursor": state.encode(token, scope(lane))
                if state.delivered < remote_total
                else None,
            }
        await require_same_link(svc, homes.account, token)
        return {
            "board": board.model_dump() if board else None,
            "panels": response,
            "linked_local_ids": sorted(changes.linked),
        }
    except CareerOsError as exc:
        if exc.status in (405, 501) or (
            exc.status == 404 and exc.message.casefold() == "not found"
        ):
            raise HTTPException(
                501, "This HubRuby connection supports flat application pages"
            ) from exc
        if exc.status == 409:
            raise changed() from exc
        raise await remote_failed(svc, homes.account, exc, token) from exc
