"""Authenticated access to durable desktop support conversations."""

import base64
import json
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from httpx2 import AsyncClient, HTTPError, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError
from starlette.responses import StreamingResponse

from copilot_api.config import ApiSettings
from copilot_api.xruby_support import ARTICLES, PASSAGES, SECTIONS, STARTERS

PRIVATE = {"Cache-Control": "private, no-store"}
NDJSON = "application/x-ndjson"
UNAVAILABLE = "Ask XRuby is temporarily unavailable. Please try again."
IMAGE_LIMIT = 2 * 1024 * 1024
Mime = Literal["image/png", "image/jpeg", "image/webp"]
Handoff = Literal["bot", "waiting", "active"]
Cursor = Annotated[str, Field(min_length=1, max_length=160, pattern=r"^[a-zA-Z0-9_-]+$")]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateConversation(Input):
    conversationId: UUID


class Typing(CreateConversation):
    typing: StrictBool


class ImageUpload(Input):
    mimeType: Mime
    data: str = Field(min_length=1, max_length=4 * ((IMAGE_LIMIT + 2) // 3))


class SendMessage(Input):
    requestId: UUID
    text: str = Field(max_length=2000)
    conversationId: UUID | None = None
    replyTo: str | None = Field(default=None, max_length=46)
    image: ImageUpload | None = None

    def chat_payload(self) -> dict[str, object]:
        starter = STARTERS.get(self.text.strip().casefold())
        source = next((slug for slug, _, articles in SECTIONS if starter in articles), None)
        return {
            **self.model_dump(mode="json", exclude_none=True),
            "page": "/coruby/desktop",
            "desktopHelp": {
                "sources": list(PASSAGES.values()),
                "suggestedAnswer": ARTICLES[starter].body if starter else "",
                "suggestedSourceId": source,
            },
        }


class ImageRef(BaseModel):
    id: str
    mimeType: Mime
    width: int
    height: int


class Source(BaseModel):
    id: str | None = None
    title: str
    url: str | None = None
    kind: Literal["action"] | None = None


class Message(BaseModel):
    id: str
    role: Literal["user", "assistant", "staff", "system"]
    text: str
    createdAt: str | None = None
    authorName: str | None = None
    authorAvatarUrl: str | None = None
    sources: list[Source] | None = None
    image: ImageRef | None = None


class Ticket(BaseModel):
    id: str
    subject: str


class ChatReply(BaseModel):
    conversationId: str
    messages: list[Message]
    handoff: Handoff
    ticket: Ticket | None = None
    tickets: list[Ticket] | None = None


class Presence(BaseModel):
    handoff: Handoff
    staffTyping: str | None = None
    updatedAt: str | None = None


class History(Presence):
    conversationId: str | None
    messages: list[Message]
    tickets: list[Ticket]
    nextCursor: str | None


class Conversation(BaseModel):
    id: str
    title: str
    preview: str | None = None
    updatedAt: str
    isDefault: bool | None = None


class Conversations(BaseModel):
    conversations: list[Conversation]
    nextCursor: str | None


class TypingAck(BaseModel):
    ok: Literal[True]


class Greeting(BaseModel):
    hasChatted: bool


class ImageData(BaseModel):
    dataUrl: str


class ChatBridge:
    def __init__(self, settings: ApiSettings, account: UUID, profile: UUID):
        if settings.hubruby_support_chat_origin:
            origin = settings.hubruby_support_chat_origin
            prefix = "/v1"
            secret = settings.hubruby_support_chat_token
        else:
            origin = settings.xruby_support_chat_origin
            prefix = "/api"
            secret = settings.xruby_coruby_support_chat_token
        token = secret.get_secret_value() if secret else ""
        if not origin or not 32 <= len(token) <= 512 or not all("!" <= c <= "~" for c in token):
            raise HTTPException(503, UNAVAILABLE, headers=PRIVATE)
        self.base_url = f"{origin}{prefix}/xruby/coruby/support/"
        self.headers = {
            "Authorization": "Bearer " + token,
            "X-CoRuby-Account-ID": str(account),
            "X-CoRuby-Profile-ID": str(profile),
        }

    @asynccontextmanager
    async def upstream(
        self,
        endpoint: str,
        body: dict[str, object] | None = None,
        *,
        params: dict[str, str] | None = None,
        stream: bool = False,
    ) -> AsyncGenerator[Response]:
        try:
            async with (
                AsyncClient(timeout=35, follow_redirects=False, trust_env=False) as client,
                client.stream(
                    "GET" if body is None else "POST",
                    self.base_url + endpoint,
                    params=params,
                    json=body,
                    headers={**self.headers, "Accept": NDJSON if stream else "application/json"},
                ) as response,
            ):
                if response.status_code != 200:
                    # Upstream authentication errors concern our server credential.
                    detail = UNAVAILABLE
                    code = response.status_code
                    if code in (400, 404, 409, 413, 415, 422, 429):
                        raw = await response.aread()
                        try:
                            diagnostic = json.loads(raw)
                            error = diagnostic.get("detail") or diagnostic.get("error")
                        except (ValueError, AttributeError):
                            error = None
                        detail = (
                            error[:300]
                            if isinstance(error, str)
                            else "Could not complete this chat request."
                        )
                    else:
                        code = 503
                    raise HTTPException(code, detail, headers=PRIVATE)
                yield response
        except (HTTPError, TimeoutError, ValueError) as exc:
            raise HTTPException(503, UNAVAILABLE, headers=PRIVATE) from exc

    async def read[T: BaseModel](
        self,
        endpoint: str,
        model: type[T],
        body: dict[str, object] | None = None,
        **params: str | UUID | None,
    ) -> T:
        query = {k: str(v) for k, v in params.items() if v is not None}
        async with self.upstream(endpoint, body, params=query) as response:
            return model.model_validate_json(await response.aread())

    async def image(self, image_id: UUID) -> ImageData:
        async with self.upstream("image", params={"id": str(image_id)}) as response:
            mime = response.headers.get("content-type", "").split(";")[0]
            if mime not in ("image/png", "image/jpeg", "image/webp"):
                raise ValueError("Invalid image response")
            data = bytearray()
            async for chunk in response.aiter_bytes():
                data.extend(chunk)
                if len(data) > IMAGE_LIMIT:
                    raise ValueError("Invalid image size")
            return ImageData(
                dataUrl=f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
            )

    def stream(self, body: SendMessage) -> StreamingResponse:
        async def frames() -> AsyncIterator[bytes]:
            try:
                async with self.upstream("messages", body.chat_payload(), stream=True) as upstream:
                    media = upstream.headers.get("content-type", "").split(";")[0]
                    if media == "application/json":
                        yield done(ChatReply.model_validate_json(await upstream.aread()))
                        return
                    if media != NDJSON:
                        raise ValueError("Invalid chat stream")
                    async for line in upstream.aiter_lines():
                        if not line:
                            continue
                        event = json.loads(line)
                        match event.get("type"):
                            case "status" | "delta" if isinstance(event.get("text"), str):
                                yield frame({"type": event["type"], "text": event["text"]})
                            case "done":
                                yield done(ChatReply.model_validate(event))
                                return
                            case "error":
                                error = event.get("error")
                                yield frame(
                                    {
                                        "type": "error",
                                        "error": error[:300]
                                        if isinstance(error, str)
                                        else UNAVAILABLE,
                                    }
                                )
                                return
                            case _:
                                raise ValueError("Invalid chat event")
                    raise ValueError("Interrupted chat stream")
            except (HTTPException, ValidationError, ValueError, AttributeError) as exc:
                detail = exc.detail if isinstance(exc, HTTPException) else UNAVAILABLE
                yield frame({"type": "error", "error": detail})

        return StreamingResponse(
            frames(), media_type=NDJSON, headers={**PRIVATE, "X-Accel-Buffering": "no"}
        )


def frame(value: dict[str, object]) -> bytes:
    return (json.dumps(value, separators=(",", ":")) + "\n").encode()


def done(reply: ChatReply) -> bytes:
    return frame({"type": "done", **reply.model_dump(exclude_unset=True)})
