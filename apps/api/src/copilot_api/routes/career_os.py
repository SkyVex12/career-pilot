"""The Career-OS link (ARCHITECTURE.md, "Career-OS link"): connect, search, pull on demand.

One Career Pilot account links to one Career-OS account: a user, or an admin or super admin.
The Career-OS account approves the link itself: signed in to Career-OS, it generates a one-time
code, and Career Pilot exchanges it for a read-only token bound to that account
(`copilot_core.careeros`). A user's token reads that user's applications; an admin's reads
those of the users linked to that admin in Career-OS (`/career-os/users` lists them, and search
can narrow to one). The link is the account's (`AccountDep`), whichever profile the app has
switched to: the token is sealed with the account's data key in `app.integrations`, like
every tool token. Disconnecting revokes it on Career-OS first, then deletes it here.

The tracker reads live application summaries and prepares a local application only when opened.
Its source ID, content hash and per-field fingerprints let later opens refresh upstream edits
while retaining local work. Older clients can still request an explicit replacement.
Each application lives in its owner's workspace (ARCHITECTURE.md, "Profiles"). The linked
user's workspace is Me. Other owners get a profile when an application is first opened.
A selected profile's tracker only includes that owner's live source summaries.
"""

import hashlib
import json
import logging
from datetime import UTC, datetime
from typing import Any, Literal, cast
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from copilot_api import links
from copilot_api.application_setup import select_for_real_setup
from copilot_api.careeros_signin import CareerOsSignIn
from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.links import ACCOUNT_TYPES
from copilot_api.routes.applications import application_out, enqueue_packs
from copilot_api.tracker_board import (
    DEFAULT_COMPLETE_BOARD_LIMIT,
    MAX_COMPLETE_BOARD_LIMIT,
    BoardList,
    TrackerBoard,
    TrackerPlacement,
    stored_placement,
)
from copilot_core import careeros, profiles, resumes
from copilot_core.auth import CAREER_OS, Principal
from copilot_core.careeros import CareerOsClient, CareerOsError, ResumeFile, principal_kind
from copilot_core.db import Conn
from copilot_core.ids import uuid7
from copilot_core.storage import resume_file_key

log = logging.getLogger(__name__)

router = APIRouter()

PROVIDER = careeros.PROVIDER
COS_ID = r"^[A-Za-z0-9_.:-]{1,128}$"
OWNER_ID = r"^[^\x00-\x1f\x7f/\\]{1,200}$"
STAGES = ("applied", "interview", "offer", "rejected")
FILE_TYPES = ("application/pdf", "text/plain", "text/markdown",
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              "application/msword")  # fmt: skip


class ConnectIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(min_length=6, max_length=64)


