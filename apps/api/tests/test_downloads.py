"""Public Mac installer redirects and storage failure handling."""

from functools import partial
from unittest.mock import Mock

import httpx2
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from copilot_api.config import ApiSettings
from copilot_api.deps import Services
from copilot_api.main import create_app

ORIGIN = "https://downloads.example/desktop"
DMG = "/desktop/Copilot-universal.dmg"
PREVIEW = "/desktop/previews/Copilot-universal.dmg"


@pytest.mark.parametrize("method", ["GET", "HEAD"])
@pytest.mark.parametrize(
    ("replies", "status", "requested", "channel"),
    [
        ([200], 307, [DMG], "release"),
        ([404, 200], 307, [DMG, PREVIEW], "preview"),
        ([404, 404], 404, [DMG, PREVIEW], None),
        ([302], 503, [DMG], None),
        ([403], 503, [DMG], None),
        ([503], 503, [DMG], None),
        ([404, 503], 503, [DMG, PREVIEW], None),
        ([None], 503, [DMG], None),
    ],
)
def test_mac_download(monkeypatch, method, replies, status, requested, channel):
    seen = []

    def upstream(request):
        assert request.method == "HEAD"
        assert request.url.host == "downloads.example"
        assert "authorization" not in request.headers
        seen.append(request.url.path)
        reply = replies[len(seen) - 1]
        if reply is None:
            raise httpx2.ConnectTimeout("storage unavailable", request=request)
        headers = {"Location": "https://untrusted.example/other.dmg"} if reply == 302 else {}
        return httpx2.Response(reply, headers=headers)

    monkeypatch.setattr(
        httpx2, "AsyncClient", partial(httpx2.AsyncClient, transport=httpx2.MockTransport(upstream))
    )
    app = create_app()
    app.state.services = Mock(
        spec=Services, settings=ApiSettings(desktop_releases_url=ORIGIN + "/")
    )
    client = TestClient(app, follow_redirects=False)
    response = client.request(
        method,
        "/download/mac",
        params={"url": "https://untrusted.example/override.dmg"},
        headers={"X-Client-Version": "0.0.0"},
    )
    assert response.status_code == status
    assert seen == requested
    if method == "HEAD":
        assert not response.content
    if channel:
        assert response.headers["location"] == "https://downloads.example" + requested[-1]
        assert response.headers["x-coruby-download-channel"] == channel
    else:
        assert "location" not in response.headers
        assert response.headers["cache-control"] == "no-store"
        if status == 503:
            assert response.headers["retry-after"] == "60"


@pytest.mark.parametrize(
    "url",
    [
        "http://downloads.example",
        "https://user:password@downloads.example",
        "https://downloads.example/desktop?token=test",
        "https://downloads.example/desktop#fragment",
    ],
)
def test_release_base_contains_only_public_https_location(url):
    with pytest.raises(ValidationError):
        ApiSettings(desktop_releases_url=url)
