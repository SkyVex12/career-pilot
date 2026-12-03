from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest

from copilot_core.calendar_material_context import render_material_context
from copilot_core.calendar_materials import MAX_FILE_BYTES, XLSX, CalendarMaterialsClient
from copilot_core.calendars import (
    CalendarClient,
    CalendarError,
    Provider,
    ProviderConfig,
    authorization_url,
)


def config(provider: Provider = "google"):
    return ProviderConfig(provider, "id", "secret", "https://app.example/calendar")


def test_call_materials_only_render_the_invitation_and_its_files():
    result = render_material_context(
        {
            "invitation": "Quarterly review",
            "attachments": [{"name": "Budget.xlsx", "text": "Travel budget: 1200"}],
            "thread": {"subject": "Unrelated conversation", "text": "Private correspondence"},
        }
    )
    assert result == (
        "Calendar invitation\nQuarterly review\n\n"
        "Invitation attachment: Budget.xlsx\nTravel budget: 1200"
    )


@pytest.mark.parametrize(
    ("provider", "baseline", "attachment_scopes"),
    [
        (
            "google",
            {
                "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                "https://www.googleapis.com/auth/calendar.events.readonly",
            },
            {
                "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                "https://www.googleapis.com/auth/calendar.events.readonly",
                "https://www.googleapis.com/auth/drive.readonly",
            },
        ),
        (
            "outlook",
            {"https://graph.microsoft.com/Calendars.ReadBasic", "offline_access"},
            {"https://graph.microsoft.com/Calendars.Read", "offline_access"},
        ),
    ],
)
async def test_only_calendar_and_attachment_scopes_are_requested(
    provider, baseline, attachment_scopes
):
    cfg = config(provider)
    assert set(cfg.requested_scopes()) == baseline
    url = authorization_url(cfg, "state", "verifier", event_files=True)
    assert set(parse_qs(urlsplit(url).query)["scope"][0].split()) == attachment_scopes

    def exchange(request):
        if provider == "outlook":
            assert set(parse_qs(request.content.decode())["scope"][0].split()) == attachment_scopes
        return httpx2.Response(
            200,
            json={"access_token": "t", "refresh_token": "r", "scope": " ".join(attachment_scopes)},
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(exchange)) as http:
        tokens = await CalendarClient(cfg, http).tokens(
            code="one", verifier="two", event_files=True
        )
    assert tokens["event_files_granted"] is True
    grants = {name for name in tokens if name.endswith("_granted")}
    assert grants == (
        {"event_files_granted"}
        if provider == "google"
        else {"event_files_granted", "event_details_granted", "shared_calendars_granted"}
    )


@pytest.mark.parametrize(
    ("provider", "scope"),
    [
        ("google", "https://www.googleapis.com/auth/calendar.events.readonly"),
        ("outlook", "Calendars.ReadBasic"),
    ],
)
async def test_partial_calendar_grant_cannot_read_event_files(provider, scope):
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(
                200, json={"access_token": "t", "refresh_token": "r", "scope": scope}
            )
        )
    ) as http:
        tokens = await CalendarClient(config(provider), http).tokens(
            code="code", verifier="verifier", event_files=True
        )
    assert tokens["event_files_granted"] is False


