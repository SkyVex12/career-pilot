"""The production XRuby Admin workload identity, scoped to retained session review."""

import asyncio
import re
from collections.abc import Mapping
from typing import Any, cast

import httpx2
import jwt

from copilot_core.auth import AuthError, JwksCache, JwksFetcher, fetch_json

ISSUER = "https://oidc.vercel.com/lead-stars-projects-515ac61f"
JWKS_URL = ISSUER + "/.well-known/jwks"
AUDIENCE = "https://coruby.xruby.tech/v1/admin/session-audit"
SUBJECT = "owner:lead-stars-projects-515ac61f:project:xruby-admin:environment:production"
IDENTITY = {
    "iss": ISSUER,
    "aud": AUDIENCE,
    "sub": SUBJECT,
    "owner_id": "team_eahWEcXM1HcAmnJwSp8Fq1GR",
    "project_id": "prj_q2AVq1hzN6SLRkyQRnhw58f73r5x",
    "environment": "production",
}


class SigningKeysUnavailable(Exception):
    pass


class AuditSigningKeys(JwksCache):
    def __init__(self, fetch: JwksFetcher = fetch_json) -> None:
        async def signing_keys(url: str) -> Mapping[str, Any]:
            document = await fetch(url)
            raw = document.get("keys")
            if not isinstance(raw, list):
                raise ValueError("invalid JWKS")
            entries = cast(list[object], raw)
            if len(entries) > 16:
                raise ValueError("invalid JWKS")
            keys: list[dict[str, object]] = []
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                item = cast(dict[str, object], entry)
                if (
                    item.get("use") == "sig"
                    and item.get("alg") == "RS256"
                    and item.get("kty") == "RSA"
                    and isinstance(item.get("kid"), str)
                ):
                    keys.append(item)
            if not keys:
                raise ValueError("missing signing keys")
            return {"keys": keys}

        super().__init__(JWKS_URL, ttl_s=3600, min_refresh_s=60, fetch=signing_keys)
        self._retry_after = 0.0

    async def _refresh(self) -> None:
        # The parent's lock and rotation window also cover unknown key IDs. Negative-cache
        # failed refreshes so an issuer outage cannot turn each request into an outbound call.
        now = self.clock()
        if now < self._retry_after:
            raise SigningKeysUnavailable
        self._retry_after = now + self.min_refresh_s
        try:
            async with asyncio.timeout(2.0):
                await super()._refresh()
        except (
            httpx2.HTTPError,
            TimeoutError,
            jwt.PyJWTError,
            ValueError,
            TypeError,
            KeyError,
            AttributeError,
        ) as exc:
            raise SigningKeysUnavailable from exc


SIGNING_KEYS = AuditSigningKeys()


async def is_admin_workload(token: str) -> bool:
    if len(token) > 8192 or token.count(".") != 2:
        return False
    try:
        header = jwt.get_unverified_header(token)
        kid = header.get("kid")
        if (
            header.get("alg") != "RS256"
            or not isinstance(kid, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", kid)
            or any(name in header for name in ("jku", "jwk", "x5u", "crit"))
        ):
            return False
        # Reject unrelated credentials before looking up a key. Authorization below repeats
        # the identity check on the fully verified claims.
        unverified = jwt.decode(token, options={"verify_signature": False})
        if any(unverified.get(k) != v for k, v in IDENTITY.items()):
            return False
        if not all(type(unverified.get(k)) is int for k in ("iat", "exp")):
            return False
        if "nbf" in unverified and type(unverified["nbf"]) is not int:
            return False
        key = await SIGNING_KEYS.key(kid)
        claims = jwt.decode(
            token,
            key,
            algorithms=["RS256"],
            issuer=ISSUER,
            subject=SUBJECT,
            audience=AUDIENCE,
            options={"require": [*IDENTITY, "iat", "exp"], "strict_aud": True},
        )
        return all(claims.get(k) == v for k, v in IDENTITY.items())
    except (jwt.PyJWTError, AuthError, ValueError, TypeError, OverflowError, RecursionError):
        return False
