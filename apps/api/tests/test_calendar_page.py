from html import unescape

import pytest

from copilot_api.calendar_page import calendar_error_page
from copilot_core.calendars import OUTLOOK_READ_RETRY


@pytest.mark.parametrize(
    ("message", "instruction"),
    [
        (OUTLOOK_READ_RETRY, "Allow read-only access"),
        (
            "CoRuby's Outlook calendar sign-in needs attention from the app administrator.",
            "administrator",
        ),
        ("Calendar authorization was declined", "declined"),
        ("Calendar authorization expired or was already used", "expired"),
        ("Calendar provider rate limit; try again later", "a few minutes"),
    ],
)
def test_calendar_error_has_a_desktop_next_step(message: str, instruction: str) -> None:
    response = calendar_error_page("outlook", message=message, status=409)
    page = unescape(bytes(response.body).decode())
    assert response.status_code == 409
    assert "<title>Outlook Calendar needs attention · CoRuby</title>" in page
    assert instruction in page
    assert "Calendar connections" in page
    assert "Outlook Calendar connected." not in page


def test_unknown_calendar_error_never_reflects_callback_details() -> None:
    private_detail = "https://upstream.invalid/?code=private-token&detail=<script>private</script>"
    response = calendar_error_page("google", message=private_detail, status=502)
    page = unescape(bytes(response.body).decode())
    assert "CoRuby couldn't finish connecting this calendar." in page
    assert "upstream.invalid" not in page
    assert "private-token" not in page
    assert "<script" not in page
    assert response.status_code == 502
    assert response.headers["Cache-Control"] == "no-store"
    assert response.headers["Referrer-Policy"] == "no-referrer"
    assert "default-src 'none'" in response.headers["Content-Security-Policy"]
