"""Product help shared with the desktop preview.

Sources include the desktop tour, Session and Tracker actions, History, and
the connected-time rules in docs/design/usage-metering.md.
"""

from dataclasses import dataclass
from pathlib import Path

from pydantic import TypeAdapter


@dataclass(frozen=True, slots=True)
class SupportArticle:
    slug: str
    title: str
    body: str
    destination: str


SUPPORT_ARTICLES: tuple[SupportArticle, ...] = TypeAdapter(
    tuple[SupportArticle, ...]
).validate_json(Path(__file__).with_name("support_articles.json").read_bytes())
