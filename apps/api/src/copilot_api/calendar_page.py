"""Browser result after a calendar provider has finished authorizing."""

from html import escape
from pathlib import Path
from string import Template

from fastapi.responses import HTMLResponse

from copilot_core.calendars import OUTLOOK_READ_DENIED, OUTLOOK_READ_RETRY, Provider

_PAGE = Template(Path(__file__).with_name("calendar_connected.html").read_text(encoding="utf-8"))
_PROVIDER_NAMES = {"google": "Google Calendar", "outlook": "Outlook Calendar"}
_EXPIRED = "This sign-in has expired. Start a new connection from CoRuby."
_RETRY = "The calendar provider is temporarily unavailable. Try again in a few minutes."
_SETUP = "The app administrator needs to finish setting up calendar sign-in for CoRuby."
_DETAILS = {
    "Calendar authorization expired or was already used": _EXPIRED,
    "Calendar provider does not match authorization": _EXPIRED,
    "Calendar authorization was replaced or disconnected": _EXPIRED,
    "Calendar connection changed; reconnect": _EXPIRED,
    (
        "This sign-in expired or was already used. Start a new calendar connection in CoRuby."
    ): _EXPIRED,
    "Calendar profile is no longer accessible": "Choose a profile you can access in CoRuby.",
    "Calendar authorization was declined": "Calendar access was declined. You can try again.",
    "Select the original Outlook account to change its permissions.": (
        "Choose the Microsoft account already connected to this calendar, then try again."
    ),
    "Microsoft could not verify the original Outlook calendar.": (
        "CoRuby could not verify which Outlook account you selected. Try again from this event."
    ),
    "Microsoft did not grant read access to invitation details.": (
        "Microsoft did not grant permission to read invitation details. "
        "Your organization may require administrator approval."
    ),
    "This calendar provider has not been configured on the server": _SETUP,
    "CoRuby's Google calendar sign-in needs attention from the app administrator.": _SETUP,
    "CoRuby's Outlook calendar sign-in needs attention from the app administrator.": _SETUP,
    "Calendar provider is unavailable; cached meetings remain available": _RETRY,
    "Calendar provider rate limit; try again later": _RETRY,
    "Calendar provider request failed; try again later": _RETRY,
    (
        "Microsoft denied access to this calendar. "
        "Check the calendar permissions for the Microsoft account you selected."
    ): ("Check with your Microsoft account administrator about permission to read this calendar."),
    (
        "Microsoft could not open an Outlook mailbox for this account. "
        "Open Outlook on the web to check that its calendar is available."
    ): (
        "Open Outlook on the web and check that the account you selected has an available calendar."
    ),
    "Microsoft could not authenticate this calendar request. Connect Outlook again in CoRuby.": (
        "Microsoft could not sign in to the calendar with this account."
    ),
    OUTLOOK_READ_RETRY: (
        "Microsoft declined basic calendar access for this account. "
        "You can try again with read-only access."
    ),
    OUTLOOK_READ_DENIED: "Open Outlook on the web and check that this account has a calendar.",
}


def _render(*, title: str, state: str, message: str, footer: str, status: int) -> HTMLResponse:
    return HTMLResponse(
        _PAGE.substitute(title=title, state=state, message=message, footer=footer),
        status_code=status,
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": (
                "default-src 'none'; style-src 'unsafe-inline'; "
                "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            ),
        },
    )


def calendar_connected_page(provider: Provider) -> HTMLResponse:
    return _render(
        title=f"{_PROVIDER_NAMES[provider]} connected",
        state="connected",
        message=(
            "Return to the <strong>Calendar</strong> tab in CoRuby "
            "to choose which calendars to sync."
        ),
        footer="You can close this tab.",
        status=200,
    )


def calendar_error_page(provider: Provider, *, message: str, status: int) -> HTMLResponse:
    # Unknown provider details can contain account identifiers or authorization parameters.
    detail = _DETAILS.get(message, "CoRuby couldn't finish connecting this calendar.")
    footer = (
        "Return to <strong>Calendar</strong> in CoRuby and open "
        "<strong>Calendar connections</strong> to try again."
    )
    if message == OUTLOOK_READ_RETRY:
        footer = (
            "In CoRuby, open <strong>Calendar connections</strong> in the Calendar tab. "
            "Choose <strong>Allow read-only access</strong> for this Outlook account."
        )
    return _render(
        title=f"{_PROVIDER_NAMES[provider]} needs attention",
        state="attention",
        message=escape(detail),
        footer=footer,
        status=status,
    )
