"""Browser consent presentation and content negotiation, using synthetic requests."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx2
import pytest
from fastapi import FastAPI

from copilot_api.deps import services
from copilot_api.routes import personal_ai_oauth, xruby_browser, xruby_oauth

ORIGIN = "https://coruby.test"
HUB = "https://hubruby.test"
CLIENT = "Research & Notes"
REDIRECT = HUB + "/complete"


@pytest.fixture
async def browser_client():
    app = FastAPI()
    app.add_exception_handler(personal_ai_oauth.OAuthError, personal_ai_oauth.oauth_exception)
    for module in (personal_ai_oauth, xruby_oauth, xruby_browser):
        app.include_router(module.router)
    settings = SimpleNamespace(
        env="test",
        career_os_site_url=HUB,
        personal_ai_oauth_issuer=ORIGIN,
        xruby_oauth_issuer=ORIGIN,
        personal_ai_oauth_clients={CLIENT: [REDIRECT]},
        xruby_oauth_clients={CLIENT: [REDIRECT]},
    )
    valkey = AsyncMock()
    valkey.incr.return_value = 1
    svc = SimpleNamespace(settings=settings, valkey=valkey, email=object())
    app.dependency_overrides[services] = lambda: svc
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url=ORIGIN
    ) as client:
        yield client


@pytest.mark.parametrize(
    ("path", "resource", "scope", "permission"),
    [
        (
            personal_ai_oauth.PREFIX,
            "/v1/personal-ai/mcp",
            "context:read",
            "Read your preparation requests",
        ),
        (xruby_oauth.PREFIX, "/v1/xruby", "xruby:work:read", "Read saved work records"),
    ],
)
async def test_permission_screen_shows_requested_access_before_code(
    browser_client, path, resource, scope, permission
):
    response = await browser_client.get(
        path + "/authorize",
        params={
            "client_id": CLIENT,
            "redirect_uri": REDIRECT,
            "response_type": "code",
            "scope": scope,
            "resource": ORIGIN + resource,
            "code_challenge": "A" * 43,
            "code_challenge_method": "S256",
        },
    )
    assert response.status_code == 200
    assert permission in response.text
    assert "Research &amp; Notes" in response.text
    assert '<form id="code-form" hidden>' in response.text
    assert response.headers["Cache-Control"] == "no-store"
    assert "form-action 'none'" in response.headers["Content-Security-Policy"]
    assert "nonce-" in response.headers["Content-Security-Policy"]


@pytest.mark.parametrize("path", [personal_ai_oauth.PREFIX, xruby_oauth.PREFIX])
async def test_invalid_connection_link_negotiates_browser_error(browser_client, path):
    browser = await browser_client.get(path + "/authorize", headers={"Accept": "text/html"})
    assert browser.status_code == 400
    assert "Connection link unavailable" in browser.text
    assert "script-src" not in browser.headers["Content-Security-Policy"]
    machine = await browser_client.get(path + "/authorize", headers={"Accept": "application/json"})
    assert machine.status_code == 400
    assert machine.json() == {"error": "invalid_client"}


@pytest.mark.parametrize("route", ["callback", "review"])
async def test_interrupted_work_evidence_link_offers_hubruby_return(browser_client, route):
    response = await browser_client.get(xruby_browser.PREFIX + "/" + route)
    assert response.status_code == (400 if route == "callback" else 422)
    assert "CoRuby connection interrupted" in response.text
    assert f'href="{HUB}/experiences"' in response.text
    assert response.headers["Referrer-Policy"] == "no-referrer"
