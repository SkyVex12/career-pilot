"""Shared services and request dependencies.

Every request carries an access token (Google's or Cognito's, the API's own after an email or
Career-OS sign-in, or the dev token locally). The first request of a new user creates their
`app.accounts` row from the token; an email or Career-OS sign-in's account is made by the sign-in
itself instead.
Every handler then runs its queries inside `services.tx(user)`, which opens a transaction that
sets `app.user_id` first (ARCHITECTURE.md, "Row-level security").

A request may name one of the account's profiles (`x-copilot-profile`; ARCHITECTURE.md,
"Profiles"). `UserDep` is then the profile, so the handler reads and writes the profile's rows;
`AccountDep` is always the signed-in account, for what belongs to the account (its settings,
its Career-OS link, its deletion).

With `require_career_os` on, the routers that do the work (documents, applications, resumes,
sessions, employers) also take `require_link`: an account without an active Career-OS link gets
a 403 asking to link it there. Sign-in, settings, profiles and the link itself stay open, so
the app can still link the account.
"""

import logging
from collections.abc import AsyncGenerator, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal
from uuid import UUID

import asyncpg
import httpx2
from fastapi import Depends, Header, HTTPException, Request, Response

from copilot_api.cache_context import snapshot
from copilot_api.careeros_signin import CareerOsSignIn
from copilot_api.config import ApiSettings
from copilot_api.emailauth import EmailSignIn
from copilot_api.private_delivery import PrivateDelivery
from copilot_api.tokens import TokenService
from copilot_core import (
    careeros,
    identities,
    jobs,
    keys,
    logs,
    operations,
    pack_operations,
    profiles,
)
from copilot_core.auth import CAREER_OS, AuthError, Principal, TokenVerifier, bearer_token
from copilot_core.careeros import CareerOsClient
from copilot_core.crypto import UserCrypto
from copilot_core.db import Conn, actor_account, user_tx
from copilot_core.llm import LLMProvider, ModelRouter, Route
from copilot_core.model_routes import ModelRoutePolicy
from copilot_core.packs import Digest
from copilot_core.providers import make_providers, openai_params
from copilot_core.storage import ObjectStore
from copilot_core.valkey_client import Valkey

log = logging.getLogger(__name__)


@dataclass
class Services:
    settings: ApiSettings
    pool: asyncpg.Pool
    valkey: Valkey
    queue: jobs.JobQueue
    store: ObjectStore
    crypto: UserCrypto
    verifier: TokenVerifier
    career_os: CareerOsClient | None = None  # None: COPILOT_CAREER_OS_URL is unset
    email: EmailSignIn | None = None  # None: COPILOT_EMAIL_SIGN_IN is off
    cos_sign_in: CareerOsSignIn | None = None  # None: the stage has no Career-OS sign-in
    tokens: TokenService | None = None  # the API's own tokens, when either of the two is on
    model_policy: ModelRoutePolicy | None = None
    model_providers: Sequence[LLMProvider] | None = None
    private_delivery: PrivateDelivery | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.queue, pack_operations.ObservedQueue):
            self.queue = pack_operations.ObservedQueue(self.queue, self.valkey)

    async def close_model_providers(self) -> None:
        await _close_providers(self.model_providers or ())
        self.model_providers = None

    @asynccontextmanager
    async def tx(
        self,
        user: Principal,
        *,
        isolation: Literal["repeatable_read"] | None = None,
    ) -> AsyncGenerator[Conn]:
        active = snapshot.get()
        if active is not None and active.user.user_id == user.user_id:
            # DataCacheRoute already opens its snapshot at repeatable-read isolation.
            yield active.conn
            return
        async with user_tx(
            self.pool,
            user.user_id,
            isolation=isolation,
            actor_account_id=actor_account.get() or user.user_id,
        ) as conn:
            yield conn

    async def enqueue(
        self, job_type: str, key: str, user_id: UUID | None, payload: Mapping[str, Any],
        delay_s: int = 0, *, conn: Conn | None = None,
    ) -> None:  # fmt: skip
        message = jobs.envelope(job_type, key, user_id, payload)
        if conn is not None:
            await self.accept(conn, message, delay_s=delay_s)
        elif user_id is not None:
            async with self.tx(Principal(user_id, "", None)) as connection:
                await self.accept(connection, message, delay_s=delay_s)
        else:
            raise ValueError("system work must be accepted by a system transaction")

    async def accept(
        self,
        conn: Conn,
        message: Mapping[str, Any],
        *,
        delay_s: int = 0,
    ) -> None:
        """Commit accepted work atomically with the domain mutation that requested it."""
        await operations.enqueue(
            conn,
            message,
            account_id=actor_account.get(),
            available_at=datetime.now(UTC) + timedelta(seconds=delay_s),
        )

    async def digest_version(self, user_id: UUID) -> str | None:
        raw = await self.valkey.get(keys.digest(user_id))
        return None if raw is None else Digest.model_validate_json(raw).version

    async def extract_resume(self, conn: Conn, uid: UUID, version: UUID, sha: str) -> None:
        revision = await conn.fetchval(
            "select current_revision_id from app.resume_versions where id=$1", version
        )
        await self.accept(conn, jobs.resume_extract(uid, version, sha, resume_revision_id=revision))


async def _close_providers(providers: Sequence[LLMProvider]) -> None:
    for provider in providers:
        client = getattr(provider, "client", None)
        if client is not None:
            await client.close()