class OpenApplication(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(pattern=OWNER_ID)
    include_materials: bool = True
    preview_only: Literal[True] = True  # Old servers reject this field instead of starting AI work.
    company_hint: str | None = Field(default=None, max_length=200)


def bounded_application(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize provider display fields while keeping source IDs and owners exact."""
    fields = dict(raw)
    for key, size in (("company", 200), ("role", 200), ("source_site", 200), ("note", 10_000)):
        if isinstance(fields.get(key), str):
            fields[key] = fields[key].replace("\x00", "")[:size]
    url = fields.get("url")
    if isinstance(url, str) and (len(url) > 2000 or "\x00" in url):
        fields["url"] = None
    return fields


class ResumeStorageUnavailable(Exception):
    """The optional file could not be persisted; the authorized role can still be opened."""


class PulledApplication(BaseModel):
    """The application as Career-OS sends it; lengths as Career Pilot stores them."""

    model_config = ConfigDict(extra="ignore")
    id: str = Field(pattern=COS_ID)
    company: str = Field(min_length=1, max_length=200)
    role: str = Field(min_length=1, max_length=200)
    url: str | None = Field(default=None, max_length=2000)
    source_site: str | None = Field(default=None, max_length=200)
    stage: str = "applied"
    note: str | None = Field(default=None, max_length=10_000)


def client_of(svc: Services) -> CareerOsClient:
    if svc.career_os is None:
        raise HTTPException(503, "HubRuby is not set up on this server")
    return svc.career_os


async def integration_row(conn: Conn) -> Any:
    return await conn.fetchrow(
        "select token_enc, key_version, status, hub_link_id, external_id, external_kind "
        "from app.integrations where provider = $1",
        PROVIDER,
    )


async def active_token(svc: Services, conn: Conn, uid: UUID, row: Any) -> str:
    if row is None:
        raise HTTPException(409, "HubRuby is not connected")
    if row["status"] != "active":
        raise HTTPException(409, "HubRuby no longer accepts this link; connect again")
    return await links.open_active_link(svc.crypto, conn, uid, row)


async def token_of(svc: Services, conn: Conn, uid: UUID) -> str:
    return await active_token(svc, conn, uid, await integration_row(conn))


async def require_same_link(svc: Services, account: Principal, token: str) -> None:
    async with svc.tx(account) as conn:
        if await token_of(svc, conn, account.user_id) != token:
            raise HTTPException(409, "The HubRuby connection changed. Try again.")


async def remote_failed(
    svc: Services, user: Principal, e: CareerOsError, token: str
) -> HTTPException:
    """Career-OS refused: a revoked link is marked here, so the app asks to connect again."""
    if e.unauthorized:
        async with svc.tx(user) as conn:
            current = await conn.fetchrow(
                "select token_enc,key_version,status,hub_link_id from app.integrations"
                " where provider=$1 and status='active' for update",
                PROVIDER,
            )
            if current:
                active = await links.open_active_link(svc.crypto, conn, user.user_id, current)
                if token != active:
                    return HTTPException(409, "The HubRuby connection changed. Try again.")
                await conn.execute(
                    "update app.integrations set status='revoked' where provider=$1", PROVIDER
                )
        return HTTPException(409, "HubRuby no longer accepts this link; connect again")
    if e.status == 403:
        # Never allow a denied workspace or attachment to fall back to cached source detail.
        return HTTPException(403, "HubRuby denied access to this resource")
    if e.status in (404, 429):
        return HTTPException(e.status, e.message)
    return HTTPException(502, e.message)


async def kind_of(svc: Services, account: Principal, row: Any | None) -> str:
    """The link's Career-OS account type: `user`, `admin` or `super_admin`. A link made before
    Career Pilot kept it (migration 0009) has none: Career-OS is asked once (`GET /me`) and the
    answer kept. Until Career-OS answers, such a link counts as a user link."""
    if row is None:
        return "user"
    kind = row["external_kind"]
    if kind in ACCOUNT_TYPES:
        return str(kind)
    if row["status"] != "active" or svc.career_os is None:
        return "user"
    try:
        async with svc.tx(account) as conn:
            token = await token_of(svc, conn, account.user_id)
        me = await svc.career_os.me(token)
    except (HTTPException, CareerOsError):
        return "user"
    found = me.get("account_type")
    kind = found if found in ACCOUNT_TYPES else "user"
    async with svc.tx(account) as conn:
        await conn.execute(
            "update app.integrations set external_kind = $2"
            " where provider = $1 and external_kind is null",
            PROVIDER, kind,
        )  # fmt: skip
    return kind


def connection_out(
    row: Any | None, available: bool, kind: str = "user", required: bool = False
) -> dict[str, Any]:
    # required: the stage needs an active link before the app does anything else.
    if row is None:
        return {"connected": False, "available": available, "required": required}
    return {
        "connected": row["status"] == "active",
        "available": available,
        "required": required,
        "status": row["status"],
        "user": {"id": row["external_id"], "name": row["external_label"]},
        "account_type": kind,
        "connected_at": row["connected_at"].isoformat() if row["connected_at"] else None,
        "last_pull_at": row["last_sync_at"].isoformat() if row["last_sync_at"] else None,
    }


@router.get("/career-os/connection")
async def get_connection(svc: SvcDep, user: AccountDep) -> dict[str, Any]:
    async with svc.tx(user) as conn:
        row = await conn.fetchrow(
            "select status, external_id, external_label, external_kind, connected_at,"
            " last_sync_at from app.integrations where provider = $1",
            PROVIDER,
        )
    return connection_out(
        row,
        svc.career_os is not None,
        await kind_of(svc, user, row),
        svc.settings.require_career_os,
    )


@router.post("/career-os/connect", status_code=201)
async def connect(body: ConnectIn, svc: SvcDep, user: AccountDep) -> dict[str, Any]:
    client = client_of(svc)
    uid = user.user_id
    async with svc.tx(user) as conn:
        current = await conn.fetchval(
            "select status from app.integrations where provider = $1", PROVIDER
        )
        email = await conn.fetchval("select email from app.accounts where id = $1", uid)
        signs_in_as = await conn.fetchval(
            "select subject from app.identities where provider = $1", CAREER_OS
        )
    if current == "active":
        raise HTTPException(409, "HubRuby is already connected; disconnect it first")
    code = body.code.strip().upper().replace(" ", "")
    try:
        linked = await client.link(code, f"CoRuby ({email})")
    except CareerOsError as e:
        if e.status in (400, 401, 404, 410):
            raise HTTPException(400, "that code is not valid or has expired; make a new one") from e
        if e.status == 429:
            raise HTTPException(429, e.message) from e
        raise HTTPException(502, e.message) from e
    cos_user = linked["user"]
    kind = links.account_type(linked)
    if signs_in_as is not None and signs_in_as != f"{principal_kind(kind)}:{cos_user.get('id')}":
        # The account signs in with another Career-OS account: linking this one would leave
        # a sign-in and a link that disagree. Disconnecting removes that sign-in first.
        await client.revoke(str(linked["token"]))
        raise HTTPException(
            409, "this account signs in with a different HubRuby account; disconnect it first"
        )
    try:
        async with svc.tx(user) as conn:
            await links.write(svc.crypto, conn, uid, linked)
            row = await conn.fetchrow(
                "select status, external_id, external_label, external_kind, connected_at,"
                " last_sync_at from app.integrations where provider = $1",
                PROVIDER,
            )
    except Exception:
        # Never leave a token on Career-OS that this account does not hold.
        await client.revoke(str(linked["token"]))
        raise
    if kind == "user" and cos_user.get("id"):
        # The person's workspace: this account's own row, unless another account has one.
        await profiles.claim_me(svc.pool, user, str(cos_user["id"]))
    return connection_out(row, True, kind, svc.settings.require_career_os)


@router.delete("/career-os/connection", status_code=204)
async def disconnect(svc: SvcDep, user: AccountDep) -> Response:
    """Revoke the token on Career-OS, then delete it here. If Career-OS cannot be reached the
    link stays, so it is never left valid there while gone here.

    Unlinking also removes the account's Career-OS sign-in (ARCHITECTURE.md, "Career-OS
    sign-in"), so it is refused while that is the account's only way in: the person adds
    another sign-in first."""
    uid = user.user_id
    async with svc.tx(user) as conn:
        if await CareerOsSignIn.only_method(conn, svc.settings.email_sign_in):
            raise HTTPException(409, {
                "code": "only_sign_in_method",
                "message": "HubRuby is the only way you sign in to this account. Add another "
                           "sign-in first (Settings, Account), then disconnect.",
            })  # fmt: skip
        exists = await conn.fetchval("select 1 from app.integrations where provider = $1", PROVIDER)
        if exists is None:
            await CareerOsSignIn.forget(conn, uid)
            return Response(status_code=204)
        token: str | None
        try:
            token = await token_of(svc, conn, uid)
        except HTTPException:
            token = None  # revoked on Career-OS already
    if token is not None:
        try:
            await client_of(svc).revoke(token)
        except CareerOsError as e:
            raise HTTPException(502, f"could not revoke the link on HubRuby: {e.message}") from e
    async with svc.tx(user) as conn:
        await conn.execute("delete from app.integrations where provider = $1", PROVIDER)
        await CareerOsSignIn.forget(conn, uid)
    log.info("career-os: user %s disconnected; its HubRuby sign-in went with the link", uid)
    return Response(status_code=204)


@router.get("/career-os/users")
async def users(svc: SvcDep, user: AccountDep) -> dict[str, Any]:
    """The Career-OS users the link reads: the linked user, or an admin's linked users. Their
    ids narrow search (`user_id`)."""
    client = client_of(svc)
    async with svc.tx(user) as conn:
        token = await token_of(svc, conn, user.user_id)
    try:
        found = await client.users(token)
    except CareerOsError as e:
        raise await remote_failed(svc, user, e, token) from e
    items = [user_out(obj(entry)) for entry in cast(list[object], found.get("items") or [])]
    return {"items": [i for i in items if i["id"]]}


def user_out(raw: dict[str, Any]) -> dict[str, str]:
    """A Career-OS user as `{id, name}` (empty strings when Career-OS sent none)."""
    return {"id": str(raw.get("id") or ""), "name": str(raw.get("name") or "")[:200]}


class Homes:
    """Where each Career-OS user's applications live here: the person's shared workspace
    (`copilot_core.profiles`), which is "Me" for the linked user itself (a user link) and a
    profile otherwise."""

    def __init__(self, svc: Services, account: Principal, linked_id: str | None, kind: str):
        self.svc, self.account = svc, account
        self.kind = kind
        self.self_id = linked_id if kind == "user" else None
        self.by_cos: dict[str, Principal] = {}
        self.cos_of: dict[UUID, str] = {}
        self.checked_owners: set[str] = set()
        self.mapped_owners: set[str] | None = None

    @classmethod
    async def load(
        cls,
        svc: Services,
        account: Principal,
        selected: Principal | None,
        owner: str | None = None,
        *,
        link_row: Any = None,
    ) -> "Homes":
        row = link_row
        if row is None:
            async with svc.tx(account) as conn:
                row = await integration_row(conn)
        linked_id = None if row is None else cast(str | None, row["external_id"])
        homes = cls(svc, account, linked_id, await kind_of(svc, account, row))
        selected_id = selected.user_id if selected and selected.user_id != account.user_id else None
        owners: set[str] = {owner} if owner else set()
        if homes.self_id and row is not None and row["external_kind"] == "user":
            owners.add(homes.self_id)
        # A normal read can use an active membership directly. Only first-use or older
        # links need to take the provisioning lock and resolve the newly created workspace.
        await homes.include(owners, selected_id)
        if homes.self_id and homes.self_id not in homes.by_cos:
            await profiles.claim_me(svc.pool, account, homes.self_id)
            me = await profiles.me_of(svc.pool, account)
            homes.by_cos[homes.self_id] = me
            homes.cos_of[me.user_id] = homes.self_id
        return homes

    async def include(self, owners: set[str], workspace: UUID | None = None) -> None:
        owners = owners.difference(self.checked_owners, self.by_cos)
        if self.mapped_owners is not None:
            owners.intersection_update(self.mapped_owners)
        if not owners and (workspace is None or workspace in self.cos_of):
            return
        async with self.svc.tx(self.account) as conn:
            rows = await conn.fetch(
                "select id,name,career_os_user_id from app.account_workspaces()"
                " where career_os_user_id=any($1::text[]) or id=$2",
                list(owners),
                workspace,
            )
        self.checked_owners.update(owners)
        for row in rows:
            owner = row["career_os_user_id"]
            if owner:
                home = Principal(row["id"], row["name"], self.account.expires_at)
                self.by_cos[owner] = home
                self.cos_of[home.user_id] = owner

    def of(self, cos_user_id: str | None) -> Principal | None:
        """The home of a Career-OS user's applications, if it exists yet."""
        if not cos_user_id:
            return None
        return self.by_cos.get(cos_user_id)

    def scoped_owner(self, selected: Principal, requested: str | None) -> str | None:
        # Admin Me can browse the owners granted by its upstream token. An unmapped
        # delegated workspace must never fall back to that all-users view.
        if selected.user_id == self.account.user_id and self.kind in ("admin", "super_admin"):
            return requested
        owner = self.cos_of.get(selected.user_id)
        if not owner or (requested is not None and requested != owner):
            raise HTTPException(404, "HubRuby user not found in this workspace")
        return owner

    async def make(self, cos_user: dict[str, Any]) -> Principal:
        """The home of a Career-OS user's applications, its profile made on first use."""
        cos_id = str(cos_user.get("id") or "")
        await self.include({cos_id})
        found = self.of(cos_id)
        if found is not None:
            return found
        name = str(cos_user.get("name") or "")
        pid = await profiles.ensure(self.svc.pool, self.account, cos_id, name)
        made = Principal(pid, name or cos_id, self.account.expires_at)
        self.by_cos[cos_id], self.cos_of[pid] = made, cos_id
        return made


@router.get("/career-os/applications")
async def search(
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
    user_id: str | None = Query(default=None, pattern=OWNER_ID),
    q: str | None = Query(default=None, max_length=200),
    stage: Literal["applied", "interview", "offer", "rejected"] | None = None,
    cursor: str | None = Query(default=None, max_length=8192),
    limit: int | None = Query(default=None, ge=1, le=50),
    include_board: bool = False,
    view: Literal["board"] | None = None,
    list_id: str | None = Query(default=None, pattern=COS_ID),
    progressive: bool = False,
    card_view: bool = False,
    complete_if_small: bool = False,
    complete_board_limit: int = Query(
        default=DEFAULT_COMPLETE_BOARD_LIMIT,
        ge=DEFAULT_COMPLETE_BOARD_LIMIT,
        le=MAX_COMPLETE_BOARD_LIMIT,
    ),
) -> dict[str, Any]:
    """The Career-OS applications the link reads (company, role, stage, whose), each marked
    with whether it was pulled here and whether it changed in Career-OS since. Switched to a
    profile: that profile's Career-OS user only. Otherwise `user_id` (from `/career-os/users`)
    narrows to one Career-OS user."""
    client = client_of(svc)
    async with svc.tx(account) as conn:
        row = await integration_row(conn)
        token = await active_token(svc, conn, account.user_id, row)
    homes = await Homes.load(svc, account, user, link_row=row)
    user_id = homes.scoped_owner(user, user_id)
    if view == "board":
        from copilot_api.tracker_pages import grouped

        if stage or (limit is not None and limit > 25 and not (card_view and list_id and cursor)):
            raise HTTPException(422, "Board pages above 25 cards require a card continuation")
        return await grouped(
            svc,
            homes,
            user,
            token,
            user_id,
            q,
            list_id,
            cursor,
            limit or 12,
            progressive=progressive,
            card_view=card_view,
            complete_if_small=complete_if_small,
            complete_board_limit=complete_board_limit,
        )
    if list_id:
        raise HTTPException(422, "A list requires the board view")
    limit = limit or 25
    params = {k: v for k, v in (("user_id", user_id), ("q", q), ("stage", stage),
                                ("cursor", cursor)) if v}  # fmt: skip
    params["limit"] = str(limit)
    if include_board:
        params["include_board"] = "true"
    try:
        found = await client.search(token, params)
    except CareerOsError as e:
        raise await remote_failed(svc, account, e, token) from e
    return await flat_summary_page(svc, homes, token, user_id, found, include_board)


async def flat_summary_page(
    svc: Services,
    homes: Homes,
    token: str,
    owner: str | None,
    found: dict[str, Any],
    include_board: bool,
) -> dict[str, Any]:
    """Enrich this authorized provider page with the matching saved rows from each workspace."""
    board = TrackerBoard.from_provider(found.get("board")) if include_board else None
    list_ids: set[str] = {entry.id for entry in board.lists} if board else set()
    raws = [obj(e) for e in cast(list[object], found.get("items") or [])]
    if any(
        not obj(r.get("user")).get("id") or (owner and obj(r.get("user")).get("id") != owner)
        for r in raws
    ):
        raise HTTPException(502, "HubRuby returned an application outside the requested owner")
    # Inspect only linked records on this page, in their owning workspaces.
    await homes.include({str(obj(r.get("user"))["id"]) for r in raws})
    page_ids = [str(raw.get("id")) for raw in raws]
    pulled: dict[tuple[UUID, str], Any] = {}
    wanted = {h.user_id: h for r in raws if (h := homes.of(obj(r.get("user")).get("id")))}
    for home in wanted.values():
        async with svc.tx(home) as conn:
            for r in await conn.fetch(
                "select a.id, career_os_application_id, career_os_hash, pulled_at, updated_at,"
                " tracker_edited_at,"
                " career_os_baseline as baseline, career_os_stage_override, company, role, stage,"
                " p.board_id as tracker_board_id, p.list_id as tracker_list_id"
                " from app.applications a"
                " left join app.tracker_placements p on p.application_id=a.id"
                " where career_os_application_id = any($1::text[])",
                page_ids,
            ):
                pulled[(home.user_id, r["career_os_application_id"])] = r
    items: list[dict[str, Any]] = []
    for raw in raws:
        home = homes.of(obj(raw.get("user")).get("id"))
        here = None if home is None else pulled.get((home.user_id, str(raw.get("id"))))
        items.append(summary_out(raw, home, here, board, list_ids, include_board))
    result = {"items": items, "next_cursor": found.get("next_cursor")}
    if include_board:
        result["board"] = board.model_dump() if board else None
    await require_same_link(svc, homes.account, token)
    return result


def summary_out(
    raw: dict[str, Any],
    home: Principal | None,
    here: Any,
    board: TrackerBoard | None,
    list_ids: set[str],
    include_board: bool = True,
    *,
    card_view: bool = False,
) -> dict[str, Any]:
    item: dict[str, Any] = {k: raw.get(k) for k in (
        "id", "company", "role", "stage", "source_site", "url", "created_at", "updated_at",
        "resume")}  # fmt: skip
    item["updated_at"] = item["updated_at"] or item["created_at"]
    item["user"] = user_out(obj(raw.get("user"))) if raw.get("user") else None
    item["profile_id"] = None if home is None else str(home.user_id)
    if include_board:
        source_list = raw.get("board_list_id")
        item["board_list_id"] = (
            source_list if isinstance(source_list, str) and source_list in list_ids else None
        )
    item["pulled"] = None
    if here is not None:
        local_edit = here["tracker_edited_at"]
        upstream_date = source_time(item["updated_at"]) or source_time(item["created_at"])
        if local_edit and (not upstream_date or local_edit > upstream_date):
            item["updated_at"] = local_edit.isoformat()
        tracker = _merge_source(here, {k: item[k] for k in ("company", "role", "stage")})
        if include_board:
            placement = stored_placement(here)
            valid = (
                placement
                and board
                and placement["board_id"] == board.id
                and placement["list_id"] in list_ids
            )
            tracker["tracker_placement"] = placement if valid else None
        changed = (
            None
            if card_view and "content_hash" not in raw
            else here["career_os_hash"] != raw.get("content_hash")
        )
        item["pulled"] = {
            "application_id": str(here["id"]),
            "pulled_at": here["pulled_at"].isoformat() if here["pulled_at"] else None,
            "changed": True if obj(here["baseline"]).get("resume_pending") else changed,
            "tracker": tracker,
        }
    return item


async def authorize_tracker_destination(
    svc: Services, account: Principal, user: Principal, placement: TrackerPlacement
) -> tuple[BoardList, dict[str, Any]]:
    """Validate the linked actor's current board and the selected workspace's live grant."""
    client = client_of(svc)
    async with svc.tx(account) as conn:
        token = await token_of(svc, conn, account.user_id)
        link = await conn.fetchrow(
            "select hub_link_id,token_enc from app.integrations where provider=$1", PROVIDER
        )
    homes = await Homes.load(svc, account, user)
    owner = homes.scoped_owner(user, None)
    params = {"include_board": "true", "limit": "1"}
    if owner:
        params["user_id"] = owner
    try:
        result = await client.search(token, params)
    except CareerOsError as e:
        raise await remote_failed(svc, account, e, token) from e
    await require_same_link(svc, account, token)
    board = TrackerBoard.from_provider(result.get("board"))
    if board and board.id == placement.board_id and link:
        for entry in board.lists:
            if entry.id == placement.list_id:
                return entry, dict(link)
    raise HTTPException(409, "That HubRuby board or list changed. Refresh the tracker.")


@router.get("/career-os/applications/{cos_id}/status")
async def status(cos_id: str, svc: SvcDep, account: AccountDep, user: UserDep) -> dict[str, Any]:
    """Whether a pulled application (of the switched profile) changed in Career-OS since."""
    _check_id(cos_id)
    client = client_of(svc)
    async with svc.tx(account) as conn:
        token = await token_of(svc, conn, account.user_id)
    async with svc.tx(user) as conn:
        row = await conn.fetchrow(
            "select career_os_hash,pulled_at,company,career_os_baseline from app.applications"
            " where career_os_application_id = $1",
            cos_id,
        )
    if row is None:
        raise HTTPException(404, "that application was not pulled")
    homes = await Homes.load(svc, account, user)
    owner = obj(row["career_os_baseline"]).get("owner_id") or homes.cos_of.get(user.user_id)
    if not owner:
        raise HTTPException(404, "HubRuby application not found for this owner")
    try:
        detail = await verified_summary(client, token, cos_id, owner, row["company"])
        if detail is None:
            raise CareerOsError(404, "HubRuby application not found for this owner")
    except CareerOsError as e:
        raise await remote_failed(svc, account, e, token) from e
    return {
        "changed": detail.get("content_hash") != row["career_os_hash"],
        "pulled_at": row["pulled_at"].isoformat() if row["pulled_at"] else None,
        "updated_at": obj(detail.get("application")).get("updated_at"),
    }


def obj(value: object) -> dict[str, Any]:
    """A JSON object from Career-OS, or an empty one."""
    return cast(dict[str, Any], value) if isinstance(value, dict) else {}


def _check_id(cos_id: str) -> None:
    import re

    if not re.fullmatch(COS_ID, cos_id):
        raise HTTPException(422, "not a HubRuby application id")


@router.post("/career-os/applications/{cos_id}/open")
async def open_application(
    cos_id: str,
    body: OpenApplication,
    svc: SvcDep,
    account: AccountDep,
    user: UserDep,
) -> dict[str, Any]:
    """Read an editable tracker row and its stored metadata without starting preparation."""
    return await materialize_application(
        cos_id,
        svc,
        account,
        selected=user,
        expected_owner=body.user_id,
        include_materials=body.include_materials,
        company_hint=body.company_hint,
    )


@router.post("/career-os/applications/{cos_id}/pull")
async def pull(cos_id: str, svc: SvcDep, account: AccountDep) -> dict[str, Any]:
    """Older clients explicitly replace the copy with the provider's current fields."""
    return await materialize_application(cos_id, svc, account)


def _fingerprint(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode()).hexdigest()


def _merge_source(row: Any, incoming: dict[str, Any]) -> dict[str, Any]:
    """Use the provider value only while the local field still matches its prior source."""
    baseline = row["baseline"]
    # Old clients recorded the import time and the last local edit, but no per-field
    # baseline. An untouched legacy copy can safely follow upstream in full.
    if baseline is None and row["pulled_at"] and row["updated_at"] <= row["pulled_at"]:
        merged = incoming
    else:
        merged = {
            k: v if baseline and baseline.get(k) == _fingerprint(row[k]) else row[k]
            for k, v in incoming.items()
        }
    if row["career_os_stage_override"] and "stage" in incoming:
        return {**merged, "stage": row["stage"]}
    return merged


async def verified_summary(
    client: CareerOsClient, token: str, source: str, owner: str, hint: str | None
) -> dict[str, Any] | None:
    """An exact owner and source match from a fresh read; the display hint grants no authority."""
    result = await client.board_lookup(token, [source], owner, hint)
    rows = result.get("items")
    if not isinstance(rows, list):
        raise CareerOsError(502, "HubRuby returned an invalid application lookup")
    exact = "board" in result and "next_cursor" not in result
    for value in cast(list[Any], rows):
        row = obj(value)
        if row.get("id") != source:
            continue  # Older providers ignore the requested ID and return one ordinary search page.
        if obj(row.get("user")).get("id") != owner:
            raise CareerOsError(404, "HubRuby application not found for this owner")
        if row.get("content_hash"):
            return {
                "application": row,
                "user": row["user"],
                "content_hash": row["content_hash"],
                # Exact board lookup and the file-text opt-out shipped together. A legacy
                # provider ignores both parameters and may parse the PDF on its detail route.
                "stored_detail_read": exact and isinstance(row.get("matches_query"), bool),
            }
    if not exact and (result.get("next_cursor") is not None or hint):
        # An old provider ignores the exact-id argument. A partial page or a stale company
        # hint cannot prove revocation. The desktop can retain its authorized board summary.
        raise CareerOsError(503, "HubRuby could not confirm this application on its summary page")
    return None


async def read_application(
    client: CareerOsClient,
    token: str,
    source: str,
    owner: str | None,
    include_materials: bool,
    hint: str | None,
    passive: bool = False,
) -> tuple[dict[str, Any], bool]:
    summary = None
    if owner and (passive or not include_materials):
        try:
            summary = await verified_summary(client, token, source, owner, hint)
        except CareerOsError as exc:
            if exc.status < 500 or passive:
                raise
        else:
            if summary and (not include_materials or not summary["stored_detail_read"]):
                return summary, True
            if passive and summary is None:
                raise CareerOsError(404, "HubRuby application not found for this owner")
    try:
        return await client.application(token, source), False
    except CareerOsError as exc:
        if exc.status < 500 or not owner or not include_materials:
            raise
        # Older providers may fail while reading optional document text inside the full-detail
        # request. A separately authorized source summary still lets the role open.
        summary = summary or await verified_summary(client, token, source, owner, hint)
        if summary is None:
            raise
        return summary, True


def source_time(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


async def materialize_application(
    cos_id: str,
    svc: Services,
    account: Principal,
    *,
    selected: Principal | None = None,
    expected_owner: str | None = None,
    include_materials: bool = True,
    company_hint: str | None = None,
    prepare: bool = False,
    expected_local_id: UUID | None = None,
    skip_attachment: bool = False,
) -> dict[str, Any]:
    _check_id(cos_id)
    client = client_of(svc)
    async with svc.tx(account) as conn:
        token = await token_of(svc, conn, account.user_id)
    homes = await Homes.load(svc, account, selected, expected_owner)
    passive = selected is not None and not prepare
    observed = None
    pending = False
    if selected is not None:
        homes.scoped_owner(selected, expected_owner)
        known = homes.of(expected_owner)
        if known is not None:
            async with svc.tx(known) as conn:
                previous = await conn.fetchrow(
                    "select career_os_hash, career_os_baseline from app.applications"
                    " where career_os_application_id=$1",
                    cos_id,
                )
                if previous:
                    observed = previous["career_os_hash"]
                    saved = obj(previous["career_os_baseline"])
                    pending = bool(
                        saved.get("resume_pending") or (prepare and saved.get("file_on_setup"))
                    )
    # Every path rechecks the live owner's grant before using a saved row.
    try:
        detail, summary_only = await read_application(
            client, token, cos_id, expected_owner, include_materials, company_hint, passive
        )
        app = PulledApplication.model_validate(bounded_application(obj(detail.get("application"))))
    except ValidationError as e:
        raise HTTPException(502, "HubRuby sent an application this app cannot store") from e
    except CareerOsError as e:
        raise await remote_failed(svc, account, e, token) from e
    upstream = obj(detail.get("application"))
    source_created = source_time(upstream.get("created_at"))
    source_updated = source_time(upstream.get("updated_at")) or source_created
    owner = obj(detail.get("user"))
    if app.id != cos_id or not owner.get("id"):
        raise HTTPException(502, "HubRuby returned an unexpected application or owner")
    if expected_owner is not None and owner["id"] != expected_owner:
        raise HTTPException(404, "HubRuby application not found for this owner")
    content_hash = str(detail.get("content_hash") or "")
    if not content_hash:
        raise HTTPException(502, "HubRuby did not identify the application revision")
    version = obj(detail.get("resume_version"))
    base = obj(detail.get("base_resume"))
    file: ResumeFile | None = None
    include_materials = include_materials and not summary_only
    file_pending = not include_materials
    deferred_file = bool((passive or skip_attachment) and include_materials and version.get("file"))
    if (
        not passive
        and not skip_attachment
        and include_materials
        and version.get("file")
        and (selected is None or observed != content_hash or pending)
    ):
        try:
            file = await client.resume_file(token, cos_id)
        except CareerOsError as e:
            if e.status < 500 and e.status not in (413, 415, 429):
                raise await remote_failed(svc, account, e, token) from e
        else:
            if file is None:
                # A missing file and a withdrawn owner grant can both return 404.
                # Recheck the role itself before saving anything from its earlier response.
                try:
                    latest = await client.application(token, cos_id)
                except CareerOsError as e:
                    raise await remote_failed(svc, account, e, token) from e
                if (
                    obj(latest.get("application")).get("id") != cos_id
                    or obj(latest.get("user")).get("id") != owner["id"]
                ):
                    raise HTTPException(404, "HubRuby application not found for this owner")
                if latest.get("content_hash") != content_hash:
                    raise HTTPException(409, "The HubRuby application changed. Open it again.")
        if file is not None and file.content_type not in FILE_TYPES:
            file = None
        file_pending = file is None
    await require_same_link(svc, account, token)
    user = await homes.make(owner)
    uid = user.user_id
    fields = {
        "company": app.company,
        "role": app.role,
        "url": app.url,
        "source_site": app.source_site,
        "stage": app.stage if app.stage in STAGES else "applied",
        "note": app.note,
        "jd_text": str(obj(detail.get("job_description")).get("text") or "").replace("\x00", "")[
            :50_000
        ],
    }
    source_label = (
        _label("HubRuby resume", version.get("created_at"))
        if version
        else _label("HubRuby base resume", base.get("updated_at"))
    )
    baseline: dict[str, Any] = {k: _fingerprint(v) for k, v in fields.items()}
    baseline["owner_id"] = str(owner["id"])
    if selected is not None:
        baseline["prepare_deferred"] = "1"
    source_kind = (
        "tailored" if version else "base" if base else obj(detail.get("application")).get("resume")
    )
    if source_kind in ("tailored", "base"):
        label = (
            source_label
            if version or base
            else "HubRuby resume"
            if source_kind == "tailored"
            else "HubRuby base resume"
        )
        baseline["source_resume"] = {"kind": source_kind, "label": label}
    if deferred_file:
        baseline["file_on_setup"] = "1"

    def with_source_file(out: dict[str, Any]) -> dict[str, Any]:
        # Keep the upstream filename out of plaintext application metadata. The full stored
        # file and its name are encrypted only when it is selected for a session.
        filename = obj(version.get("file")).get("filename")
        if isinstance(filename, str) and filename.strip() and out.get("source_resume"):
            out["source_resume"] = {**out["source_resume"], "filename": filename.strip()[:200]}
        return out

    baseline["resume_label"] = _fingerprint(source_label)
    async with svc.tx(user) as conn:
        # Protect the first INSERT as well as an existing row. Shared user/admin
        # windows can open the same source concurrently.
        await conn.execute(
            "select pg_advisory_xact_lock(hashtextextended($1,0))", f"hubruby-applications:{uid}"
        )
        existing = await conn.fetchrow(
            "select id,career_os_hash,career_os_baseline as baseline,created_at,updated_at,"
            "pulled_at,"
            " tracker_edited_at,source_clock_verified,source_creation_known,"
            " requires_setup_selection,"
            " career_os_stage_override, company, role, url, source_site, stage, note, jd_text"
            " from app.applications"
            " where career_os_application_id=$1 for update",
            cos_id,
        )
        # Separate provenance from the import clock. Older imports used the instant of
        # browsing for both business dates. An edit after that import is still provable.
        local_edit = None
        if existing is not None:
            local_edit = existing["tracker_edited_at"]
            if (
                local_edit is None
                and not existing["source_clock_verified"]
                and existing["pulled_at"]
                and existing["updated_at"] > existing["pulled_at"]
            ):
                # A source can itself publish future dates. Only infer an old local edit
                # while the record has never been assigned its source's business clock.
                local_edit = existing["updated_at"]
        record_updated = (
            max(source_updated, local_edit)
            if source_updated and local_edit
            else source_updated or local_edit
        )
        clock_known = source_updated is not None
        if (
            existing is not None
            and not existing["requires_setup_selection"]
            and (
                existing["baseline"] is None or obj(existing["baseline"]).get("legacy_setup_import")
            )
        ):
            baseline["legacy_setup_import"] = "1"
        if expected_local_id is not None and (
            existing is None or existing["id"] != expected_local_id
        ):
            raise HTTPException(404, "The selected application is no longer available")
        if (
            selected is not None
            and existing is not None
            and (
                (
                    existing["career_os_hash"] == content_hash
                    and (
                        not include_materials
                        or not (
                            obj(existing["baseline"]).get("resume_pending")
                            or (prepare and obj(existing["baseline"]).get("file_on_setup"))
                        )
                    )
                )
                or (
                    existing["career_os_hash"] != observed
                    and existing["career_os_hash"] != content_hash
                )
            )
        ):
            # Correct historical preview timestamps on the first authoritative unchanged
            # read. A stale concurrent snapshot must never overwrite newer source metadata.
            if (
                existing["career_os_hash"] == content_hash
                and (source_created or source_updated)
                and (
                    not existing["source_clock_verified"]
                    or (
                        source_created
                        and (
                            not existing["source_creation_known"]
                            or source_created != existing["created_at"]
                        )
                    )
                    or (record_updated and record_updated != existing["updated_at"])
                )
            ):
                await conn.execute(
                    "update app.applications set created_at=coalesce($2,created_at),"
                    " updated_at=coalesce($3,updated_at),tracker_edited_at=$4,"
                    " source_clock_verified=true,"
                    " source_creation_known=source_creation_known or $2 is not null"
                    " where id=$1",
                    existing["id"],
                    source_created,
                    record_updated,
                    local_edit,
                )
            # A newer concurrent open wins. Repeated opens do not enqueue work, fetch
            # another résumé file, or replace a field the person edited in CoRuby.
            if (
                not passive
                and existing["baseline"] is None
                and existing["career_os_hash"] == content_hash
            ):
                await conn.execute(
                    "update app.applications set career_os_baseline=$2::jsonb where id=$1",
                    existing["id"],
                    baseline,
                )
            out = await application_out(svc, conn, uid, existing["id"], detail=True)
            assert out is not None
            return {**with_source_file(out), "profile_id": str(uid)}
        if selected is not None and existing is None and observed is not None:
            raise HTTPException(409, "The local application changed. Open it again.")
        prior: dict[str, str] | None = None
        if existing is None:
            app_id = uuid7()
            await conn.execute(
                "insert into app.applications (id,user_id,company,role,url,source_site,stage,note,"
                " jd_text,career_os_application_id,career_os_hash,pulled_at,created_at,"
                "updated_at,source_clock_verified,source_creation_known)"
                " values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),coalesce($12,now()),"
                "coalesce($13,$12,now()),$14,$12 is not null)",
                app_id,
                uid,
                *fields.values(),
                cos_id,
                content_hash,
                source_created,
                record_updated,
                clock_known,
            )
        else:
            app_id = existing["id"]
            if summary_only:
                # A summary cannot withdraw a richer document or note. Keep both their values
                # and original fingerprints so a later full read can still merge local edits.
                previous_baseline = obj(existing["baseline"])
                if previous_baseline.get("source_resume") and obj(
                    previous_baseline["source_resume"]
                ).get("kind") == obj(baseline.get("source_resume")).get("kind"):
                    baseline["source_resume"] = previous_baseline["source_resume"]
                for name in ("note", "jd_text", "resume_label"):
                    if name in fields:
                        fields[name] = existing[name]
                    if name in previous_baseline:
                        baseline[name] = previous_baseline[name]
                    else:
                        baseline.pop(name, None)
            if selected is not None:
                fields = _merge_source(existing, fields)
                prior = cast(dict[str, str] | None, existing["baseline"]) or {}
            await conn.execute(
                "update app.applications set company=$2,role=$3,url=$4,source_site=$5,stage=$6,"
                " note=$7,jd_text=$8,career_os_hash=$9,pulled_at=now(),"
                " created_at=coalesce($11,created_at),"
                " updated_at=coalesce($12,updated_at),tracker_edited_at=$13,"
                " source_clock_verified=source_clock_verified or $14,"
                " source_creation_known=source_creation_known or $11 is not null,"
                " career_os_stage_override=career_os_stage_override and $10 where id=$1",
                app_id,
                *fields.values(),
                content_hash,
                selected is not None,
                source_created,
                record_updated,
                local_edit,
                clock_known,
            )
        # Retain the last usable document/pairing when only an optional attachment fails.
        old_resume = obj(existing["baseline"]).get("resume_id", "") if existing else ""
        resume = None
        if include_materials and not (file_pending and old_resume):
            try:
                resume = await _sync_application_resume(
                    svc,
                    conn,
                    uid,
                    app_id,
                    version,
                    base,
                    file,
                    source_label,
                    prior,
                    selected is not None,
                    deferred_file,
                )
            except ResumeStorageUnavailable:
                file_pending = True
        baseline["resume_id"] = (
            str(resume[0]) if resume else old_resume if file_pending or deferred_file else ""
        )
        if file_pending:
            baseline["resume_pending"] = "1"
        if summary_only:
            baseline["detail_pending"] = "1"
        await conn.execute(
            "update app.applications set career_os_baseline=$2::jsonb where id=$1", app_id, baseline
        )
        if selected is None and include_materials:  # Explicit legacy pull requested preparation.
            await select_for_real_setup(conn, uid, account.user_id, app_id)
            await enqueue_packs(svc, conn, uid, app_id)
        if selected is None and resume and resume[1]:
            await svc.extract_resume(conn, uid, resume[0], resume[1])
        out = await application_out(svc, conn, uid, app_id, detail=True)
    async with svc.tx(account) as conn:
        await conn.execute(
            "update app.integrations set last_sync_at=now() where provider=$1", PROVIDER
        )
    assert out is not None
    return {
        **with_source_file(out),
        "pulled": "new" if existing is None else "again",
        "profile_id": str(uid),
    }


def _label(prefix: str, when: object) -> str:
    day = str(when or "")[:10]
    return f"{prefix} ({day})" if day else prefix


async def _sync_application_resume(
    svc: Services, conn: Conn, uid: UUID, app_id: UUID, version: dict[str, Any],
    base: dict[str, Any], file: ResumeFile | None, label: str, prior: dict[str, str] | None,
    passive: bool, deferred_file: bool,
) -> tuple[UUID, str | None] | None:  # fmt: skip
    if prior is not None:
        local_choice = await resumes.local_tailored_choice(conn, app_id)
        if local_choice:
            return local_choice, None
        # Editing an imported document converts its existing version to a local source.
        # Keep that document even if HubRuby now offers another version or falls back to its base.
        if "resume_id" in prior:
            previous = prior["resume_id"]
            local = await conn.fetchval(
                "select id from app.resume_versions where id=$1 and source<>'career_os' for share",
                UUID(previous) if previous else None,
            )
        else:
            # Legacy imports lack a tracked source ID. Preserve an existing local auto-pairing.
            local = await conn.fetchval(
                "select v.id from app.applications a join app.resume_versions v "
                "on v.id=app.paired_resume(a.id) where a.id=$1 and a.resume_version_id is null "
                "and v.source<>'career_os' for share of v",
                app_id,
            )
        if local:
            return local, None
    old_label = None if prior is None else prior.get("resume_label", "")
    if version:
        return await _pull_resume(
            svc,
            conn,
            uid,
            app_id,
            "tailored",
            f"resume_version:{version.get('id')}",
            label,
            str(version.get("text") or ""),
            file,
            old_label,
            passive=passive,
            deferred_file=deferred_file,
        )
    if not str(base.get("text") or "").strip():
        return None
    mine = await conn.fetchrow("select career_os_ref from app.resume_versions where kind='base'")
    ref = "base:career-os"
    kind = "base" if mine is None or mine["career_os_ref"] == ref else "tailored"
    return await _pull_resume(
        svc,
        conn,
        uid,
        app_id,
        kind,
        ref,
        label,
        str(base["text"]),
        None,
        old_label,
        passive=passive,
    )


async def _pull_resume(
    svc: Services, conn: Conn, uid: UUID, app_id: UUID, kind: str, ref: str, label: str,
    text: str, file: ResumeFile | None, old_label_hash: str | None = None,
    *, passive: bool = False, deferred_file: bool = False,
) -> tuple[UUID, str | None] | None:  # fmt: skip
    """Return the selected local ID and the content hash that needs extraction, if any."""
    if not text.strip() and file is None:
        return None
    sha = (resumes.sha256_text(text) if text.strip()
           else hashlib.sha256(file.body).hexdigest())  # type: ignore[union-attr]  # fmt: skip
    file_sha = hashlib.sha256(file.body).hexdigest() if file is not None else None
    if kind == "base":
        current = await conn.fetchrow(
            "select id,label,content_sha256,file_sha256,source from app.resume_versions "
            "where kind='base' for update"
        )
    else:
        current = await conn.fetchrow(
            "select id,label,content_sha256,file_sha256,source from app.resume_versions"
            " where application_id = $1 and career_os_ref is not null"
            " order by created_at desc limit 1 for update",
            app_id,
        )
    if (
        current is not None
        and old_label_hash is not None
        and _fingerprint(current["label"]) != old_label_hash
    ):
        label = current["label"]
    version = current["id"] if current is not None else uuid7()
    if (
        current is not None
        and current["source"] == "career_os"
        and current["content_sha256"] == sha
        and (deferred_file or current["file_sha256"] == file_sha)
    ):
        await conn.execute(
            "update app.resume_versions set label=$2,career_os_ref=$3,pulled_at=now() where id=$1",
            version,
            label,
            ref,
        )
        return version, None
    sealed, key_version = await svc.crypto.encrypt(conn, uid, "resume_versions", str(version), text)
    file_key = name_enc = file_type = None
    if file is not None:
        body, _ = await svc.crypto.encrypt_bytes(
            conn, uid, "resume_versions", f"{version}:file", file.body
        )
        name_enc, _ = await svc.crypto.encrypt(
            conn, uid, "resume_versions", f"{version}:file-name", file.filename[:200]
        )
        # Revision objects are immutable: never overwrite a file pinned by older history.
        file_key = resume_file_key(uid, version) + "/" + str(uuid7())
        file_type = file.content_type
        try:
            await svc.store.put(file_key, body, "application/octet-stream")
        except Exception as exc:
            # Only the optional object write can degrade. Database and crypto failures propagate.
            raise ResumeStorageUnavailable from exc
    now = datetime.now(UTC)
    status = "saved" if passive else "extracting"
    if current is None:
        await conn.execute(
            "insert into app.resume_versions (id, user_id, kind, application_id, label, source,"
            " text_enc, key_version, file_s3_key, file_name_enc, file_content_type,"
            " content_sha256, status, career_os_ref, pulled_at, file_sha256)"
            " values ($1, $2, $3, $4, $5, 'career_os', $6, $7, $8, $9, $10, $11, $15,"
            " $12, $13, $14)",
            version, uid, kind, app_id if kind == "tailored" else None, label, sealed,
            key_version, file_key, name_enc, file_type, sha, ref, now, file_sha, status,
        )  # fmt: skip
    else:
        await conn.execute(
            "update app.resume_versions set source = 'career_os', label = $2, text_enc = $3,"
            " key_version = $4, document_id = null, file_s3_key = $5, file_name_enc = $6,"
            " file_content_type = $7, content_sha256 = $8, career_os_ref = $9, pulled_at = $10,"
            " status = $12, file_sha256=$11,"
            " updated_at = now() where id = $1",
            version, label, sealed, key_version, file_key, name_enc, file_type, sha, ref, now,
            file_sha, status,
        )  # fmt: skip
    return version, sha
