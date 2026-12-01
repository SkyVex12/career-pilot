"""A short-lived browser sign-in used only by one pending XRuby consent request."""

import base64
import hashlib
import html
import json
import secrets
from typing import Annotated, Any
from urllib.parse import urlencode
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.careeros_signin import CareerOsSignIn, SignInError
from copilot_api.deps import Services, SvcDep
from copilot_api.routes import personal_ai_oauth as oauth
from copilot_api.routes import xruby_oauth as xruby
from copilot_core.auth import Principal

PREFIX = xruby.PREFIX + "/hubruby"
router = APIRouter(prefix=PREFIX, tags=["xruby-delegation"])
PAGE_HEADERS = {**xruby.HEADERS, "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"}
Handle = Annotated[str, Query(pattern=r"^[A-Za-z0-9_-]{43}$")]


class Start(BaseModel):
    model_config = ConfigDict(extra="forbid")
    handle: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


def provider(svc: Services) -> CareerOsSignIn:
    if svc.cos_sign_in is None:
        raise HTTPException(503, "HubRuby sign-in is unavailable on this CoRuby server.")
    return svc.cos_sign_in


def browser_key(request: Request) -> str:
    browser = request.cookies.get(xruby.BROWSER_COOKIE, "")
    if not xruby.HANDLE.fullmatch(browser):
        raise HTTPException(403, "Continue in the browser where you started this connection.")
    return xruby.key("browser", browser)


async def pending(svc: Services, request: Request, handle: str) -> dict[str, Any]:
    browser = browser_key(request)
    raw = await svc.valkey.get(xruby.key("pending", handle))
    if not raw:
        raise HTTPException(400, "This connection request has expired or was already completed.")
    grant: dict[str, Any] = json.loads(raw)
    if not secrets.compare_digest(grant.get("browser", ""), browser):
        raise HTTPException(403, "Continue in the browser where you started this connection.")
    if grant["issuer"] != xruby.issuer(svc) or not xruby.allowed(
        svc, grant["client_id"], grant["redirect_uri"]
    ):
        raise HTTPException(403, "This connection request is no longer available.")
    return grant


