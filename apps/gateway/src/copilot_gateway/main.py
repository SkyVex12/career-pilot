"""Gateway: live WebSocket sessions (see ARCHITECTURE.md, "Gateway internals")."""

import asyncio
import logging
import os
import sys
from collections.abc import AsyncGenerator, Sequence
from contextlib import asynccontextmanager, suppress

import asyncpg
import uvicorn
from fastapi import FastAPI, WebSocket

from copilot_core import __version__, embed, logs
from copilot_core.db import create_pool
from copilot_core.dotenv import load_dotenv
from copilot_core.embed import Embedder
from copilot_core.identities import Identities
from copilot_core.jobs import SqsJobQueue
from copilot_core.llm import ModelRouter
from copilot_core.model_routes import ModelRoutePolicy
from copilot_core.pricing import missing_prices
from copilot_core.providers import make_providers
from copilot_core.ruby_billing import report_connection
from copilot_gateway.auth import make_verifier
from copilot_gateway.companionrelay import CompanionRelay
from copilot_gateway.config import Settings
from copilot_gateway.router import build_router
from copilot_gateway.ruby_usage import Billing
from copilot_gateway.seatrelay import SeatRelay
from copilot_gateway.session import Services, SessionManager
from copilot_gateway.store import GatewayStore, make_blocking_client, make_client
from copilot_gateway.stt import STTFactory
from copilot_gateway.stt.deepgram import DeepgramSTT

SERVICE = "gateway"

log = logging.getLogger(__name__)


def stt_providers(settings: Settings) -> list[tuple[str, STTFactory]]:
    providers: list[tuple[str, STTFactory]] = []
    for name in settings.stt_providers:
        if name == "deepgram":
            if settings.deepgram_api_key is None:
                log.warning("DEEPGRAM_API_KEY is not set; Deepgram STT is off")
                continue
            key = settings.deepgram_api_key.get_secret_value()

            def deepgram(keyterms: Sequence[str], key: str = key) -> DeepgramSTT:
                return DeepgramSTT(
                    key,
                    url=settings.deepgram_url,
                    model=settings.deepgram_model,
                    keyterms=list(keyterms),
                )

            providers.append(("deepgram", deepgram))
        else:
            log.warning("STT provider %s is not implemented yet; skipping it", name)
    return providers


def make_embedder(settings: Settings) -> Embedder | None:
    embedder = embed.make_embedder(settings)
    if embedder is not None:
        log.info("prepared-answer matching on: %s embeddings", embedder.model_id)
        return embedder
    log.warning(
        "prepared-answer matching is off: no embeddings provider (COPILOT_EMBEDDER=%s, "
        "model providers %s); every question goes to the fast pass",
        settings.embedder,
        ",".join(settings.llm_providers),
    )
    return None


def warn_missing_prices(router: ModelRouter, settings: Settings) -> None:
    models = [r.model for routes in router.routes.values() for r in routes]
    if missing := missing_prices(models, settings.model_prices):
        log.warning("no price for %s; answers.cost_usd stays empty (COPILOT_MODEL_PRICES)", missing)


async def open_pool(settings: Settings) -> asyncpg.Pool | None:
    """Open Postgres for admission, minute reservations and company memory."""
    assert settings.database_url
    try:
        pool = await asyncio.wait_for(
            create_pool(settings.database_url, 1, settings.db_pool_max), timeout=10
        )
    except (OSError, TimeoutError, asyncpg.PostgresError) as e:
        log.warning(
            "gateway database unavailable (%s); interview admission and memory search are off", e
        )
        return None
    log.info("gateway database ready (pool of %d)", settings.db_pool_max)
    return pool


def build_services(settings: Settings) -> Services:
    embedder = make_embedder(settings)
    providers = make_providers(settings)
    router = build_router(settings, providers)
    warn_missing_prices(router, settings)
    # Its pool is set once the database is open (create_app).
    identities = Identities()
    return Services(
        identities=identities,
        settings=settings,
        store=GatewayStore(make_client(settings), settings, make_blocking_client(settings)),
        jobs=SqsJobQueue(
            settings.sqs_queue_url, settings.aws_region, endpoint_url=settings.sqs_endpoint or None
        ),
        router=router,
        model_policy=ModelRoutePolicy(),
        model_providers=providers,
        verifier=make_verifier(settings, identities),
        stt_providers=stt_providers(settings),
        embedder=embedder,
    )


