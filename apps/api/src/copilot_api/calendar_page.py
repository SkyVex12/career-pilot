"""Browser confirmation after a calendar provider has finished authorizing."""

from pathlib import Path

from fastapi.responses import HTMLResponse

from copilot_core.calendars import Provider

_PAGE = Path(__file__).with_name("calendar_connected.html").read_text(encoding="utf-8")
_PROVIDER_NAMES = {"google": "Google Calendar", "outlook": "Outlook Calendar"}


def calendar_connected_page(provider: Provider) -> HTMLResponse:
    return HTMLResponse(
        _PAGE.replace("{{provider}}", _PROVIDER_NAMES[provider]),
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": (
                "default-src 'none'; style-src 'unsafe-inline'; "
                "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            ),
        },
    )
