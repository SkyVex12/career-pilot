"""Copilot API (ARCHITECTURE.md, "REST API"): base path /v1, a bearer token on every request."""

import asyncio
import logging
import os
import re
import time
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from copilot_api.careeros_signin import CareerOsSignIn
from copilot_api.config import ApiSettings
from copilot_api.deps import Services, require_link
from copilot_api.emailauth import EmailSignIn
from copilot_api.mailer import make_mailer
from copilot_api.private_delivery import PrivateDelivery
from copilot_api.routes import (
    admin_admission,
    admin_minutes,
    admin_model_routes,
    applications,
    ask,
    auth,
    calendar,
    calendar_appointments,
    calendar_materials,
    career_os,
    career_os_auth,
    client_capabilities,
    companion,
    documents,
    downloads,
    email_auth,
    employers,
    me,
    narration,
    overlay_notes,
    personal_ai,
    personal_ai_oauth,
    practice,
    profiles,
    project_chat_history,
    resumes,
    screen_returns,
    seats,
    session_audit,
    session_feedback,
    sessions,
    support,
    support_reports,
    sync,
    usage_history,
    wallet,
    work_connectors,
    xruby_browser,
    xruby_oauth,
    xruby_reads,
    xruby_work_evidence,
)
from copilot_api.tokens import TokenService
from copilot_core import __version__, logs, operations, versions
from copilot_core.auth import make_verifier
from copilot_core.careeros import CareerOsClient, make_client
from copilot_core.crypto import UserCrypto, make_key_provider
from copilot_core.db import actor_account, create_pool
from copilot_core.dotenv import load_dotenv
from copilot_core.identities import Identities
from copilot_core.jobs import SqsJobQueue
from copilot_core.model_routes import ModelRoutePolicy
from copilot_core.ruby_billing import report_connection
from copilot_core.storage import S3Store
from copilot_core.valkey_client import make_valkey
from copilot_protocol.models import ClientOutdated

SERVICE = "api"
SESSION_PATH = re.compile(r"/v1/sessions/([0-9a-fA-F-]{36})(?:/|$)")

log = logging.getLogger(__name__)


class RequestLog:
    """One line per request (method, path, status, time), with the session id bound for
    requests under /v1/sessions/{id}, so a session's API calls show up next to its gateway and
    worker lines in CloudWatch. Pure ASGI, so the ids reach the handler's context."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] == "/healthz":
            await self.app(scope, receive, send)
            return
        match = SESSION_PATH.match(scope["path"])
        logs.set_ids(session_id=match.group(1).lower() if match else None)
        started = time.monotonic()
        status: dict[str, Any] = {"code": 500}

        async def send_status(message: Message) -> None:
            if message["type"] == "http.response.start":
                status["code"] = message["status"]
            await send(message)

        actor_token = actor_account.set(None)
        lease_token = operations.current_lease.set(None)
        try:
            await self.app(scope, receive, send_status)
        finally:
            operations.current_lease.reset(lease_token)
            actor_account.reset(actor_token)
            log.info(
                "%s %s %s %.0fms", scope["method"], scope["path"], status["code"],
                (time.monotonic() - started) * 1000,
            )  # fmt: skip


class VersionGuard:
    """An app older than min_client_version (its `x-copilot-client` header, desktop-<version>)
    gets HTTP 426 with the `ClientOutdated` body on every /v1 request, and updates at once.
    Requests without the header (0.1.0, curl, the tests) pass."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"].startswith("/v1/"):
            client = next(
                (
                    v.decode("latin-1")
                    for k, v in scope["headers"]
                    if k == versions.CLIENT_HEADER.encode()
                ),
                None,
            )
            minimum: str = scope["app"].state.services.settings.min_client_version
            if versions.is_outdated(client, minimum):
                assert client is not None
                body = ClientOutdated.model_validate(versions.outdated(client, minimum))
                log.info("refused %s: older than the minimum %s", client, minimum)
                response = JSONResponse(body.model_dump(exclude_none=True), status_code=426)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


async def build_services(settings: ApiSettings) -> Services:
    store = S3Store(settings)
    if settings.env in ("dev", "test"):
        await store.ensure_bucket()
    pool = await create_pool(settings.database_url, settings.db_pool_min, settings.db_pool_max)
    valkey = make_valkey(settings.valkey_url, settings.valkey_cluster)
    crypto = UserCrypto(make_key_provider(settings), settings.dek_cache_ttl_s)
    career_os = make_client(settings.career_os_url, settings.career_os_timeout_s)
    own_tokens = settings.email_sign_in or settings.career_os_sign_in
    tokens = TokenService(settings, pool) if own_tokens else None
    return Services(
        settings=settings,
        pool=pool,
        valkey=valkey,
        private_delivery=PrivateDelivery(make_valkey(settings.project_delivery_url)),
        queue=SqsJobQueue(
            settings.sqs_queue_url, settings.aws_region, endpoint_url=settings.sqs_endpoint or None
        ),
        store=store,
        crypto=crypto,
        # Asked on every request (no remembering): the API also writes identities, and must
        # see an account's deletion at once.
        verifier=make_verifier(settings, Identities(pool, ttl_s=0)),
        career_os=career_os,
        email=EmailSignIn(settings, pool, valkey, make_mailer(settings), tokens=tokens)
        if settings.email_sign_in
        else None,
        cos_sign_in=career_os_sign_in(settings, pool, valkey, career_os, crypto, tokens),
        tokens=tokens,
        model_policy=ModelRoutePolicy(),
    )


