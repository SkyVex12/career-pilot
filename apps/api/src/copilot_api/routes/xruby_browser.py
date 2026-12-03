"""Browser-bound HubRuby sign-in for pending XRuby and MCP consent requests."""

import base64
import hashlib
import json
import secrets
from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated, Any
from urllib.parse import urlencode
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.careeros_signin import CareerOsSignIn, SignInError
from copilot_api.deps import Services, SvcDep
from copilot_api.routes import consent_view
from copilot_api.routes import personal_ai_oauth as oauth
from copilot_api.routes import xruby_oauth as xruby
from copilot_core.auth import Principal

PREFIX = xruby.PREFIX + "/hubruby"
router = APIRouter(prefix=PREFIX, tags=["xruby-delegation"])
mcp_router = APIRouter(prefix=oauth.PREFIX + "/hubruby", tags=["personal-ai-oauth"])
PAGE_HEADERS = {**xruby.HEADERS, "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"}
Handle = Annotated[str, Query(pattern=r"^[A-Za-z0-9_-]{43}$")]


@dataclass(frozen=True)
class BrowserFlow:
    prefix: str
    cookie: str
    key: Callable[[str, str], str]
    origin: Callable[[Services], str]
    issuer: Callable[[Services], str]
    allowed: Callable[[Services, str, str], bool]


XRUBY = BrowserFlow(
    PREFIX, xruby.BROWSER_COOKIE, xruby.key, xruby.origin, xruby.issuer, xruby.allowed
)
MCP = BrowserFlow(
    oauth.PREFIX + "/hubruby",
    oauth.BROWSER_COOKIE,
    oauth.key,
    oauth.issuer,
    oauth.issuer,
    oauth.redirect_allowed,
)
FLOWS = {XRUBY.prefix: XRUBY, MCP.prefix: MCP}


class Start(BaseModel):
    model_config = ConfigDict(extra="forbid")
    handle: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


def provider(svc: Services) -> CareerOsSignIn:
    if svc.cos_sign_in is None:
        raise HTTPException(503, "HubRuby sign-in is unavailable on this CoRuby server.")
    return svc.cos_sign_in


def browser_key(request: Request, flow: BrowserFlow) -> str:
    browser = request.cookies.get(flow.cookie, "")
    if not xruby.HANDLE.fullmatch(browser):
        raise HTTPException(403, "Continue in the browser where you started this connection.")
    return flow.key("browser", browser)


async def pending(
    svc: Services, request: Request, handle: str, flow: BrowserFlow
) -> dict[str, Any]:
    browser = browser_key(request, flow)
    raw = await svc.valkey.get(flow.key("pending", handle))
    if not raw:
        raise HTTPException(400, "This connection request has expired or was already completed.")
    grant: dict[str, Any] = json.loads(raw)
    if not secrets.compare_digest(grant.get("browser", ""), browser):
        raise HTTPException(403, "Continue in the browser where you started this connection.")
    if grant["issuer"] != flow.issuer(svc) or not flow.allowed(
        svc, grant["client_id"], grant["redirect_uri"]
    ):
        raise HTTPException(403, "This connection request is no longer available.")
    return grant


@router.post("/start")
async def start(body: Start, request: Request, svc: SvcDep) -> JSONResponse:
    return await begin(body, request, svc, XRUBY)


@mcp_router.post("/start")
async def mcp_start(body: Start, request: Request, svc: SvcDep) -> JSONResponse:
    return await begin(body, request, svc, MCP)


