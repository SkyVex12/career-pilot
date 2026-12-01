"""A HubRuby staff permission pays for exactly one reviewed minute operation."""

import hashlib
import json

import httpx2
import pytest
from pydantic import SecretStr

from copilot_api.testing import Api
from copilot_core.careeros import CareerOsClient

pytestmark = pytest.mark.stack


async def test_hub_minutes_bind_request_and_enforce_expected_value(
    api: Api,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target, user_headers = api.user("Minute fixture")
    assert (await api.client.get("/v1/me", headers=user_headers)).status_code == 200
    api_path = f"/v1/admin/accounts/{target}/minutes"
    default_path = "/v1/admin/defaults/minutes"
    body = {"assigned_minutes": 40, "expected_assigned_minutes": 0}
    ticket = "a" * 43
    headers = {"X-HubRuby-Minute-Ticket": ticket}
    permissions: set[str] = set()

    def grant(method: str, path: str, values: dict[str, int] | None = None) -> None:
        serialized = (
            json.dumps(values, sort_keys=True, separators=(",", ":")) if values is not None else ""
        )
        permissions.add(hashlib.sha256(f"{method}\n{path}\n{serialized}".encode()).hexdigest())

    def verify(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v1/internal/coruby/minute-ticket"
        assert request.headers["Authorization"] == "Bearer " + ticket
        fingerprint = str(json.loads(request.content)["requestHash"])
        if fingerprint not in permissions:
            return httpx2.Response(401)
        permissions.remove(fingerprint)
        return httpx2.Response(204)

    monkeypatch.setattr(
        api.svc.settings, "usage_admin_token", SecretStr("independent-local-control")
    )
    monkeypatch.setattr(api.svc.settings, "require_career_os", True)
    monkeypatch.setattr(api.svc.settings, "career_os_sign_in", True)
    monkeypatch.setattr(
        api.svc,
        "career_os",
        CareerOsClient("https://hub.test", transport=httpx2.MockTransport(verify)),
    )
    grant("PUT", api_path, body)
    assert (await api.client.put(default_path, json=body, headers=headers)).status_code == 401
    assert (
        await api.client.put(api_path, json={**body, "assigned_minutes": 90}, headers=headers)
    ).status_code == 401
    confirmed = await api.client.put(api_path, headers=headers, json=body)
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["assigned_minutes"] == 40
    assert (await api.client.put(api_path, headers=headers, json=body)).status_code == 401
    grant("PUT", api_path, body)
    assert (await api.client.put(api_path, headers=headers, json=body)).status_code == 409
    grant("GET", api_path)
    assert (await api.client.get(api_path, headers=headers)).json()["assigned_minutes"] == 40
    grant("PUT", default_path, body)
    assert (await api.client.put(default_path, headers=headers, json=body)).status_code == 200
    grant("PUT", default_path, body)
    assert (await api.client.put(default_path, headers=headers, json=body)).status_code == 409
