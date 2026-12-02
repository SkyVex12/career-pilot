"""Self-contained CoRuby browser pages for reviewing and recovering account connections."""

import html
import re
import secrets
from pathlib import Path
from urllib.parse import urlsplit

from fastapi.responses import HTMLResponse

_TEMPLATES = Path(__file__).parent
_SHELL = (_TEMPLATES / "consent_shell.html").read_text("utf-8")
_EMAIL = (_TEMPLATES / "consent_email.html").read_text("utf-8")
_PLACEHOLDER = re.compile(r"{{([A-Z_]+)}}")


def prefers_html(accept: str | None) -> bool:
    qualities: dict[str, float] = {}
    for entry in (accept or "").split(","):
        media_type, *parameters = entry.lower().strip().split(";")
        if media_type not in {"text/html", "application/json"}:
            continue
        try:
            weight = next(
                (float(p.strip()[2:]) for p in parameters if p.strip().startswith("q=")), 1.0
            )
        except ValueError:
            continue
        if 0 < weight <= 1:
            qualities[media_type] = max(weight, qualities.get(media_type, 0))
    return "text/html" in qualities and qualities["text/html"] >= qualities.get(
        "application/json", 0
    )


def page(
    title: str,
    content: str,
    *,
    status: int = 200,
    interactive: bool = False,
    email: bool = False,
    **values: str,
) -> HTMLResponse:
    """Substitute trusted markup and escaped text once so user values stay literal."""
    nonce = secrets.token_urlsafe(24)
    template = _SHELL.replace("{{CONTENT}}", content).replace(
        "{{EMAIL_FORM}}", _EMAIL if email else ""
    )
    parts = {**values, "TITLE": html.escape(title), "NONCE": nonce}
    body = _PLACEHOLDER.sub(lambda token: parts[token[1]], template)
    scripts = f"script-src 'nonce-{nonce}'; connect-src 'self'; " if interactive else ""
    return HTMLResponse(
        body,
        status_code=status,
        headers={
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": (
                f"default-src 'none'; style-src 'nonce-{nonce}'; {scripts}"
                "form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
            ),
        },
    )


def connection_error(
    status: int,
    title: str,
    detail: str,
    recovery: str,
    hubruby_site: str | None = None,
) -> HTMLResponse:
    content = "<p>{{DETAIL}}</p><p>{{RECOVERY}}</p>"
    link = ""
    if hubruby_site:
        site = urlsplit(hubruby_site)
        local = site.hostname in {"localhost", "127.0.0.1", "::1"}
        if (
            (site.scheme == "https" or (local and site.scheme == "http"))
            and site.hostname
            and not (site.username or site.password or site.query or site.fragment)
        ):
            link = html.escape(hubruby_site.rstrip("/") + "/experiences", quote=True)
            content += '<a class="action primary" href="{{LINK}}">Return to Work Evidence</a>'
    return page(
        title,
        content,
        status=status,
        DETAIL=html.escape(detail),
        RECOVERY=html.escape(recovery),
        LINK=link,
    )
