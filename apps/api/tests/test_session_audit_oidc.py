"""Synthetic Vercel signatures and the audit router's authorization boundary."""

import asyncio
import json
import time
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException, Response
from jwt.algorithms import RSAAlgorithm
from pydantic import SecretStr

from copilot_api import session_audit_oidc as oidc
from copilot_api.routes import session_audit


@pytest.fixture
def signing(monkeypatch):
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = {
        **json.loads(RSAAlgorithm.to_jwk(private.public_key())),
        "kid": "fixture-key",
        "use": "sig",
        "alg": "RS256",
    }
    fetch = AsyncMock(return_value={"keys": [public]})
    monkeypatch.setattr(oidc, "SIGNING_KEYS", oidc.AuditSigningKeys(fetch))
    now = int(time.time())

    def sign(claims=None, *, kid="fixture-key", key=private, headers=None):
        data = {**oidc.IDENTITY, "iat": now, "nbf": now, "exp": now + 600, **(claims or {})}
        return jwt.encode(
            {k: v for k, v in data.items() if v is not None},
            key,
            "RS256",
            headers={"kid": kid, **(headers or {})},
        )

    return sign, fetch


async def test_signed_identity_rejects_other_callers_and_expired_tokens(signing):
    sign, fetch = signing
    assert await oidc.is_admin_workload(sign())
    assert await oidc.is_admin_workload(sign({"nbf": None}))
    now = int(time.time())
    for claims in (
        {"iss": "https://oidc.vercel.com"},
        {"aud": "https://vercel.com/example"},
        {"aud": [oidc.AUDIENCE]},
        {"sub": oidc.SUBJECT.replace("production", "preview")},
        {"owner_id": "team_other"},
        {"project_id": "prj_other"},
        {"environment": "preview"},
        {"iat": now - 120, "nbf": now - 120, "exp": now - 60},
        {"iat": now + 600},
        {"nbf": now + 600},
        {"nbf": "invalid"},
        {"iat": None},
        {"exp": None},
    ):
        assert not await oidc.is_admin_workload(sign(claims))
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    assert not await oidc.is_admin_workload(sign(key=other))
    fetch.assert_awaited_once_with(oidc.JWKS_URL)


async def test_untrusted_headers_and_unknown_keys_have_bounded_cost(signing):
    sign, fetch = signing
    wrong_alg = jwt.encode(
        oidc.IDENTITY,
        "fixture-HMAC-secret-only-for-unit-tests",
        "HS256",
        headers={"kid": "fixture-key"},
    )
    for token in (
        wrong_alg,
        sign(headers={"jku": "https://invalid.example/keys"}),
        sign(kid="a" * 129),
        sign({"environment": "preview"}),
        "not.a.token",
    ):
        assert not await oidc.is_admin_workload(token)
    fetch.assert_not_awaited()
    tokens = [sign(kid=f"missing-{n}") for n in range(8)]
    assert not any(await asyncio.gather(*(oidc.is_admin_workload(t) for t in tokens)))
    assert await oidc.is_admin_workload(sign())
    fetch.assert_awaited_once_with(oidc.JWKS_URL)


async def test_issuer_outage_is_throttled_and_static_token_still_works(signing):
    sign, fetch = signing
    fetch.side_effect = TimeoutError
    svc = Mock()
    static = "fixture-dedicated-audit-token-valid-length"
    svc.settings.session_audit_token = SecretStr(static)
    svc.settings.session_audit_vercel_oidc_enabled = False
    bearer = "Bearer " + sign()
    with pytest.raises(HTTPException) as off:
        await session_audit.require_audit(svc, Response(), bearer)
    assert off.value.status_code == 401
    fetch.assert_not_awaited()
    svc.settings.session_audit_vercel_oidc_enabled = True
    for _ in range(2):
        with pytest.raises(HTTPException) as outage:
            await session_audit.require_audit(svc, Response(), bearer)
        assert outage.value.status_code == 503
    fetch.assert_awaited_once_with(oidc.JWKS_URL)
    await session_audit.require_audit(svc, Response(), "Bearer " + static)
    svc.settings.session_audit_token = None
    with pytest.raises(HTTPException) as disabled:
        await session_audit.require_audit(svc, Response(), bearer)
    assert disabled.value.status_code == 503


@pytest.mark.stack
async def test_workload_only_authorizes_the_audit_router(api, monkeypatch, signing):
    sign, _ = signing
    monkeypatch.setattr(api.svc.settings, "session_audit_token", SecretStr("x" * 40))
    monkeypatch.setattr(api.svc.settings, "session_audit_vercel_oidc_enabled", True)
    monkeypatch.setattr(api.svc.settings, "usage_admin_token", SecretStr("y" * 40))
    headers = {"Authorization": "Bearer " + sign()}
    listed = await api.client.get(
        "/v1/admin/session-audit", params={"accountId": str(uuid4())}, headers=headers
    )
    assert listed.status_code == 200
    assert listed.json() == {"sessions": [], "nextCursor": None}
    assert listed.headers["cache-control"] == "private, no-store"
    for path in ("/v1/admin/defaults/minutes", "/v1/usage/totals"):
        assert (await api.client.get(path, headers=headers)).status_code == 401