def create_app(services: Services | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        svc = services or build_services(Settings())
        owned_pool = svc.pool is None and bool(svc.settings.database_url)
        if owned_pool:
            svc.pool = await open_pool(svc.settings)
        if svc.identities is not None:
            svc.identities.pool = svc.pool
        billing_task = None
        connection = None
        token = svc.settings.coruby_usage_token
        if svc.pool is None and (svc.settings.hubruby_billing_origin or token):
            raise RuntimeError("Interview billing requires the gateway database.")
        if svc.ruby_billing is None and svc.pool is not None:
            svc.ruby_billing = Billing(
                svc.pool,
                svc.settings.hubruby_billing_origin,
                token.get_secret_value() if token is not None else "",
            )
            billing_task = asyncio.create_task(svc.ruby_billing.worker())
            if services is None and token and svc.ruby_billing.http is not None:
                connection = asyncio.create_task(
                    report_connection(
                        svc.settings.hubruby_billing_origin, token.get_secret_value(), "usage"
                    )
                )
        app.state.manager = SessionManager(svc)
        # Guests' connections (/v1/seat): apart from the hosts' sessions, sharing only the
        # auth checks (seatrelay.py).
        app.state.seats = SeatRelay(svc, app.state.manager)
        app.state.companions = CompanionRelay(svc, app.state.manager)
        warm = asyncio.create_task(svc.router.warm())
        try:
            yield
        finally:
            warm.cancel()
            if connection is not None:
                connection.cancel()
                await asyncio.gather(connection, return_exceptions=True)
            await app.state.companions.shutdown()
            await app.state.seats.shutdown()
            await app.state.manager.shutdown()
            if billing_task is not None and svc.ruby_billing is not None:
                billing_task.cancel()
                with suppress(asyncio.CancelledError):
                    await billing_task
                if svc.ruby_billing.http is not None:
                    await svc.ruby_billing.http.aclose()
                svc.ruby_billing = None
            if owned_pool and svc.pool is not None:
                await svc.pool.close()

    app = FastAPI(title="CoRuby gateway", version=__version__, lifespan=lifespan)

    @app.get("/healthz")
    async def healthz() -> dict[str, str]:  # pyright: ignore[reportUnusedFunction]
        return {"status": "ok", "service": SERVICE, "version": __version__}

    @app.websocket("/v1/session")
    async def session(ws: WebSocket) -> None:  # pyright: ignore[reportUnusedFunction]
        manager: SessionManager = ws.app.state.manager
        await manager.handle(ws)

    @app.websocket("/v1/seat")
    async def seat(ws: WebSocket) -> None:  # pyright: ignore[reportUnusedFunction]
        relay: SeatRelay = ws.app.state.seats
        await relay.handle(ws)

    @app.websocket("/v1/companion")
    async def companion(ws: WebSocket) -> None:  # pyright: ignore[reportUnusedFunction]
        relay: CompanionRelay = ws.app.state.companions
        await relay.handle(ws)

    return app


app = create_app()


def uvicorn_options(settings: Settings) -> dict[str, object]:
    return {
        # Screenshots are the largest message (2 MB); the session enforces the per-type limits.
        "ws_max_size": settings.max_screenshot_bytes + 4096,
        # Server pings every 30 s; a peer silent for another 60 s is closed (90 s in all).
        "ws_ping_interval": settings.ws_ping_interval_s,
        "ws_ping_timeout": settings.ws_ping_timeout_s,
        "loop": "uvloop" if sys.platform != "win32" else "asyncio",
    }


def run() -> None:
    load_dotenv()
    logs.configure("gateway")
    uvicorn.run(
        "copilot_gateway.main:app",
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "8081")),
        log_config=None,  # logs.configure owns the handlers
        **uvicorn_options(Settings()),  # pyright: ignore[reportArgumentType]
    )