def career_os_sign_in(
    settings: ApiSettings, pool: Any, valkey: Any, client: CareerOsClient | None,
    crypto: UserCrypto, tokens: TokenService | None,
) -> CareerOsSignIn | None:  # fmt: skip
    """Career-OS sign-in when the stage has it: switched on, with Career-OS's API and site
    set. Never beside an allow-list, which lists verified addresses and a Career-OS sign-in
    has none: the stage then keeps its other sign-ins and says why this one is off."""
    if not settings.career_os_sign_in:
        return None
    if client is None or tokens is None:
        raise RuntimeError("COPILOT_CAREER_OS_SIGN_IN needs COPILOT_CAREER_OS_URL")
    if settings.google_allowed_emails:
        log.warning("HubRuby sign-in is off: this stage has an allow-list of emails")
        return None
    return CareerOsSignIn(settings, pool, valkey, client, crypto, tokens)


def create_app(services: Services | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        owned = services is None
        app.state.services = services or await build_services(ApiSettings())
        from copilot_api.interactive import InteractiveRunner
        from copilot_api.xruby_preparation import Runner, validate_release

        runner = InteractiveRunner(app.state.services)
        prepare_runner = Runner(app.state.services)
        runner_task = None
        prepare_task = None
        screen_cleanup = None
        connection = None
        try:
            config = app.state.services.settings
            if owned and config.hubruby_billing_origin and config.xruby_billing_read_token:
                connection = asyncio.create_task(
                    report_connection(
                        config.hubruby_billing_origin,
                        config.xruby_billing_read_token.get_secret_value(),
                        "wallet",
                    )
                )
            if app.state.services.settings.livekit():
                screen_cleanup = asyncio.create_task(screen_returns.maintain(app.state.services))
            if app.state.services.settings.xruby_preparation_enabled:
                await validate_release(app.state.services)
                prepare_task = asyncio.create_task(prepare_runner.run())
            if app.state.services.settings.interactive_runner_enabled:
                runner_task = asyncio.create_task(runner.run())
            yield
        finally:
            if connection is not None:
                connection.cancel()
                await asyncio.gather(connection, return_exceptions=True)
            if screen_cleanup is not None:
                screen_cleanup.cancel()
                await asyncio.gather(screen_cleanup, return_exceptions=True)
            prepare_runner.stop.set()
            if prepare_task is not None:
                prepare_task.cancel()
                await asyncio.gather(prepare_task, return_exceptions=True)
            runner.stop.set()
            if runner_task is not None:
                await runner_task
            if app.state.services.email is not None:
                await app.state.services.email.drain()  # a code's mail on its way out
            if owned:
                await app.state.services.close_model_providers()
                if app.state.services.career_os is not None:
                    await app.state.services.career_os.aclose()
                await app.state.services.pool.close()
                await app.state.services.valkey.aclose()
                if app.state.services.private_delivery is not None:
                    await app.state.services.private_delivery.client.aclose()

    app = FastAPI(title="CoRuby API", version=__version__, lifespan=lifespan)
    app.add_middleware(VersionGuard)
    app.add_middleware(RequestLog)
    app.add_middleware(screen_returns.PrivateScreenResponses)

    @app.get("/healthz")
    async def healthz() -> dict[str, str]:  # pyright: ignore[reportUnusedFunction]
        return {"status": "ok", "service": SERVICE, "version": __version__}

    app.add_exception_handler(personal_ai_oauth.OAuthError, personal_ai_oauth.oauth_exception)
    app.include_router(downloads.router)
    app.include_router(personal_ai_oauth.router)
    app.include_router(xruby_oauth.router)
    app.include_router(xruby_browser.router)
    app.include_router(xruby_browser.mcp_router)
    app.include_router(xruby_reads.router)
    app.include_router(xruby_work_evidence.router)
    from copilot_api.routes import xruby_preparation

    app.include_router(xruby_preparation.router)
    app.include_router(personal_ai.mcp_router, prefix="/v1")
    app.include_router(admin_minutes.router, prefix="/v1")
    app.include_router(session_audit.router, prefix="/v1")
    app.include_router(admin_model_routes.router, prefix="/v1")
    app.include_router(admin_admission.router, prefix="/v1")
    app.include_router(session_feedback.router, prefix="/v1")

    # Open without a Career-OS link: sign-in, settings, profiles and the link itself.
    for module in (
        auth,
        email_auth,
        career_os_auth,
        me,
        overlay_notes,
        usage_history,
        wallet,
        profiles,
        career_os,
        calendar,
        calendar_appointments,
        calendar_materials,
        companion,
        client_capabilities,
        support,
        support_reports,
    ):
        app.include_router(module.router, prefix="/v1")
    # The work itself needs the link when the stage requires one (`require_link`).
    for module in (
        documents,
        applications,
        resumes,
        sessions,
        narration,
        seats,
        screen_returns,
        employers,
        ask,
        personal_ai,
        practice,
        sync,
    ):
        app.include_router(module.router, prefix="/v1", dependencies=[Depends(require_link)])
    app.include_router(work_connectors.router, prefix="/v1")
    app.include_router(project_chat_history.router, prefix="/v1")
    return app


app = create_app()


def run() -> None:
    load_dotenv()
    logs.configure("api")
    uvicorn.run(
        "copilot_api.main:app",
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "8080")),
        log_config=None,  # logs.configure owns the handlers
    )