@asynccontextmanager
async def interactive_router(svc: Services, job: str) -> AsyncGenerator[ModelRouter]:
    """Pin the pack model for one Ask or practice response, including its fallbacks."""
    if svc.model_policy is None:
        settings = svc.settings
        providers = make_providers(settings, timeout_s=120)
    else:
        settings = await svc.model_policy.settings_for(svc.settings, svc.pool)
        if svc.model_providers is None:
            svc.model_providers = make_providers(svc.settings, timeout_s=120)
        providers = svc.model_providers
    try:
        routes: list[Route] = []
        for provider in providers:
            if provider.name == "openai":
                model, _ = settings.openai_route("pack")
                params = openai_params(settings, "pack")
            else:
                model = (
                    settings.bedrock_sonnet_model
                    if provider.name == "bedrock"
                    else settings.sonnet_model
                )
                params = {"thinking": {"type": "adaptive"}}
            routes.append(Route(provider, model, params))
        yield ModelRouter({job: routes}, first_token_timeout_s=60)
    finally:
        if svc.model_policy is None:
            await _close_providers(providers)


def services(request: Request) -> Services:
    return request.app.state.services


async def userinfo_email(settings: ApiSettings, token: str) -> str | None:
    """Cognito access tokens carry no email; its userInfo endpoint returns it (first login)."""
    if not settings.cognito_domain:
        return None
    url = settings.cognito_domain.rstrip("/") + "/oauth2/userInfo"
    async with httpx2.AsyncClient(timeout=5.0) as client:
        response = await client.get(url, headers={"Authorization": f"Bearer {token}"})
    if response.status_code != 200:
        return None
    email = response.json().get("email")
    return str(email) if email else None


def hubruby_signup_required() -> HTTPException:
    return HTTPException(
        403,
        {
            "code": "hubruby_signup_required",
            "message": "Create your account or sign in with HubRuby to start using CoRuby.",
        },
    )


async def current_account(
    svc: Annotated[Services, Depends(services)],
    authorization: Annotated[str | None, Header()] = None,
) -> Principal:
    active = snapshot.get()
    if active is not None and active.authorization == authorization:
        actor_account.set(active.account.user_id)
        return active.account
    token = bearer_token(authorization)
    if token is None:
        raise HTTPException(401, "missing bearer token", headers={"WWW-Authenticate": "Bearer"})
    try:
        principal = await svc.verifier.verify(token)
    except AuthError as e:
        raise HTTPException(401, str(e), headers={"WWW-Authenticate": "Bearer"}) from e
    if principal.new_identity:
        # A Google sign-in nothing has recorded yet: an account from before identities, or
        # the account an email sign-in made for the same address (copilot_core.identities).
        principal = await identities.adopt_google(svc.pool, principal)
    actor_account.set(principal.user_id)
    logs.set_ids(user_id=principal.user_id)
    async with svc.tx(principal) as conn:
        known = await conn.fetchval(
            "select status from app.accounts where id = $1",
            principal.user_id,
        )
        if known is None and await conn.fetchval(
            "select 1 from app.account_tombstones where account_id=$1", principal.user_id
        ):
            known = "retired"
    if known is not None and known != "active":
        raise HTTPException(401, "this account is inactive", headers={"WWW-Authenticate": "Bearer"})
    if known is None:
        if principal.provider in ("email", CAREER_OS) or (
            principal.provider == "google" and not principal.new_identity
        ):
            # App-issued tokens and already-resolved Google identities cannot recreate
            # a deleted account. A fresh Google identity is handled by adopt_google above.
            raise HTTPException(
                401, "this account no longer exists; sign in again",
                headers={"WWW-Authenticate": "Bearer"},
            )  # fmt: skip
        if svc.settings.hubruby_accounts:
            raise hubruby_signup_required()
        email = principal.email or await userinfo_email(svc.settings, token)
        if not email:
            raise HTTPException(403, "the token carries no email for the new account")
        try:
            async with svc.tx(principal) as conn:
                await conn.execute(
                    "insert into app.accounts (id, email, display_name) values ($1, $2, $3)"
                    " on conflict (id) do nothing",
                    principal.user_id,
                    email,
                    principal.display_name,
                )
                if principal.new_identity:
                    await identities.record_google(conn, principal)
        except asyncpg.UniqueViolationError as e:  # the email belongs to another account
            raise HTTPException(409, "this email belongs to another account") from e
        log.info("created user %s on first login", principal.user_id)
    return principal


async def current_user(
    svc: Annotated[Services, Depends(services)],
    account: Annotated[Principal, Depends(current_account)],
    response: Response,
    x_copilot_profile: Annotated[str | None, Header()] = None,
) -> Principal:
    """The principal the request acts for: the account, or the profile it names."""
    active = snapshot.get()
    if (
        active is not None
        and active.account.user_id == account.user_id
        and active.profile == x_copilot_profile
    ):
        principal = active.user
    else:
        try:
            principal = await profiles.resolve(svc.pool, account, x_copilot_profile)
        except profiles.ProfileError as e:
            raise HTTPException(404, f"profile: {e}") from e
    response.headers["X-Copilot-Account"] = str(account.user_id)
    response.headers["X-Copilot-Workspace"] = str(principal.user_id)
    if principal is not account:
        logs.set_ids(user_id=principal.user_id)
    return principal


async def require_link(
    svc: Annotated[Services, Depends(services)],
    account: Annotated[Principal, Depends(current_account)],
) -> None:
    """403 for an account without an active Career-OS link, when the
    stage requires one. The link is the account's, whichever profile the request names."""
    if not svc.settings.require_career_os:
        return
    async with svc.tx(account) as conn:
        linked = await careeros.is_linked(conn)
    if not linked:
        raise HTTPException(403, careeros.REQUIRED_MESSAGE)


SvcDep = Annotated[Services, Depends(services)]
AccountDep = Annotated[Principal, Depends(current_account)]
UserDep = Annotated[Principal, Depends(current_user)]
