"""Opt-in real nginx forwarding against a localhost-only fictional upstream.
Run COPILOT_PROXY_TEST=1 pytest tests/test_proxy_forwarding.py (local Docker required).
"""

import asyncio
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from uuid import uuid4

import httpx2
import pytest
import websockets
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import PlainTextResponse, StreamingResponse
from starlette.routing import Route
from uvicorn import Config, Server

from tests.test_gcp_cutover import stage_host_proxy_config

pytestmark = pytest.mark.skipif(
    os.environ.get("COPILOT_PROXY_TEST") != "1",
    reason="Explicit local Docker forwarding validation",
)
ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def docker(*args):
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=30, check=True)


async def wait_for_proxy(http, edge):
    deadline = time.monotonic() + 10
    while True:
        try:
            response = await http.get(f"http://127.0.0.1:{edge}/healthz")
            assert response.status_code == 200
            return
        except (httpx2.ConnectError, httpx2.RemoteProtocolError):
            if time.monotonic() >= deadline:
                raise
            await asyncio.sleep(0.1)


async def test_actual_nginx_companion_upgrade_and_rest_fallback(tmp_path):
    backend, edge = free_port(), free_port()
    config = (ROOT / "docker/proxy/nginx.conf").read_text(encoding="utf-8")
    config = config.replace("127.0.0.1:8081", f"host.docker.internal:{backend}").replace(
        "127.0.0.1:8080", f"host.docker.internal:{backend}"
    )
    path = tmp_path / "nginx.conf"
    path.write_text(config, encoding="utf-8")
    name = "companion-proxy-fixture-" + uuid4().hex[:12]
    process = await asyncio.create_subprocess_exec(
        *[
            sys.executable,
            str(ROOT / "apps/mobile/scripts/native_fixture.py"),
            "--port",
            str(backend),
        ],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    started = False
    try:
        async with httpx2.AsyncClient(timeout=5) as http:
            deadline = time.monotonic() + 10
            while True:
                try:
                    response = await http.get(f"http://127.0.0.1:{backend}/healthz")
                    assert response.json()["fixture"] is True
                    break
                except httpx2.ConnectError:
                    if time.monotonic() >= deadline:
                        raise
                    await asyncio.sleep(0.1)
            docker(
                "run",
                "--detach",
                "--rm",
                "--name",
                name,
                "--publish",
                f"127.0.0.1:{edge}:80",
                "--mount",
                f"type=bind,source={path.resolve().as_posix()},target=/etc/nginx/nginx.conf,readonly",
                "public.ecr.aws/nginx/nginx:1.29-alpine",
            )
            started = True
            headers = {
                "Authorization": "Bearer fictional-native-fixture-access",
                "x-copilot-profile": "11111111-1111-4111-8111-111111111111",
            }
            response = await http.post(
                f"http://127.0.0.1:{edge}/v1/companion/sessions/22222222-2222-4222-8222-222222222222/attach",
                headers=headers,
                json={"device_name": "Nginx fixture"},
            )
            assert response.status_code == 200, response.text
            async with websockets.connect(
                f"ws://127.0.0.1:{edge}/v1/companion", open_timeout=5
            ) as ws:
                await ws.send(
                    json.dumps(
                        {
                            "type": "companion.join",
                            "session_id": response.json()["session_id"],
                            "attachment_id": response.json()["attachment_id"],
                            "access_token": "fictional-native-fixture-access",
                        }
                    )
                )
                for kind in ("companion.ready", "companion.snapshot", "companion.host"):
                    message = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    assert message["type"] == kind
    finally:
        if started:
            docker("stop", name)
        process.terminate()
        await asyncio.wait_for(process.wait(), 10)


async def test_actual_nginx_forwarding_trusts_only_loopback(tmp_path):
    """A local TLS proxy preserves identity; direct callers cannot forge proxy metadata."""
    edge = free_port()
    config = (ROOT / "docker/proxy/nginx.conf").read_text(encoding="utf-8")
    config = config.replace("127.0.0.1:8081", "127.0.0.1:18080").replace(
        "127.0.0.1:8080", "127.0.0.1:18080"
    )
    # A fictional upstream echoes only the forwarded values that the real proxy sends.
    end = config.rfind("}")
    config = (
        config[:end]
        + """
    server {
        listen 127.0.0.1:18080;
        client_max_body_size 2m;
        location / {
            return 200 "$http_x_forwarded_for|$http_x_forwarded_proto|$http_host";
        }
    }
}"""
    )
    path = tmp_path / "nginx.conf"
    path.write_text(config, encoding="utf-8")
    name = "forwarding-proxy-fixture-" + uuid4().hex[:12]
    started = False
    try:
        docker(
            "run",
            "--detach",
            "--rm",
            "--name",
            name,
            "--publish",
            f"127.0.0.1:{edge}:80",
            "--mount",
            f"type=bind,source={path.resolve().as_posix()},target=/etc/nginx/nginx.conf,readonly",
            "mirror.gcr.io/library/nginx:1.29-alpine",
        )
        started = True
        async with httpx2.AsyncClient(timeout=5) as http:
            await wait_for_proxy(http, edge)
            for route in (
                "/v1/auth/config",
                "/v1/session",
                "/v1/seat",
                "/v1/companion",
                "/v1/personal-ai/mcp",
            ):
                response = await http.get(
                    f"http://127.0.0.1:{edge}{route}",
                    headers={
                        "Host": "coruby.xruby.tech",
                        "X-Forwarded-For": "198.51.100.20",
                        "X-Forwarded-Proto": "https",
                    },
                )
                assert response.status_code == 200
                peer, scheme, host = response.text.split("|")
                assert peer not in {"198.51.100.20", "127.0.0.1", "::1"}
                assert (scheme, host) == ("http", "coruby.xruby.tech")

                forwarded = docker(
                    "exec",
                    name,
                    "wget",
                    "-qO-",
                    "--header=Host: coruby.xruby.tech",
                    "--header=X-Forwarded-For: 198.51.100.20",
                    "--header=X-Forwarded-Proto: https",
                    f"http://127.0.0.1{route}",
                ).stdout
                assert forwarded == "198.51.100.20|https|coruby.xruby.tech"
            body = b"a" * (1024 * 1024 + 1)
            prefix = f"http://127.0.0.1:{edge}"
            accepted = await http.post(prefix + "/v1/personal-ai/mcp", content=body)
            assert accepted.status_code == 200
            company_document = f"{prefix}/v1/employers/{uuid4()}/documents/{uuid4()}"
            assert (await http.post(f"{company_document}/replace", content=body)).status_code == 200
            assert (await http.post(prefix + "/v1/other", content=body)).status_code == 413
    finally:
        if started:
            docker("stop", name)


@pytest.mark.parametrize("host_config", [False, True], ids=["packaged", "legacy-host"])
async def test_actual_nginx_connector_collection_and_streaming(tmp_path, host_config):
    backend, edge = free_port(), free_port()
    collection = "/v1/work-connectors"
    connector = collection + "/22222222-2222-4222-8222-222222222222"
    question = connector + "/questions/11111111-1111-4111-8111-111111111111"
    received = asyncio.Event()
    release = asyncio.Event()

    async def upstream(request: Request):
        if request.method == "POST":
            body = bytearray()
            async for chunk in request.stream():
                if chunk:
                    body.extend(chunk)
                    received.set()
            return PlainTextResponse(bytes(body), headers={"X-Request-Path": request.url.path})
        if request.url.path == question:

            async def stream():
                yield b"leased"
                await release.wait()
                yield b"done"

            return StreamingResponse(stream())
        return PlainTextResponse(request.url.path + "?" + request.url.query)

    api = Server(
        Config(
            Starlette(routes=[Route("/{path:path}", upstream, methods=["GET", "POST"])]),
            host="127.0.0.1",
            port=backend,
            log_level="error",
            lifespan="off",
        )
    )
    config = (ROOT / "docker/proxy/nginx.conf").read_text(encoding="utf-8")
    if sys.platform.startswith("linux"):
        network = ["--network", "host"]
        config = config.replace("listen 80 ", f"listen 127.0.0.1:{edge} ")
        host = "127.0.0.1"
    else:
        network = ["--publish", f"127.0.0.1:{edge}:80"]
        host = "host.docker.internal"
    config = config.replace("127.0.0.1:8080", f"{host}:{backend}")
    if host_config:
        # Install a legacy config with a host-only rule using the actual stage helper.
        config = config.replace("        include /etc/nginx/coruby-project-*.conf;", "")
        config = config.replace(
            "location / {", "location = /host-ready { return 204; }\n        location / {"
        )
        path = stage_host_proxy_config(tmp_path, config)
    else:
        path = tmp_path / "nginx.conf"
        path.write_text(config, encoding="utf-8")
    task = asyncio.create_task(api.serve())
    snippet = ROOT / "docker/proxy/coruby-project-delivery.conf"
    name = "connector-proxy-fixture-" + uuid4().hex[:12]
    started = False
    try:
        docker(
            "run",
            "--detach",
            "--rm",
            "--name",
            name,
            *network,
            "--mount",
            f"type=bind,source={path.resolve().as_posix()},target=/etc/nginx/nginx.conf,readonly",
            "--mount",
            f"type=bind,source={snippet.as_posix()},target=/etc/nginx/{snippet.name},readonly",
            "mirror.gcr.io/library/nginx:1.29-alpine",
        )
        started = True
        async with httpx2.AsyncClient(
            base_url=f"http://127.0.0.1:{edge}", timeout=5, follow_redirects=False
        ) as http:
            await wait_for_proxy(http, edge)
            if host_config:
                assert (await http.get("/host-ready")).status_code == 204
            listed = await http.get(collection, params={"include_acp": "true"})
            assert (listed.status_code, listed.text) == (200, collection + "?include_acp=true")
            enrolled = await http.post(collection, content=b"enroll")
            assert (enrolled.status_code, enrolled.text, enrolled.headers["X-Request-Path"]) == (
                200,
                "enroll",
                collection,
            )
            discussion = json.dumps({"meeting_context": "🟢" * 512_000}).encode()
            sent = await http.post(connector + "/questions", content=discussion)
            assert sent.status_code == 200
            assert sent.content == discussion
            assert (await http.post(collection, content=discussion)).status_code == 413
            received.clear()

            async def upload():
                yield b"part one"
                await asyncio.wait_for(received.wait(), 4)
                yield b" and two"

            reported = await http.post(question + "/progress", content=upload())
            assert reported.status_code == 200
            assert reported.text == "part one and two"
            assert reported.headers["X-Request-Path"] == question + "/progress"
            async with http.stream("GET", question) as watching:
                assert watching.status_code == 200
                chunks = watching.aiter_bytes()
                assert await asyncio.wait_for(anext(chunks), 4) == b"leased"
                release.set()
                assert b"".join([part async for part in chunks]) == b"done"
    finally:
        release.set()
        api.should_exit = True
        if started:
            docker("stop", name)
        await asyncio.wait_for(task, 10)
