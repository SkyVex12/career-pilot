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
    flat_summary_page,
    obj,
    remote_failed,
    require_same_link,
    summary_out,
)
from copilot_api.tracker_board import DEFAULT_COMPLETE_BOARD_LIMIT, TrackerBoard, stored_placement
from copilot_core.auth import Principal
from copilot_core.careeros import CareerOsClient, CareerOsError

CARD_CONTINUATION_LIMIT = 50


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


@dataclass
class CatalogInputs:
    own: list[Any]
    mapped_owners: set[str] | None = None


LocalCatalog = tuple[list[Any], dict[tuple[str, str], Any]]


async def catalog_inputs(
    svc: Services, homes: Homes, selected: Principal, owner: str | None
) -> CatalogInputs:
    if owner is not None:
        await homes.include({owner})
        if homes.cos_of.get(selected.user_id) != owner:
            return CatalogInputs([])
    async with svc.tx(selected) as conn:
        inputs = CatalogInputs(await conn.fetch(LOCAL_SQL))
        # Only admin Me can query without an owner. Its local mappings and saved roles
        # can share a transaction before the mappings are matched to live remote grants.
        if (
            owner is None
            and selected.user_id == homes.account.user_id
            and homes.kind in ("admin", "super_admin")
        ):
            inputs.mapped_owners = {
                r["career_os_user_id"]
                for r in await conn.fetch(
                    "select career_os_user_id from app.account_workspaces()"
                    " where career_os_user_id is not null"
                )
            }
    return inputs


async def local_catalog(
    svc: Services,
    homes: Homes,
    selected: Principal,
    token: str,
    owner: str | None,
) -> LocalCatalog:
    inputs = await catalog_inputs(svc, homes, selected, owner)
    homes.mapped_owners = inputs.mapped_owners
    if inputs.mapped_owners:
        grants = await client_of(svc).users(token)
        allowed = {obj(i).get("id") for i in cast(list[Any], grants.get("items") or [])}
        await homes.include(inputs.mapped_owners.intersection(allowed))
    sources: dict[tuple[str, str], Any] = {}
    for remote, principal in homes.by_cos.items():
        if owner is not None and remote != owner:
            continue
        if principal.user_id == selected.user_id:
            rows = inputs.own
        else:
            async with svc.tx(principal) as conn:
                rows = await conn.fetch(LOCAL_SQL + " where career_os_application_id is not null")
        for row in rows:
            if ext := row["career_os_application_id"]:
                sources[(remote, ext)] = row
    return inputs.own, sources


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


def panel_rows(
    page: dict[str, Any], lane: str, owner: str | None, lanes: set[str], limit: int
) -> dict[tuple[str, str], dict[str, Any]]:
    total, items = page.get("total"), page.get("items")
    if (
        type(total) is not int
        or total < 0
        or not isinstance(items, list)
        or "next_cursor" not in page
    ):
        raise invalid()
    raw_items = cast(list[Any], items)
    if len(raw_items) > min(limit, total):
        raise invalid()
    rows: dict[tuple[str, str], dict[str, Any]] = {}
    for item in raw_items:
        row = obj(item)
        key = key_of(row, owner, lanes)
        if row["board_list_id"] != lane or key in rows:
            raise invalid()
        rows[key] = row
    return rows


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
    client: CareerOsClient,
    token: str,
    ids: list[str],
    owner: str | None,
    q: str | None,
    *,
    card_view: bool = False,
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
        pages = await asyncio.gather(
            *(client.board_lookup(token, ids, owner, q, card_view=card_view) for ids in group)
        )
        for batch, page in zip(group, pages, strict=True):
            yield batch, page