@router.post("/start")
async def start(body: Start, request: Request, svc: SvcDep) -> JSONResponse:
    if request.headers.get("origin") != xruby.origin(svc):
        raise HTTPException(403, "Start sign-in on the CoRuby consent page.")
    await oauth.bounded(svc, request, "xruby-hubruby-start", 20)
    grant = await pending(svc, request, body.handle)
    option = provider(svc).option()
    state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    callback_uri = xruby.origin(svc) + PREFIX + "/callback"
    # Keep the verifier on the back channel and the outer state on CoRuby.
    await svc.valkey.set(
        xruby.key("signin", state),
        json.dumps(
            {
                "handle": body.handle,
                "browser": grant["browser"],
                "verifier": verifier,
            }
        ),
        ex=300,
    )
    query = urlencode(
        {
            "client_id": option["client_id"],
            "response_type": "code",
            "redirect_uri": callback_uri,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    return JSONResponse(
        {"authorize_url": option["authorize_url"] + "?" + query}, headers=PAGE_HEADERS
    )


def failure(status: int, message: str) -> HTMLResponse:
    return HTMLResponse(
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect CoRuby</title>'
        "<main><h1>CoRuby connection</h1><p>" + html.escape(message) + "</p>"
        "<p>Return to Work Evidence in HubRuby to start the connection again.</p></main></html>",
        status_code=status,
        headers={
            **PAGE_HEADERS,
            "Content-Security-Policy": (
                "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
            ),
        },
    )


@router.get("/callback", response_model=None)
async def callback(request: Request, svc: SvcDep) -> HTMLResponse | RedirectResponse:
    try:
        await oauth.bounded(svc, request, "xruby-hubruby-return", 30)
        params = request.query_params
        state = params.get("state", "")
        if (
            not xruby.HANDLE.fullmatch(state)
            or set(params) not in ({"state", "code"}, {"state", "error"})
            or any(len(params.getlist(k)) != 1 for k in params)
        ):
            raise HTTPException(400, "This sign-in response is invalid.")
        ref = xruby.key("signin", state)
        raw = await svc.valkey.get(ref)
        if not raw:
            raise HTTPException(400, "This sign-in has expired or was already used.")
        tx = json.loads(raw)
        if not secrets.compare_digest(tx["browser"], browser_key(request)):
            raise HTTPException(403, "Continue in the browser where you started this connection.")
        handle = tx["handle"]
        grant = await pending(svc, request, handle)
        if not await svc.valkey.eval(oauth.CONSUME, 1, ref, raw):
            raise HTTPException(400, "This sign-in has already been used.")
        if "error" in params:
            raise HTTPException(403, "You canceled HubRuby sign-in.")
        code = params.get("code", "")
        if not 1 <= len(code) <= 200:
            raise HTTPException(400, "This sign-in code is invalid.")
        cos = provider(svc)
        identity = await cos.exchange_consent_identity(
            code, tx["verifier"], xruby.origin(svc) + PREFIX + "/callback"
        )
        account = await cos.consent_account(identity.subject)
        await pending(svc, request, handle)
        # Only one authenticated identity may finish a pending consent, even after multiple starts.
        saved = await svc.valkey.set(
            xruby.key("proof", handle),
            json.dumps(
                {
                    "account": str(account.user_id),
                    "subject": identity.subject,
                    "browser": grant["browser"],
                }
            ),
            nx=True,
            ex=600,
        )
        if not saved:
            raise HTTPException(409, "This connection request already has a signed-in account.")
        return RedirectResponse(
            xruby.origin(svc) + PREFIX + "/review?" + urlencode({"handle": handle}),
            status_code=303,
            headers=PAGE_HEADERS,
        )
    except SignInError as exc:
        return failure(exc.status, exc.message)
    except HTTPException as exc:
        return failure(exc.status_code, str(exc.detail))


async def reviewed(
    svc: Services, request: Request, handle: str
) -> tuple[dict[str, Any], Principal, str]:
    grant = await pending(svc, request, handle)
    raw = await svc.valkey.get(xruby.key("proof", handle))
    if not raw:
        raise HTTPException(401, "Sign in with HubRuby to review this request.")
    proof = json.loads(raw)
    if not secrets.compare_digest(proof["browser"], grant["browser"]):
        raise HTTPException(403, "This sign-in belongs to another browser.")
    try:
        current = await provider(svc).consent_account(proof["subject"])
    except SignInError as exc:
        raise HTTPException(exc.status, exc.message) from exc
    if str(current.user_id) != proof["account"]:
        raise HTTPException(403, "Your HubRuby connection changed. Start the connection again.")
    return grant, current, proof["subject"]


@router.get("/review")
async def review(handle: Handle, request: Request, svc: SvcDep) -> HTMLResponse:
    try:
        grant, account, _ = await reviewed(svc, request, handle)
    except HTTPException as exc:
        return failure(exc.status_code, str(exc.detail))
    return xruby.consent_page(grant, handle, account_name="Signed in as " + account.display_name)


@router.get("/choices")
async def choices(
    handle: Handle,
    request: Request,
    svc: SvcDep,
    profile_id: UUID | None = None,
    after: UUID | None = None,
) -> JSONResponse:
    _, account, _ = await reviewed(svc, request, handle)
    return JSONResponse(await xruby.choices(svc, account, profile_id, after), headers=PAGE_HEADERS)


@router.post("/consent")
async def consent(body: xruby.Consent, request: Request, svc: SvcDep) -> JSONResponse:
    if request.headers.get("origin") != xruby.origin(svc):
        raise HTTPException(403, "Consent requires the same-origin page.")
    _, account, subject = await reviewed(svc, request, body.handle)
    result = await xruby.decide(body, request, svc, account, hubruby_subject=subject)
    await svc.valkey.delete(xruby.key("proof", body.handle))
    return result