async def begin(body: Start, request: Request, svc: Services, flow: BrowserFlow) -> JSONResponse:
    if request.headers.get("origin") != flow.origin(svc):
        raise HTTPException(403, "Start sign-in on the CoRuby consent page.")
    await oauth.bounded(svc, request, "xruby-hubruby-start", 20)
    grant = await pending(svc, request, body.handle, flow)
    option = provider(svc).option()
    state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    callback_uri = flow.origin(svc) + PREFIX + "/callback"
    # Keep the verifier on the back channel and the outer state on CoRuby.
    await svc.valkey.set(
        xruby.key("signin", state),
        json.dumps(
            {
                "flow": flow.prefix,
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


def failure(svc: Services, status: int, message: str, flow: BrowserFlow = XRUBY) -> HTMLResponse:
    if flow is MCP:
        return consent_view.connection_error(
            status, "CoRuby connection interrupted", message, "Return to your AI to reconnect."
        )
    return consent_view.connection_error(
        status,
        "CoRuby connection interrupted",
        message,
        "Start a new connection from Work Evidence in HubRuby.",
        getattr(svc.settings, "career_os_site_url", None),
    )


@router.get("/callback", response_model=None)
async def callback(request: Request, svc: SvcDep) -> HTMLResponse | RedirectResponse:
    flow = XRUBY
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
        # Read the flow from CoRuby's state. Previously issued XRuby sign-ins have no discriminator.
        selected = FLOWS.get(tx.get("flow", XRUBY.prefix))
        if selected is None:
            raise HTTPException(400, "This sign-in request is invalid.")
        flow = selected
        if not secrets.compare_digest(tx["browser"], browser_key(request, flow)):
            raise HTTPException(403, "Continue in the browser where you started this connection.")
        handle = tx["handle"]
        grant = await pending(svc, request, handle, flow)
        if not await svc.valkey.eval(oauth.CONSUME, 1, ref, raw):
            raise HTTPException(400, "This sign-in has already been used.")
        if "error" in params:
            raise HTTPException(403, "You canceled HubRuby sign-in.")
        code = params.get("code", "")
        if not 1 <= len(code) <= 200:
            raise HTTPException(400, "This sign-in code is invalid.")
        cos = provider(svc)
        identity = await cos.exchange_consent_identity(
            code, tx["verifier"], flow.origin(svc) + PREFIX + "/callback"
        )
        account = await cos.consent_account(identity.subject)
        await pending(svc, request, handle, flow)
        # Only one authenticated identity may finish a pending consent, even after multiple starts.
        saved = await svc.valkey.set(
            flow.key("proof", handle),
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
            flow.origin(svc) + flow.prefix + "/review?" + urlencode({"handle": handle}),
            status_code=303,
            headers=PAGE_HEADERS,
        )
    except SignInError as exc:
        return failure(svc, exc.status, exc.message, flow)
    except HTTPException as exc:
        return failure(svc, exc.status_code, str(exc.detail), flow)


async def reviewed(
    svc: Services, request: Request, handle: str, flow: BrowserFlow
) -> tuple[dict[str, Any], Principal, str]:
    grant = await pending(svc, request, handle, flow)
    raw = await svc.valkey.get(flow.key("proof", handle))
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
async def review(request: Request, svc: SvcDep, handle: str = "") -> HTMLResponse:
    return await review_page(request, svc, handle, XRUBY)


@mcp_router.get("/review")
async def mcp_review(request: Request, svc: SvcDep, handle: str = "") -> HTMLResponse:
    return await review_page(request, svc, handle, MCP)


async def review_page(
    request: Request, svc: Services, handle: str, flow: BrowserFlow
) -> HTMLResponse:
    if not xruby.HANDLE.fullmatch(handle) or len(request.query_params.getlist("handle")) != 1:
        return failure(svc, 422, "This review link is incomplete or invalid.", flow)
    try:
        grant, account, _ = await reviewed(svc, request, handle, flow)
    except HTTPException as exc:
        return failure(svc, exc.status_code, str(exc.detail), flow)
    render = oauth.consent_page if flow is MCP else xruby.consent_page
    return render(grant, handle, account_name="Signed in as " + account.display_name)


@router.get("/choices")
async def choices(
    handle: Handle,
    request: Request,
    svc: SvcDep,
    profile_id: UUID | None = None,
    after: UUID | None = None,
) -> JSONResponse:
    _, account, _ = await reviewed(svc, request, handle, XRUBY)
    return JSONResponse(await xruby.choices(svc, account, profile_id, after), headers=PAGE_HEADERS)


@router.post("/consent")
async def consent(body: xruby.Consent, request: Request, svc: SvcDep) -> JSONResponse:
    if request.headers.get("origin") != xruby.origin(svc):
        raise HTTPException(403, "Consent requires the same-origin page.")
    _, account, subject = await reviewed(svc, request, body.handle, XRUBY)
    result = await xruby.decide(body, request, svc, account, hubruby_subject=subject)
    await svc.valkey.delete(xruby.key("proof", body.handle))
    return result


@mcp_router.post("/consent")
async def mcp_consent(body: oauth.Consent, request: Request, svc: SvcDep) -> JSONResponse:
    if request.headers.get("origin") != oauth.issuer(svc):
        raise HTTPException(403, "Consent requires the same-origin page.")
    _, account, subject = await reviewed(svc, request, body.handle, MCP)
    result = await oauth.decide(body, request, svc, account, hubruby_subject=subject)
    await svc.valkey.delete(oauth.key("proof", body.handle))
    return result