async def matched_sources(
    svc: Services,
    token: str,
    owner: str | None,
    q: str | None,
    board: TrackerBoard | None,
    lanes: set[str],
    saved: dict[tuple[str, str], Any],
    visible: dict[tuple[str, str], dict[str, Any]],
    card_view: bool,
) -> AsyncIterator[tuple[tuple[str, str], dict[str, Any], bool]]:
    # Rows just returned by the authorized board already match its query.
    # An off-page saved card still needs a lookup: a local edit may move it into this result.
    missing_ids = {ext for who, ext in saved if (who, ext) not in visible}
    for key, raw in visible.items():
        if key in saved and key[1] not in missing_ids:
            yield key, raw, True
    identity = {"id": board.id, "version": board.version} if board else None
    async for batch, result in lookup_batches(
        client_of(svc), token, sorted(missing_ids), owner, q, card_view=card_view
    ):
        if "board" not in result or result["board"] != identity:
            raise changed()
        if not isinstance(result.get("items"), list):
            raise invalid()
        for value in result["items"]:
            raw = obj(value)
            key = key_of(raw, owner, lanes)
            if key[1] not in batch or not isinstance(raw.get("matches_query"), bool):
                raise invalid()
            if key in saved:
                yield key, raw, raw["matches_query"]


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
    visible: dict[tuple[str, str], dict[str, Any]],
    card_view: bool,
) -> Changes:
    changes = Changes()
    confirmed: set[str] = set()
    async for key, raw, before in matched_sources(
        svc, token, owner, q, board, lanes, saved, visible, card_view
    ):
        record = saved[key]
        local_id = str(record["id"])
        if local_id in confirmed:
            raise invalid()
        confirmed.add(local_id)
        if record["user_id"] == selected.user_id:
            changes.linked.add(local_id)
        projected = summary_out(raw, homes.of(key[0]), record, board, lanes, card_view=card_view)
        tracker = projected["pulled"]["tracker"]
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
    *,
    progressive: bool = False,
    card_view: bool = False,
    complete_if_small: bool = False,
    complete_board_limit: int = DEFAULT_COMPLETE_BOARD_LIMIT,
) -> dict[str, Any]:
    client = client_of(svc)
    request_complete = complete_if_small and card_view and not (q or list_id or cursor)

    def scope(lane: str | None, page_size: int = limit) -> str:
        return digest(
            [str(homes.account.user_id), str(selected.user_id), owner, q, lane, page_size]
        )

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
        if card_view:
            params["card_view"] = "true"
        if request_complete and lane is None and upstream is None:
            params["complete_if_small"] = "true"
            if complete_board_limit != DEFAULT_COMPLETE_BOARD_LIMIT:
                params["complete_board_limit"] = str(complete_board_limit)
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
        catalog = None
        progressive_seed = progressive and list_id is None and cursor is None
        if card_view:
            # Account-wide boards need the live owner grants and mapped workspaces.
            # Resolve these while HubRuby is reading its panels.
            local_read = asyncio.create_task(local_catalog(svc, homes, selected, token, owner))
            try:
                page = await fetch(list_id, position.upstream)
                if "panels" in page or not progressive_seed:
                    catalog = await local_read
            finally:
                # Flat seeds need only page-scoped enrichment. Release the speculative
                # catalog read here, including when the provider rejected the request.
                if not local_read.done():
                    local_read.cancel()
                await asyncio.gather(local_read, return_exceptions=True)
        else:
            page = await fetch(list_id, position.upstream)
        if "panels" not in page:
            # Clients that can page flat sources can paint this first response while they
            # fetch individual lanes. Older clients need the exact counts below.
            if progressive_seed:
                if len(page["items"]) > limit or "next_cursor" not in page:
                    raise invalid()
                return await flat_summary_page(svc, homes, token, owner, page, include_board=True)
            return await legacy_panels(
                svc,
                homes,
                selected,
                token,
                owner,
                q,
                list_id,
                limit,
                position,
                scope,
                page,
                catalog,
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
        complete = page.get("complete_board") is True
        if complete and not request_complete:
            raise invalid()
        first_rows = {
            lane: panel_rows(
                obj(page["panels"][lane]),
                lane,
                owner,
                lanes,
                complete_board_limit if complete else limit,
            )
            for lane in requested
        }
        visible = {key: row for rows in first_rows.values() for key, row in rows.items()}
        if len(visible) != sum(len(rows) for rows in first_rows.values()):
            raise invalid()
        if complete and (
            len(visible) > complete_board_limit
            or any(
                len(rows) != page["panels"][lane]["total"]
                or page["panels"][lane]["next_cursor"] is not None
                for lane, rows in first_rows.items()
            )
        ):
            raise invalid()
        own, saved = (
            catalog
            if catalog is not None
            else await local_catalog(svc, homes, selected, token, owner)
        )
        if complete:
            # Every currently visible source is in this unfiltered snapshot. A missing
            # saved source can still appear as a local role in its owning workspace.
            saved = {key: saved[key] for key in visible.keys() & saved.keys()}
        await homes.include({who for who, _ in visible})
        changes = await adjustments(
            svc, homes, selected, token, owner, q, board, lanes, own, saved, visible, card_view
        )
        revision = changes.revision(board)
        if cursor and position.revision != revision:
            raise changed()
        response: dict[str, Any] = {}
        for lane in requested:
            state = position if list_id else Position()
            state.revision = revision
            raw_page = obj(page["panels"][lane])
            total = raw_page["total"]
            rows = first_rows[lane]
            remote_total = total + changes.delta[lane]
            if remote_total < 0 or state.delivered > remote_total:
                raise changed()
            take = remote_total if complete else min(limit, remote_total - state.delivered)
            items = changes.added[lane][state.extra : state.extra + take]
            state.extra += len(items)
            visited = {state.upstream}
            while True:
                if len(items) == take:
                    break
                keys = list(rows)
                signature = digest(keys)
                if state.skip > len(rows) or (state.page_hash and state.page_hash != signature):
                    raise changed()
                for index in range(state.skip, len(rows)):
                    state.skip = index + 1
                    key = keys[index]
                    if key not in changes.removed:
                        items.append(
                            summary_out(
                                rows[key],
                                homes.of(key[0]),
                                saved.get(key),
                                board,
                                lanes,
                                card_view=card_view,
                            )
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
                rows = panel_rows(raw_page, lane, owner, lanes, limit)
                await homes.include({who for who, _ in rows})
            state.delivered += len(items)
            # A partially consumed provider page must be replayed at its original size.
            next_size = limit
            if (
                request_complete
                and page.get("next_page_limit") == CARD_CONTINUATION_LIMIT
                and state.upstream
                and not state.page_hash
            ):
                next_size = CARD_CONTINUATION_LIMIT
            response[lane] = {
                "items": items,
                "total": remote_total + changes.local[lane],
                "next_cursor": state.encode(token, scope(lane, next_size))
                if state.delivered < remote_total
                else None,
            }
            if response[lane]["next_cursor"] and next_size != limit:
                response[lane]["next_page_limit"] = next_size
        await require_same_link(svc, homes.account, token)
        return {
            "board": board.model_dump() if board else None,
            "panels": response,
            "linked_local_ids": sorted(changes.linked),
            **({"complete_board": True} if complete else {}),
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
