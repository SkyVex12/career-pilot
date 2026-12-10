"""CoRuby client for the same stateless XRuby reply service used by the marketing site."""

import asyncio
import re
from typing import Literal

from httpx2 import AsyncClient, HTTPError
from pydantic import BaseModel, ConfigDict, Field

from copilot_api.config import ApiSettings
from copilot_api.support_knowledge import SUPPORT_ARTICLES


class SupportTurn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=2000)


class SupportQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question: str = Field(min_length=1, max_length=512)
    history: list[SupportTurn] = Field(default_factory=list[SupportTurn], max_length=6)


class SupportAnswer(BaseModel):
    answer: str
    sources: list[str]


class EngineReply(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    kind: Literal["grounded", "social", "clarification"]
    text: str = Field(min_length=1, max_length=2400)
    sourceIds: list[str] = Field(max_length=12)


class SupportUnavailable(Exception):
    """The shared service could not provide a validated reply."""


ARTICLES = {article.slug: article for article in SUPPORT_ARTICLES}
# The shared engine accepts eight passages. Keep every guide available, including
# for short follow-ups and questions in languages with different search vocabulary.
SECTIONS = (
    ("session-setup", "Session setup and audio", ("start-session", "audio")),
    ("session-types", "Session types and assistants", ("session-types", "assistants")),
    ("credits", "Credits and interview time", ("credits",)),
    ("history", "Session history and recordings", ("history", "recordings")),
    ("tracker", "Prepare an interview from Tracker", ("tracker",)),
    ("calendar", "Connect a calendar and schedule a session", ("calendar",)),
    ("work", "Work and project agents", ("work", "agents")),
    ("support", "Settings, workspace tour and support", ("appearance", "support")),
)
PASSAGES = {
    slug: {
        "id": slug,
        "title": title,
        "text": "\n".join(f"{ARTICLES[key].title}. {ARTICLES[key].body}" for key in keys),
    }
    for slug, title, keys in SECTIONS
}
STARTERS = {
    "how do i start a session?": "start-session",
    "which session mode should i use?": "session-types",
    "how do credits work?": "credits",
}

# Redact before shortening a history message, so a partial secret cannot be forwarded.
_PRIVATE_FIELDS = re.compile(
    r"\b(?:password|passwd|passphrase|(?:api|secret)[ _-]?key|client[ _-]?secret|"
    r"(?:access|refresh|payment)[ _-]?token|token|(?:reset|backup|recovery)[ _-]?code|"
    r"otp|passcode|pin|cvv2?|cvc2?|(?:one[- ]time|verification|security) code)"
    r"""(?:["']?\s*[:=]\s*|\s+(?:is|was)\s*[:=]?\s*)[^\r\n]+""",
    re.I,
)
_PRIVATE_VALUES = re.compile(
    r"\b(?:(?:proxy-)?authorization|(?:set-)?cookie)\s*:[^\r\n]*|"
    r"\bbearer\s+\S+|\b(?:sk-(?:proj-|svcacct-)?|(?:sk|rk|pk|cs)_(?:live|test)_|"
    r"tok_|pm_|pi_|seti_|src_|card_|ghp_)[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|"
    r"""\bhttps?://[^\s<>"']+|[^\s<>"(),;:@]+@[^\s<>"(),;:@]+|"""
    r"\bXR-[a-f0-9]{12}\b|(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)|"
    r"\b(?:otp|pin|passcode|cvv2?|cvc2?|(?:one[- ]time|verification|security) code)\s+"
    r"[\d][\d -]{2,15}\b|^\s*\d{6}\s*$",
    re.I,
)


def dialogue(text: str, limit: int) -> str:
    return _PRIVATE_VALUES.sub("[hidden]", _PRIVATE_FIELDS.sub("[hidden]", text)).strip()[:limit]


async def ask_xruby(settings: ApiSettings, body: SupportQuestion) -> SupportAnswer:
    token = settings.xruby_support_reply_token
    if not settings.xruby_support_origin or not token:
        raise SupportUnavailable
    credential = token.get_secret_value()
    if not (
        32 <= len(credential) <= 512 and credential.isascii() and not re.search(r"\s", credential)
    ):
        raise SupportUnavailable
    starter = STARTERS.get(body.question.casefold())
    payload = {
        "question": dialogue(body.question, 512),
        "history": [
            {"role": turn.role, "text": dialogue(turn.content, 700)} for turn in body.history
        ],
        "sources": list(PASSAGES.values()),
        "suggestedAnswer": ARTICLES[starter].body if starter else "",
    }
    try:
        async with (
            asyncio.timeout(14),
            AsyncClient(timeout=12, follow_redirects=False, trust_env=False) as client,
        ):
            response = await client.post(
                settings.xruby_support_origin + "/v1/xruby/website/support/reply",
                json=payload,
                headers={"Authorization": "Bearer " + credential},
            )
            response.raise_for_status()
            reply = EngineReply.model_validate_json(response.content)
    except (HTTPError, ValueError, TimeoutError) as exc:
        raise SupportUnavailable from exc
    if (
        bool(reply.sourceIds) != (reply.kind == "grounded")
        or any(key not in PASSAGES for key in reply.sourceIds)
        or re.search(r"https?://|\]\s*\(", reply.text, re.I)
    ):
        raise SupportUnavailable
    return SupportAnswer(
        answer=reply.text,
        sources=[PASSAGES[key]["title"] for key in dict.fromkeys(reply.sourceIds)],
    )
