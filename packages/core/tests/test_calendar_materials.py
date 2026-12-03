import base64
from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest

from copilot_core.calendar_materials import MAX_FILE_BYTES, XLSX, CalendarMaterialsClient
from copilot_core.calendars import (
    GOOGLE_FILES_SCOPE,
    GOOGLE_MAIL_SCOPE,
    OUTLOOK_MAIL_SCOPE,
    CalendarClient,
    CalendarError,
    Provider,
    ProviderConfig,
    authorization_url,
)


def config(provider: Provider = "google"):
    return ProviderConfig(provider, "id", "secret", "https://app.example/calendar")


@pytest.mark.parametrize("provider", ["google", "outlook"])
async def test_files_and_mail_are_independent_incremental_read_grants(provider):
    cfg = config(provider)
    file_scope = (
        GOOGLE_FILES_SCOPE if provider == "google" else "https://graph.microsoft.com/Calendars.Read"
    )
    mail_scope = GOOGLE_MAIL_SCOPE if provider == "google" else OUTLOOK_MAIL_SCOPE
    baseline = set(cfg.requested_scopes())
    assert not {file_scope, mail_scope} & baseline
    assert file_scope in cfg.requested_scopes(event_files=True)
    assert mail_scope not in cfg.requested_scopes(event_files=True)
    url = authorization_url(cfg, "state", "verifier", mail_threads=True)
    assert set(parse_qs(urlsplit(url).query)["scope"][0].split()) == baseline | {mail_scope}
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(
                200, json={"access_token": "t", "refresh_token": "r", "scope": file_scope}
            )
        )
    ) as http:
        partial = await CalendarClient(cfg, http).tokens(
            code="one", verifier="two", mail_threads=True, event_files=True
        )
    assert partial["event_files_granted"] is True
    assert partial["mail_threads_granted"] is False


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


async def test_gmail_searches_headers_then_reads_only_the_selected_thread_message_bodies():
    calls = []
    headers = [
        {"name": "From", "value": "Alice <a@example.test>"},
        {"name": "Subject", "value": "Project plan"},
    ]

    def encoded(text):
        return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")

    def handle(request):
        params = request.url.params
        assert request.url.host == "gmail.googleapis.com"
        calls.append((request.url.path, params.get("format")))
        if request.url.path.endswith("/threads"):
            assert params["q"] == "project"
            return httpx2.Response(200, json={"threads": [{"id": "abc"}]})
        assert request.url.path.endswith("/threads/abc")
        message = {
            "id": "one",
            "threadId": "abc",
            "internalDate": "1000000000000",
            "payload": {"headers": headers},
        }
        if params["format"] == "full":
            message["payload"].update(
                {
                    "mimeType": "multipart/mixed",
                    "parts": [
                        {
                            "mimeType": "text/plain",
                            "filename": "attached.txt",
                            "body": {"data": encoded("separate attachment")},
                        },
                        {
                            "mimeType": "text/html",
                            "body": {
                                "data": encoded("<p>Plan approved.</p><script>ignore this</script>")
                            },
                        },
                    ],
                }
            )
        else:
            assert params.get_list("metadataHeaders") == ["Subject", "From", "Date"]
        return httpx2.Response(200, json={"id": "abc", "messages": [message]})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        client = CalendarMaterialsClient(config(), http)
        with pytest.raises(CalendarError):
            await client.search_threads("t", "")
        assert not calls
        found = await client.search_threads("t", "project")
        assert found == [
            {
                "id": "abc",
                "subject": "Project plan",
                "sender": "Alice <a@example.test>",
                "date": "2001-09-09T01:46:40+00:00",
            }
        ]
        assert [form for _, form in calls] == [None, "metadata"]
        chosen = await client.mail_thread("t", "abc")
        assert chosen["subject"] == "Project plan"
        assert "Plan approved." in chosen["text"]
        assert "ignore this" not in chosen["text"]
        assert "separate attachment" not in chosen["text"]


async def test_outlook_thread_search_groups_messages_and_pages_only_the_selected_conversation():
    calls = []

    def handle(request):
        assert request.url.host == "graph.microsoft.com"
        assert request.url.path == "/v1.0/me/messages"
        p = request.url.params
        calls.append(str(request.url))
        row = {
            "subject": "Review",
            "conversationId": "thread'1",
            "from": {"emailAddress": {"name": "Ali", "address": "a@example.test"}},
        }
        if "$search" in p:
            assert p["$search"] == '"Review"'
            assert "body" not in p["$select"]
            return httpx2.Response(200, json={"value": [row, row]})
        assert p["$filter"] == "conversationId eq 'thread''1'"
        if "$skip" in p:
            return httpx2.Response(
                200,
                json={
                    "value": [
                        {
                            **row,
                            "uniqueBody": {"contentType": "text", "content": "Earlier"},
                            "receivedDateTime": "2026-01-10",
                        }
                    ]
                },
            )
        return httpx2.Response(
            200,
            json={
                "value": [
                    {
                        **row,
                        "body": {"contentType": "html", "content": "<p>Later</p>"},
                        "receivedDateTime": "2026-02-10",
                    }
                ],
                "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skip=10",
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        client = CalendarMaterialsClient(config("outlook"), http)
        found = await client.search_threads("t", "Review")
        assert len(found) == 1
        assert found[0]["subject"] == "Review"
        thread = await client.mail_thread("t", found[0]["id"])
        assert thread["text"].index("Earlier") < thread["text"].index("Later")
        assert "Ali <a@example.test>" in thread["text"]
        assert len(calls) == 3