async def test_google_lists_only_event_files_and_downloads_blobs_or_native_sheets():
    event = {
        "id": "event-1",
        "attachments": [
            {
                "fileId": "budget",
                "title": "Budget",
                "mimeType": "application/vnd.google-apps.spreadsheet",
                "fileUrl": "https://docs.google.com/spreadsheets/d/budget/edit?resourcekey=0-share",
            },
            {"fileId": "brief", "title": "Brief.pdf", "mimeType": "application/pdf"},
            {"fileId": "irrelevant", "title": "External", "fileUrl": "https://other.example/file"},
        ],
    }

    def handle(request):
        assert request.headers["Authorization"] == "Bearer t"
        if request.url.path.endswith("/events/event-1"):
            return httpx2.Response(200, json=event)
        assert request.url.host == "www.googleapis.com"
        if "budget" in request.url.path:
            assert request.headers["X-Goog-Drive-Resource-Keys"] == "budget/0-share"
        if request.url.path.endswith("/export"):
            assert request.url.params["mimeType"] == XLSX
            return httpx2.Response(200, content=b"xlsx content")
        if "alt" in request.url.params:
            assert request.url.params["alt"] == "media"
            return httpx2.Response(200, content=b"pdf content")
        ident = request.url.path.rsplit("/", 1)[1]
        return httpx2.Response(
            200,
            json={
                "id": ident,
                "mimeType": "application/vnd.google-apps.spreadsheet"
                if ident == "budget"
                else "application/pdf",
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        client = CalendarMaterialsClient(config(), http)
        files = await client.event_attachments("t", "shared/calendar", "event-1")
        assert [(file["id"], file["name"], file["mime_type"]) for file in files] == [
            ("budget", "Budget.xlsx", XLSX),
            ("brief", "Brief.pdf", "application/pdf"),
        ]
        assert (
            await client.attachment_bytes("t", "shared/calendar", "event-1", files[0])
            == b"xlsx content"
        )
        assert (
            await client.attachment_bytes("t", "shared/calendar", "event-1", files[1])
            == b"pdf content"
        )
        for token, calendar_id, event_id in (
            ("other-token", "shared/calendar", "event-1"),
            ("t", "other-calendar", "event-1"),
            ("t", "shared/calendar", "other-event"),
        ):
            with pytest.raises(CalendarError, match="not attached"):
                await client.attachment_bytes(token, calendar_id, event_id, files[0])


async def test_outlook_lists_attachment_metadata_and_streams_exact_selected_file():
    def handle(request):
        assert request.url.host == "graph.microsoft.com"
        if request.url.path.endswith("/events/occ"):
            return httpx2.Response(200, json={"id": "occ", "hasAttachments": True})
        if request.url.path.endswith("/attachments"):
            assert "contentBytes" not in request.url.params["$select"]
            return httpx2.Response(
                200,
                json={
                    "value": [
                        {
                            "id": "file-id",
                            "name": "budget.xlsx",
                            "@odata.type": "#microsoft.graph.fileAttachment",
                            "size": 5,
                            "contentType": XLSX,
                        },
                        {
                            "id": "logo",
                            "isInline": True,
                            "@odata.type": "#microsoft.graph.fileAttachment",
                        },
                        {"id": "ref", "@odata.type": "#microsoft.graph.referenceAttachment"},
                    ]
                },
            )
        assert request.url.path == "/v1.0/me/calendars/cal/events/occ/attachments/file-id/$value"
        return httpx2.Response(200, content=b"sheet")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        client = CalendarMaterialsClient(config("outlook"), http)
        files = await client.event_attachments("t", "cal", "occ")
        assert files == [{"id": "file-id", "name": "budget.xlsx", "mime_type": XLSX, "size": 5}]
        assert await client.attachment_bytes("t", "cal", "occ", files[0]) == b"sheet"


@pytest.mark.parametrize(
    ("status", "headers", "expected"),
    [
        (200, {"Content-Length": str(MAX_FILE_BYTES + 1)}, 413),
        (302, {"Location": "https://other.example/document"}, 502),
        (403, {}, 403),
    ],
)
async def test_attachment_limits_and_redirects(status, headers, expected):
    calls = []

    def handle(request):
        calls.append(request.url.host)
        return httpx2.Response(status, headers=headers, content=b"data")

    async with httpx2.AsyncClient(
        follow_redirects=True, transport=httpx2.MockTransport(handle)
    ) as http:
        client = CalendarMaterialsClient(config("outlook"), http)
        with pytest.raises(CalendarError) as exc:
            await client.attachment_bytes(
                "t",
                "cal",
                "occ",
                {"id": "file", "name": "brief.pdf", "size": None, "mime_type": "application/pdf"},
            )
        assert exc.value.status == expected
    assert calls == ["graph.microsoft.com"]
