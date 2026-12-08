"""Worker entry point: the SQS consumer (copilot_worker.runtime) and ``GET /healthz``.

The worker has no public HTTP API, so the health check is a minimal stdlib server rather than
FastAPI. SIGTERM stops receiving and drains running jobs (see runtime.Consumer).
"""

import asyncio
import contextlib
import json
import os
import signal

from copilot_core import __version__, logs, operations
from copilot_core.dotenv import load_dotenv
from copilot_worker import (
    documents,
    hubruby_bootstrap,
    hubruby_registry,
    knowledge,
    packs,
    project_evidence,
    sessionlog,
    system,
    workplace,
)
from copilot_worker.config import WorkerSettings
from copilot_worker.context import build_ctx, close_ctx
from copilot_worker.runtime import Consumer, JobRuns, SqsQueue

SERVICE = "worker"
# Importing them registers their handlers.
HANDLER_MODULES = (documents, knowledge, packs, project_evidence, sessionlog, system, workplace)


def health_body() -> bytes:
    return json.dumps({"status": "ok", "service": SERVICE, "version": __version__}).encode()


async def handle_http(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        request_line = await reader.readline()
        while (await reader.readline()) not in (b"\r\n", b"\n", b""):
            pass  # skip headers
        parts = request_line.decode("latin-1").split()
        if len(parts) >= 2 and parts[0] == "GET" and parts[1] == "/healthz":
            status, body = "200 OK", health_body()
        else:
            status, body = "404 Not Found", b'{"status":"not_found"}'
        writer.write(
            f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
            + body
        )
        await writer.drain()
    finally:
        writer.close()
        with contextlib.suppress(ConnectionError):
            await writer.wait_closed()


async def serve(host: str, port: int, stop: asyncio.Event) -> None:
    server = await asyncio.start_server(handle_http, host, port)
    async with server:
        print(f"{SERVICE}: health check on http://{host}:{port}/healthz", flush=True)
        await stop.wait()


async def main() -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        # add_signal_handler is not available on Windows; Ctrl+C still raises there.
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop.set)
    settings = WorkerSettings()
    ctx = await build_ctx(settings)
    consumer = Consumer(
        queue=SqsQueue(
            settings.sqs_queue_url, settings.aws_region, endpoint_url=settings.sqs_endpoint or None
        ),
        runs=JobRuns(ctx.pool),
        ctx=ctx,
        job_context=ctx.for_job,
        concurrency=settings.concurrency,
        receive_wait_s=settings.receive_wait_s,
        heartbeat_s=settings.heartbeat_s,
        lease_s=settings.operation_lease_s,
        persistence_concurrency=settings.persistence_concurrency,
        shutdown_grace_s=settings.shutdown_grace_s,
    )
    host, port = os.environ.get("HOST", "127.0.0.1"), int(os.environ.get("PORT", "8082"))
    health = asyncio.create_task(serve(host, port, stop))
    dispatch = asyncio.create_task(
        operations.OutboxDispatcher(
            ctx.system_pool,
            ctx.transport,
            batch_size=settings.outbox_batch_size,
            recovery_s=settings.outbox_recovery_s,
            publish_concurrency=settings.outbox_publish_concurrency,
        ).run(stop, settings.outbox_interval_s)
    )
    registry = None
    paired = hubruby_bootstrap.is_production_pair(settings) and (
        not settings.hubruby_registry_url
        or settings.hubruby_registry_url.rstrip("/") == hubruby_bootstrap.HUB
    )
    if not settings.hubruby_registry_paused and (paired or settings.hubruby_registry_token):
        registry = asyncio.create_task(
            hubruby_registry.run(
                settings.system_database_url,
                hubruby_registry.endpoint(
                    hubruby_bootstrap.HUB if paired else settings.hubruby_registry_url
                ),
                settings.hubruby_registry_token.get_secret_value()
                if settings.hubruby_registry_token
                else None,
                workload=paired,
                confirm_empty=settings.hubruby_confirm_empty,
            )
        )
    try:
        await consumer.run(stop)
    finally:
        stop.set()
        if registry is not None:
            registry.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await registry
        await health
        await dispatch
        await close_ctx(ctx)


def run() -> None:
    load_dotenv()
    logs.configure("worker")
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(main())
