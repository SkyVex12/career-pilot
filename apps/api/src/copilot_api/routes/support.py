"""Authenticated entry to Ask XRuby with CoRuby product help."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from starlette.responses import StreamingResponse
from valkey.exceptions import ValkeyError

from copilot_api import support_chat as chat
from copilot_api.deps import AccountDep, SvcDep, UserDep
from copilot_api.emailauth import Limit, RateLimited, hit
from copilot_api.xruby_support import SupportAnswer, SupportQuestion, SupportUnavailable, ask_xruby

router = APIRouter(prefix="/support", tags=["support"])
GENERATION_LIMITS = (Limit(12, 600), Limit(60, 86_400))
PRIVATE = {"Cache-Control": "private, no-store"}
UNAVAILABLE = "Ask XRuby is temporarily unavailable. Please try again."


@router.post("/ask")
async def ask(
    body: SupportQuestion, svc: SvcDep, account: AccountDep, response: Response
) -> SupportAnswer:
    response.headers.update(PRIVATE)
    try:
        await hit(svc.valkey, "support:ask", str(account.user_id), GENERATION_LIMITS)
    except RateLimited as exc:
        raise HTTPException(
            429,
            "Please wait before asking another question.",
            headers={**PRIVATE, "Retry-After": str(exc.retry_after_s)},
        ) from exc
    except (OSError, ValkeyError) as exc:
        raise HTTPException(503, UNAVAILABLE, headers=PRIVATE) from exc
    try:
        return await ask_xruby(svc.settings, body)
    except SupportUnavailable as exc:
        raise HTTPException(503, UNAVAILABLE, headers=PRIVATE) from exc


def conversation_bridge(
    svc: SvcDep, account: AccountDep, user: UserDep, response: Response
) -> chat.ChatBridge:
    response.headers.update(PRIVATE)
    return chat.ChatBridge(svc.settings, account.user_id, user.user_id)


Bridge = Annotated[chat.ChatBridge, Depends(conversation_bridge)]


@router.get("/session", response_model_exclude_unset=True)
async def history(
    bridge: Bridge, conversationId: UUID | None = None, cursor: chat.Cursor | None = None
) -> chat.History:
    return await bridge.read("session", chat.History, conversationId=conversationId, cursor=cursor)


@router.get("/conversations", response_model_exclude_unset=True)
async def conversations(bridge: Bridge, cursor: chat.Cursor | None = None) -> chat.Conversations:
    return await bridge.read("conversations", chat.Conversations, cursor=cursor)


@router.post("/conversations", response_model_exclude_unset=True)
async def create_conversation(bridge: Bridge, body: chat.CreateConversation) -> chat.History:
    return await bridge.read("conversations", chat.History, body.model_dump(mode="json"))


@router.post("/messages", response_model=chat.ChatReply, response_model_exclude_unset=True)
async def send_message(
    bridge: Bridge, body: chat.SendMessage, request: Request
) -> chat.ChatReply | StreamingResponse:
    if chat.NDJSON in request.headers.get("accept", "").split(","):
        return bridge.stream(body)
    return await bridge.read("messages", chat.ChatReply, body.website_payload())


@router.get("/typing")
async def presence(bridge: Bridge, conversationId: UUID) -> chat.Presence:
    return await bridge.read("typing", chat.Presence, conversationId=conversationId)


@router.post("/typing")
async def typing(bridge: Bridge, body: chat.Typing) -> chat.TypingAck:
    return await bridge.read("typing", chat.TypingAck, body.model_dump(mode="json"))


@router.get("/greeting")
async def greeting(bridge: Bridge) -> chat.Greeting:
    return await bridge.read("greeting", chat.Greeting)


@router.get("/image")
async def image(bridge: Bridge, id: UUID) -> chat.ImageData:
    return await bridge.image(id)
