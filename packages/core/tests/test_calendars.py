from datetime import UTC, datetime, timedelta
from typing import cast
from urllib.parse import parse_qs, quote, urlsplit

import httpx2
import pytest

from copilot_core.calendars import (
    CalendarClient,
    CalendarError,
    InvitationRun,
    Provider,
    ProviderConfig,
    authorization_url,
    configured,
    normalize_event,
    occurrence_series_start,
)


def config(provider: Provider = "google") -> ProviderConfig:
    return ProviderConfig(
        provider, "client", "server-secret", "https://api.example.com/v1/calendars/callback"
    )


def event(identifier="event", **over):
    return {
        "id": identifier,
        "summary": "Interview",
        "start": {"dateTime": "2026-11-01T01:15:00-05:00"},
        "end": {"dateTime": "2026-11-01T01:45:00-05:00"},
        **over,
    }


@pytest.mark.parametrize("provider", ["google", "outlook"])
def test_authorization_is_read_only_pkce_and_secrets_stay_server_side(provider) -> None:
    url = authorization_url(config(provider), "state-value", "v" * 64)
    query = parse_qs(urlsplit(url).query)
    assert query["state"] == ["state-value"]
    assert query["code_challenge_method"] == ["S256"]
    assert len(query["code_challenge"][0]) == 43
    assert "server-secret" not in url
    assert "write" not in query["scope"][0].lower()
    assert "server-secret" not in repr(config(provider))


def test_missing_or_unsafe_configuration_is_unavailable(monkeypatch) -> None:
    monkeypatch.delenv("COPILOT_CALENDAR_GOOGLE_CLIENT_SECRET", raising=False)
    assert configured("google") is None
    with pytest.raises(ValueError, match="HTTPS"):
        ProviderConfig("google", "client", "secret", "http://external.example/callback")
    with pytest.raises(ValueError, match="configuration"):
        ProviderConfig("outlook", "client", "secret", "https://example/callback", "../evil")


def test_cancellations_declines_and_recurring_timezones() -> None:
    assert normalize_event("google", event(status="cancelled"), "cal") is None
    assert (
        normalize_event(
            "google", event(attendees=[{"self": True, "responseStatus": "declined"}]), "cal"
        )
        is None
    )
    normalized = normalize_event("google", event(recurringEventId="series"), "cal")
    assert normalized is not None
    assert normalized["start"] == "2026-11-01T06:15:00+00:00"
    assert normalized["series_id"] == "series"
    assert normalize_event("outlook", event(isCancelled=True), "cal") is None
    assert normalize_event("outlook", event(responseStatus={"response": "declined"}), "cal") is None


def test_invalid_time_does_not_silently_mismatch_context() -> None:
    with pytest.raises(CalendarError, match="timezone"):
        normalize_event(
            "outlook",
            event(start={"dateTime": "2026-11-01T01:00:00", "timeZone": "Pacific Standard Time"}),
            "cal",
        )
    with pytest.raises(CalendarError, match="timezone"):
        normalize_event("google", event(end={"dateTime": "2026-10-01T00:00:00Z"}), "cal")


@pytest.mark.parametrize(
    ("provider", "metadata", "boundary"),
    [
        (
            "google",
            {
                "recurringEventId": "series",
                "originalStartTime": {"dateTime": "2026-10-25T01:15:00-05:00"},
            },
            "2026-10-25T06:15:00+00:00",
        ),
        (
            "google",
            {
                "recurringEventId": "series",
                "originalStartTime": {"date": "2026-10-25"},
                "start": {"date": "2026-11-01"},
                "end": {"date": "2026-11-02"},
            },
            "2026-10-25T00:00:00+00:00",
        ),
        (
            "outlook",
            {"seriesMasterId": "series", "originalStart": "2026-10-25T06:15:00Z"},
            "2026-10-25T06:15:00+00:00",
        ),
    ],
)
def test_moved_occurrences_keep_their_original_series_boundary(
    provider: Provider, metadata: dict, boundary: str
) -> None:
    item = normalize_event(provider, event(**metadata), "cal")
    assert item is not None
    assert item["series_start"] == boundary
    assert occurrence_series_start(item) == datetime.fromisoformat(boundary)
    assert occurrence_series_start({"start": item["start"]}) == datetime.fromisoformat(
        item["start"]
    )


async def test_refresh_rotation_and_omitted_refresh_token() -> None:
    calls = []

    def handle(request):
        calls.append(request)
        return httpx2.Response(200, json={"access_token": "new-access", "expires_in": 3600})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        tokens = await CalendarClient(config(), http).tokens(refresh_token="kept-refresh")
    assert tokens["refresh_token"] == "kept-refresh"
    assert tokens["access_token"] == "new-access"
    assert b"refresh_token=kept-refresh" in calls[0].content


async def test_authorization_exchange_requires_offline_refresh() -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda request: httpx2.Response(200, json={"access_token": "access"})
        )
    ) as http:
        with pytest.raises(CalendarError, match="offline") as failure:
            await CalendarClient(config(), http).tokens(code="code", verifier="verifier")
    assert failure.value.reauthorize


@pytest.mark.parametrize(
    ("status", "body", "reauthorize"),
    [
        (400, {"error": "invalid_grant", "detail": "secret"}, True),
        (401, {}, True),
        (403, {}, True),
        (429, {}, False),
        (500, {}, False),
    ],
)
async def test_provider_failures_are_sanitized(status, body, reauthorize) -> None:
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(status, json=body))
    ) as http:
        with pytest.raises(CalendarError) as failure:
            await CalendarClient(config(), http).calendars("secret-token")
    assert failure.value.reauthorize == reauthorize
    assert "secret" not in str(failure.value)


async def test_pagination_expands_recurrence_deduplicates_cancellation_and_escapes_ids() -> None:
    calls = []

    def handle(request):
        calls.append(request)
        if "pageToken" not in request.url.params:
            return httpx2.Response(200, json={"items": [event()], "nextPageToken": "page2"})
        return httpx2.Response(200, json={"items": [event(status="cancelled"), event("another")]})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        now = datetime.now(UTC)
        result = await CalendarClient(config(), http).events(
            "access", "a/b@example", now, now + timedelta(days=1)
        )
    assert [row["instance_id"] for row in result] == ["another"]
    assert calls[0].url.params["singleEvents"] == "true"
    fields = calls[0].url.params["fields"]
    assert "nextPageToken" in fields
    assert "originalStartTime" in fields
    assert "attendees(self,responseStatus)" in fields
    assert not any(field in fields for field in ("description", "organizer", "conferenceData"))
    assert b"a%2Fb%40example" in calls[0].url.raw_path
    assert all(request.method == "GET" for request in calls)


@pytest.mark.parametrize(
    ("provider", "data", "field"),
    [
        (
            "google",
            {"etag": "rev", "attachments": [{"fileId": "private-file"}]},
            "attachments(fileId)",
        ),
        ("outlook", {"changeKey": "rev", "hasAttachments": True}, "hasAttachments"),
    ],
)
async def test_sync_requests_only_attachment_hint_and_revision(provider, data, field) -> None:
    def handle(request):
        assert field in request.url.params.get("fields", request.url.params.get("$select"))
        return httpx2.Response(
            200, json={"items" if provider == "google" else "value": [event(**data)]}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        now = datetime.now(UTC)
        rows = await CalendarClient(config(provider), http).events(
            "token", "selected", now, now + timedelta(days=1)
        )
    assert rows[0]["has_attachments"]
    assert rows[0]["source_version"] == "rev"
    assert "private-file" not in repr(rows)


@pytest.mark.parametrize(("header", "expected"), [("71", 71), ("invalid", None), ("", None)])
async def test_provider_retry_after_supplied_only_for_valid_throttle(header, expected) -> None:
    def handle(request):
        return httpx2.Response(429, headers={"Retry-After": header})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        with pytest.raises(CalendarError) as failure:
            await CalendarClient(config(), http).calendars("token")
    assert failure.value.status == 429
    assert failure.value.retry_after == expected


async def test_google_calendar_list_quota_403_retains_grant_and_honors_retry_after() -> None:
    def limited(request):
        return httpx2.Response(
            403,
            headers={"Retry-After": "18"},
            json={
                "error": {
                    "errors": [{"reason": "userRateLimitExceeded"}],
                }
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(limited)) as http:
        with pytest.raises(CalendarError) as failure:
            await CalendarClient(config(), http).calendars("token")
    assert failure.value.status == 429
    assert not failure.value.reauthorize
    assert failure.value.retry_after == 18


async def test_single_google_event_plain_text_details_and_video_entry() -> None:
    requests = []

    def handle(request):
        requests.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "instance/?1",
                "location": " Studio 3 ",
                "summary": "New date",
                "recurringEventId": "series-master",
                "originalStartTime": {"date": "2026-12-01"},
                "start": {"date": "2026-12-04"},
                "end": {"date": "2026-12-05"},
                "attendees": [
                    {"displayName": "Sam"},
                    {"email": "team@example.com"},
                    {"displayName": "Sam"},
                ],
                "organizer": {"displayName": "Sam Rivera", "email": "private@example.com"},
                "description": "<p>Kickoff &amp; scope</p><style>x</style><div>Next steps</div>",
                "htmlLink": "https://calendar.google.com/calendar/event?eid=fictional",
                "hangoutLink": "javascript:bad",
                "conferenceData": {
                    "entryPoints": [
                        {"entryPointType": "phone", "uri": "tel:555"},
                        {"entryPointType": "video", "uri": "https://meet.example.com/fictional"},
                    ]
                },
                "attachments": [{"title": "private draft"}],
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        result = await CalendarClient(config(), http).event_details(
            "existing", "a/b", "instance/?1"
        )
    assert result == {
        "title": "New date",
        "needs_detail_consent": False,
        "start": "2026-12-04",
        "end": "2026-12-05",
        "all_day": True,
        "is_recurring": True,
        "attendees": ["Sam", "team@example.com"],
        "description": "Kickoff & scope\nNext steps",
        "location": "Studio 3",
        "organizer": "Sam Rivera",
        "provider_url": "https://calendar.google.com/calendar/event?eid=fictional",
        "meeting_url": "https://meet.example.com/fictional",
    }
    assert len(requests) == 1
    request = requests[0]
    assert request.method == "GET"
    assert b"/calendars/a%2Fb/events/instance%2F%3F1?" in request.url.raw_path
    assert request.headers["Authorization"] == "Bearer existing"
    assert "organizer(displayName,email)" in request.url.params["fields"]
    assert "recurringEventId" in request.url.params["fields"].split(",")
    assert "attachments" not in request.url.params["fields"]


@pytest.mark.parametrize("basic", [False, True])
async def test_event_details_respect_existing_graph_grant(basic: bool) -> None:
    requests = []

    def handle(request):
        requests.append(request)
        fields = request.url.params["$select"].split(",")
        if basic and "body" in fields:
            return httpx2.Response(403, json={"error": {"code": "ErrorAccessDenied"}})
        return httpx2.Response(
            200,
            json={
                "id": "meeting",
                "subject": "New slot",
                "type": "singleInstance",
                "organizer": {"emailAddress": {"name": "Sam Rivera"}},
                "start": {"dateTime": "2026-12-06T10:15:00", "timeZone": "UTC"},
                "end": {"dateTime": "2026-12-06T11:00:00", "timeZone": "UTC"},
                "attendees": [{"emailAddress": {"name": f"Person {i}"}} for i in range(52)],
                "location": {"displayName": "Studio 3"},
                "body": {
                    "contentType": "html",
                    "content": "<p>Meet at noon</p><script>hidden()</script>",
                },
                "webLink": "https://outlook.live.com/calendar/item/fictional",
                "onlineMeeting": {"joinUrl": "https://teams.microsoft.com/fictional"},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        result = await CalendarClient(config("outlook"), http).event_details(
            "existing", "c", "meeting"
        )
    assert len(requests) == (2 if basic else 1)
    assert result == {
        "title": "New slot",
        "needs_detail_consent": basic,
        "start": "2026-12-06T10:15:00+00:00",
        "end": "2026-12-06T11:00:00+00:00",
        "all_day": False,
        "is_recurring": False,
        "attendees": [f"Person {i}" for i in range(50)],
        "description": None if basic else "Meet at noon",
        "location": "Studio 3",
        "organizer": "Sam Rivera",
        "provider_url": "https://outlook.live.com/calendar/item/fictional",
        "meeting_url": "https://teams.microsoft.com/fictional",
    }
    assert all(request.url.path == "/v1.0/me/calendars/c/events/meeting" for request in requests)
    assert all(request.headers["Authorization"] == "Bearer existing" for request in requests)
    assert 'outlook.body-content-type="html"' in requests[0].headers["Prefer"]
    assert "onlineMeetingUrl" in requests[0].url.params["$select"].split(",")
    assert all(
        {"type", "seriesMasterId"} <= set(r.url.params["$select"].split(",")) for r in requests
    )
    assert all("attachments" not in request.url.params["$select"] for request in requests)
    if basic:
        assert "body" not in requests[-1].url.params["$select"].split(",")


@pytest.mark.parametrize("cancelled", [False, True])
async def test_graph_all_day_exception_details_read_current_source_dates_and_organizer(
    cancelled: bool,
) -> None:
    requests = []
    occurrence = "a/moved-instance"
    zone = "Tokyo Standard Time"

    def handle(request):
        requests.append(request)
        if request.headers["Prefer"] == f'outlook.timezone="{zone}"':
            return httpx2.Response(
                200,
                json={
                    "id": occurrence,
                    "isAllDay": True,
                    "isCancelled": cancelled,
                    "originalStartTimeZone": zone,
                    "start": {"dateTime": "2026-12-09T00:00:00", "timeZone": zone},
                    "end": {"dateTime": "2026-12-11T00:00:00", "timeZone": zone},
                },
            )
        return httpx2.Response(
            200,
            json={
                "id": occurrence,
                "seriesMasterId": "series-only",
                "type": "exception",
                "subject": "Rescheduled offsite",
                "location": {"displayName": "https://meet.google.com/abc-defg-hij"},
                "isAllDay": True,
                "originalStartTimeZone": zone,
                "organizer": {"emailAddress": {"name": " ", "address": "organizer@example.test"}},
                "start": {"dateTime": "2026-12-08T15:00:00", "timeZone": "UTC"},
                "end": {"dateTime": "2026-12-10T15:00:00", "timeZone": "UTC"},
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        client = CalendarClient(config("outlook"), http)
        if cancelled:
            with pytest.raises(CalendarError) as failure:
                await client.event_details("granted", "shared", occurrence)
            assert failure.value.status == 404
        else:
            result = await client.event_details("granted", "shared", occurrence)
            assert result["title"] == "Rescheduled offsite"
            assert result["is_recurring"] is True
            assert result["organizer"] == "organizer@example.test"
            assert result["all_day"] is True
            assert (result["start"], result["end"]) == ("2026-12-09", "2026-12-11")
    assert len(requests) == 2
    assert all(r.url.host == "graph.microsoft.com" for r in requests)
    assert all(b"/calendars/shared/events/a%2Fmoved-instance?" in r.url.raw_path for r in requests)
    assert "body" not in requests[1].url.params["$select"].split(",")


@pytest.mark.parametrize(
    ("provider", "metadata", "expected"),
    [
        ("google", {"recurringEventId": "parent"}, True),
        ("google", {}, False),
        ("google", {"visibility": "private"}, None),
        ("outlook", {"type": "occurrence"}, True),
        ("outlook", {"seriesMasterId": "parent"}, True),
        ("outlook", {}, None),
    ],
)
async def test_recurrence_uses_occurrence_metadata_without_body_access(
    provider: Provider, metadata: dict[str, str], expected: bool | None
) -> None:
    def handle(request):
        assert request.method == "GET"
        if provider == "outlook":
            assert "body" not in request.url.params["$select"].split(",")
        return httpx2.Response(200, json={"id": "item", **metadata})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        details = await CalendarClient(config(provider), http).event_details(
            "grant", "cal", "item", event_details_granted=False
        )
    assert details["is_recurring"] is expected


@pytest.mark.parametrize(
    ("provider", "metadata", "expected"),
    [
        (
            "google",
            {"recurringEventId": "series", "originalStartTime": {"date": "2026-12-02"}},
            "2026-12-02T00:00:00+00:00",
        ),
        (
            "outlook",
            {"seriesMasterId": "series", "originalStart": "2026-12-02T11:30:00-06:00"},
            "2026-12-02T17:30:00+00:00",
        ),
    ],
)
async def test_original_position_uses_only_recurrence_metadata(
    provider: Provider, metadata, expected
):
    def handle(request):
        assert request.method == "GET"
        assert b"/calendars/calendar%2Fone/events/item%2Fone?" in request.url.raw_path
        assert request.headers["Authorization"] == "Bearer grant"
        if provider == "google":
            assert set(request.url.params["fields"].split(",")) == {
                "id",
                "status",
                "recurringEventId",
                "originalStartTime",
            }
        else:
            assert set(request.url.params["$select"].split(",")) == {
                "id",
                "isCancelled",
                "seriesMasterId",
                "originalStart",
            }
        return httpx2.Response(200, json={"id": "item/one", **metadata})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        position = await CalendarClient(config(provider), http).occurrence_series_position(
            "grant", "calendar/one", "item/one"
        )
    assert position == ("series", expected)


@pytest.mark.parametrize(
    ("provider", "metadata", "status"),
    [
        ("google", {"status": "cancelled"}, 404),
        ("outlook", {"isCancelled": True}, 404),
        ("google", {"id": "replacement"}, 404),
        ("outlook", {"originalStart": "2026-12-02T17:30:00Z"}, 409),
        ("google", {"recurringEventId": "series"}, 409),
        ("outlook", {"seriesMasterId": "series", "originalStart": "bad date"}, 409),
    ],
)
async def test_unknown_original_position_does_not_substitute_a_moved_start(
    provider: Provider, metadata, status
):
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda request: httpx2.Response(
                200,
                json={
                    "id": "item",
                    "start": {"dateTime": "2026-12-02T22:00:00Z"},
                    **metadata,
                },
            )
        )
    ) as http:
        with pytest.raises(CalendarError) as failure:
            await CalendarClient(config(provider), http).occurrence_series_position(
                "grant", "cal", "item"
            )
    assert failure.value.status == status


@pytest.mark.parametrize(
    ("provider", "field", "value", "expected"),
    [
        (
            "google",
            "location",
            "Room 2 or (https://us02web.zoom.us/j/123456789?pwd=a%2Bb).",
            "https://us02web.zoom.us/j/123456789?pwd=a%2Bb",
        ),
        (
            "outlook",
            "location",
            {"displayName": "Online", "locationUri": "https://teams.live.com/meet/98765?p=code"},
            "https://teams.live.com/meet/98765?p=code",
        ),
        (
            "outlook",
            "onlineMeetingUrl",
            "https://legacy.example.test/room/abc",
            "https://legacy.example.test/room/abc",
        ),
        (
            "google",
            "description",
            '<a href="https://docs.google.com/document/d/notes">Agenda</a>'
            '<a href="https://www.google.com/url?q=https%3A%2F%2Fmeet.google.com'
            '%2Fabc-defg-hij%3Fauthuser%3D1&amp;sa=D"><b>Join now</b></a>',
            "https://meet.google.com/abc-defg-hij?authuser=1",
        ),
        (
            "outlook",
            "body",
            {
                "contentType": "html",
                "content": '<a href="https://nam10.safelinks.protection.outlook.com/?url='
                + quote(
                    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7B%7D",
                    safe="",
                )
                + '&amp;data=value">Join the meeting</a>',
            },
            "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7B%7D",
        ),
        (
            "outlook",
            "body",
            {
                "contentType": "text",
                "content": "Notes https://docs.example.test/meeting\nJoin https://tenant.webex.com/tenant/j.php?MTID=m123",
            },
            "https://tenant.webex.com/tenant/j.php?MTID=m123",
        ),
    ],
)
async def test_invitation_detail_recovers_the_join_link(provider, field, value, expected):
    def handle(req):
        return httpx2.Response(200, json={"id": "occurrence", field: value})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        detail = await CalendarClient(config(provider), http).event_details(
            "grant", "cal", "occurrence"
        )
    assert detail["meeting_url"] == expected


async def test_invitation_prefers_provider_join_then_location_and_ignores_unrelated_links():
    official = "https://video.example.test/room"
    location = "https://tenant.zoom.us/j/123456789"
    other = "https://meet.google.com/abc-defg-hij"
    rows = [
        {"hangoutLink": official, "location": location, "description": other},
        {"location": location, "description": other},
        {
            "onlineMeeting": {"joinUrl": official},
            "onlineMeetingUrl": "https://legacy.example.test/join",
            "body": {"contentType": "text", "content": other},
        },
        {
            "location": "https://meet.google.com.attacker.example/abc-defg-hij",
            "description": "<script>https://meet.google.com/abc-defg-hij</script>"
            '<a href="https://docs.google.com/document/d/brief">Join meeting</a>'
            '<a href="https://tenant.zoom.us/rec/share/123">Recording</a>'
            '<a href="https://www.google.com/url?q=https%3A%2F%2Fmaps.google.com%2F">Map</a>'
            '<a href="https://bad@teams.microsoft.com/meet/123">Join</a>'
            '<a href="http://meet.google.com/abc-defg-hij">Insecure link</a>',
            "attachments": [{"fileUrl": other}],
        },
    ]

    def handle(req):
        return httpx2.Response(200, json={"id": "same", **rows.pop(0)})

    cases: list[tuple[Provider, str | None]] = [
        ("google", official),
        ("google", location),
        ("outlook", official),
        ("google", None),
    ]
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        for provider, expected in cases:
            result = await CalendarClient(config(provider), http).event_details(
                "grant", "cal", "same"
            )
            assert result["meeting_url"] == expected


@pytest.mark.parametrize("provider", ["google", "outlook"])
async def test_event_details_preserve_original_links_behind_invitation_labels(provider: Provider):
    safe = (
        "https://nam01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.org%2Fjoin&data="
        + "a" * 1600
        + "%2B%3D#room"
    )
    body = (
        '<p>Read <a href="http://docs.example.test/a?one=1&amp;two=2"><b>the brief</b></a>'
        " then visit www.example.test/a_(b)."
        '<a href="javascript:ignore"> https://unlinked.example.test/</a>'
        "<script>https://hidden.example.test/</script></p>"
    )
    row = (
        {"description": body, "location": safe}
        if provider == "google"
        else {"body": {"contentType": "html", "content": body}, "location": {"displayName": safe}}
    )
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json={"id": "event", **row}))
    ) as http:
        details = await CalendarClient(config(provider), http).event_details(
            "grant", "cal", "event"
        )
    assert (
        details["description"]
        == "Read the brief then visit www.example.test/a_(b). https://unlinked.example.test/"
    )
    runs = cast(list[InvitationRun], details["description_runs"])
    assert "".join(run["text"] for run in runs) == details["description"]
    assert [(run["text"], run["href"]) for run in runs if "href" in run] == [
        ("the brief", "http://docs.example.test/a?one=1&two=2"),
        ("www.example.test/a_(b)", "https://www.example.test/a_(b)"),
    ]
    assert details["location"] == safe[:500]
    assert details["location_runs"] == [{"text": safe[:500], "href": safe}]


@pytest.mark.parametrize("provider", ["google", "outlook"])
async def test_invitation_details_retain_lines_paragraphs_and_link_order(provider: Provider):
    brief = "https://docs.example.test/brief"
    room = "https://rooms.example.test/join"
    row = (
        {
            "description": (
                f'<p>Prepare<br/><a href="{brief}">Brief</a></p>'
                f'<p>Then join<br/><a href="{room}">Room</a></p>'
            )
        }
        if provider == "google"
        else {
            "body": {
                "contentType": "text",
                "content": f"Prepare\r\n{brief}\r\n\r\n\r\nThen join\r\n{room}",
            }
        }
    )
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json={"id": "item", **row}))
    ) as http:
        detail = await CalendarClient(config(provider), http).event_details(
            "grant", "calendar", "item"
        )
    first, second = ("Brief", "Room") if provider == "google" else (brief, room)
    assert detail["description"] == f"Prepare\n{first}\n\nThen join\n{second}"
    runs = cast(list[InvitationRun], detail["description_runs"])
    assert "".join(run["text"] for run in runs) == detail["description"]
    assert [(run["text"], run["href"]) for run in runs if "href" in run] == [
        (first, brief),
        (second, room),
    ]


async def test_invitation_paragraph_truncation_keeps_exact_links_and_output_limit():
    target = "https://docs.example.test/plan"
    row = {"id": "item", "description": "a" * 7995 + f'<br><br><a href="{target}">Planning</a>'}
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json=row))
    ) as http:
        detail = await CalendarClient(config(), http).event_details("grant", "calendar", "item")
    assert detail["description"] == "a" * 7995 + "\n\nPla"
    runs = cast(list[InvitationRun], detail["description_runs"])
    assert "".join(run["text"] for run in runs) == detail["description"]
    assert runs[-1] == {"text": "Pla", "href": target}


@pytest.mark.parametrize(
    "value",
    ["https://links.example.test/" + "a" * 66000, "https://links.example.test/" + "é" * 33000],
    ids=["incomplete-input", "over-byte-limit"],
)
async def test_clipped_or_oversized_location_never_links_a_partial_destination(value):
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(
            lambda _: httpx2.Response(200, json={"id": "event", "location": value})
        )
    ) as http:
        details = await CalendarClient(config(), http).event_details("grant", "cal", "event")
    assert details["location"] == value[:500]
    assert details["location_runs"] == [{"text": value[:500]}]


async def test_named_outlook_venue_preserves_the_web_address_and_ignores_embedded_url_substrings():
    address = "https://maps.example.test/venue?room=A%2FB"
    content = "Write ops@www.example.test or read http://valid.example.test. Custom protocol x:https://inert.example.test."
    row = {
        "id": "event",
        "location": {"displayName": "Studio A", "locationUri": address},
        "body": {"contentType": "text", "content": content},
    }
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json=row))
    ) as http:
        details = await CalendarClient(config("outlook"), http).event_details(
            "grant", "cal", "event"
        )
    assert details["location_runs"] == [{"text": "Studio A", "href": address}]
    assert details["description"] == content
    runs = cast(list[InvitationRun], details["description_runs"])
    assert [run["href"] for run in runs if "href" in run] == ["http://valid.example.test"]


async def test_detail_projection_rejects_unavailable_occurrences_and_unsafe_links() -> None:
    responses = [
        {"id": "x", "status": "cancelled"},
        {"id": "different"},
        {"id": "x", "attendees": [{"self": True, "responseStatus": "declined"}]},
        {
            "id": "x",
            "description": "s" * 9000,
            "organizer": {"email": "organizer@example.test"},
            "htmlLink": "https://calendar.google.com.attacker.example/event",
            "hangoutLink": "https://account:secret@meeting.example/x",
        },
    ]

    def handle(request):
        return httpx2.Response(200, json=responses.pop(0))

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        client = CalendarClient(config(), http)
        for _ in range(3):
            with pytest.raises(CalendarError) as failure:
                await client.event_details("grant", "cal", "x")
            assert failure.value.status == 404
        details = await client.event_details("grant", "cal", "x")
    assert details == {
        "description": "s" * 8000,
        "needs_detail_consent": False,
        "location": None,
        "organizer": "organizer@example.test",
        "provider_url": None,
        "meeting_url": None,
        "title": None,
        "start": None,
        "end": None,
        "all_day": None,
        "is_recurring": False,
        "attendees": [],
    }


@pytest.mark.parametrize(
    ("grant", "body", "expected"),
    [
        (False, {"content": ""}, True),
        (None, None, True),
        (None, {"content": "", "contentType": "text"}, False),
        (None, {"content": "Agenda"}, False),
        (True, None, False),
    ],
)
async def test_outlook_invitation_consent_uses_actual_grant_and_body(grant, body, expected):
    def handle(req):
        assert ("body" in req.url.params["$select"].split(",")) == (grant is not False)
        return httpx2.Response(200, json={"id": "item", **({"body": body} if body else {})})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        detail = await CalendarClient(config("outlook"), http).event_details(
            "grant", "cal", "item", event_details_granted=grant
        )
    assert detail["needs_detail_consent"] is expected


async def test_graph_nextlink_cannot_exfiltrate_tokens() -> None:
    calls = []

    def handle(request):
        calls.append(request)
        return httpx2.Response(
            200, json={"value": [], "@odata.nextLink": "https://evil.example/steal"}
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        with pytest.raises(CalendarError, match="unsafe"):
            await CalendarClient(config("outlook"), http).calendars("secret-token")
    assert len(calls) == 1


async def test_pagination_is_bounded_instead_of_silently_truncated() -> None:
    calls = []

    def handle(request):
        calls.append(request)
        return httpx2.Response(200, json={"items": [], "nextPageToken": "again"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        with pytest.raises(CalendarError, match="limit"):
            await CalendarClient(config(), http).calendars("access")
    assert len(calls) == 5


async def test_offline_and_outlook_disconnect_are_honest() -> None:
    def offline(request):
        raise httpx2.ConnectError("private provider detail", request=request)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(offline)) as http:
        with pytest.raises(CalendarError, match="cached"):
            await CalendarClient(config(), http).calendars("access")
        assert not await CalendarClient(config(), http).revoke("refresh")
        assert not await CalendarClient(config("outlook"), http).revoke("refresh")


async def test_graph_utc_response_without_tzdata_requirement() -> None:
    value = normalize_event(
        "outlook",
        {
            "id": "instance",
            "subject": "Meeting",
            "start": {"dateTime": "2026-11-01T06:15:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-11-01T06:45:00.0000000", "timeZone": "UTC"},
            "responseStatus": {"response": "accepted"},
        },
        "calendar",
    )
    assert value is not None
    assert value["start"] == "2026-11-01T06:15:00+00:00"


async def test_graph_all_day_dates_use_the_source_calendar_zone() -> None:
    seen = []

    def handle(request):
        zone = request.headers["Prefer"]
        seen.append(zone)
        if zone == 'outlook.timezone="UTC"':
            assert {"originalStart", "seriesMasterId"} <= set(
                request.url.params["$select"].split(",")
            )
        assert not {"body", "location", "onlineMeeting", "onlineMeetingUrl"} & set(
            request.url.params["$select"].split(",")
        )
        if zone == 'outlook.timezone="Tokyo Standard Time"':
            return httpx2.Response(
                200,
                json={
                    "value": [
                        {
                            "id": "day",
                            "start": {
                                "dateTime": "2026-12-05T00:00:00",
                                "timeZone": "Tokyo Standard Time",
                            },
                            "end": {
                                "dateTime": "2026-12-06T00:00:00",
                                "timeZone": "Tokyo Standard Time",
                            },
                        }
                    ]
                },
            )
        return httpx2.Response(
            200,
            json={
                "value": [
                    {
                        "id": "day",
                        "isAllDay": True,
                        "originalStartTimeZone": "Tokyo Standard Time",
                        "seriesMasterId": "series",
                        "originalStart": "2026-11-27T15:00:00Z",
                        "start": {"dateTime": "2026-12-04T15:00:00", "timeZone": "UTC"},
                        "end": {"dateTime": "2026-12-05T15:00:00", "timeZone": "UTC"},
                    }
                ]
            },
        )

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handle)) as http:
        now = datetime(2026, 12, 2, tzinfo=UTC)
        (day,) = await CalendarClient(config("outlook"), http).events(
            "token", "primary", now, now + timedelta(days=14)
        )
    assert seen == ['outlook.timezone="UTC"', 'outlook.timezone="Tokyo Standard Time"']
    assert (day["start_date"], day["end_date"]) == ("2026-12-05", "2026-12-06")
    assert day["start"] == "2026-12-04T15:00:00+00:00"
    assert day["series_start"] == "2026-11-27T15:00:00+00:00"


@pytest.mark.parametrize(
    ("stage", "status", "body", "expected_status", "message", "code"),
    [
        (
            "code",
            401,
            {"error": "invalid_client", "error_codes": [7000215]},
            503,
            "app administrator",
            "invalid_client",
        ),
        ("code", 400, {"error": "invalid_grant"}, 409, "Start a new", "invalid_grant"),
        (
            "list",
            403,
            {"error": {"code": "ErrorAccessDenied"}},
            403,
            "Microsoft denied",
            "ErrorAccessDenied",
        ),
        (
            "list",
            401,
            {"error": {"code": "MailboxNotEnabledForRESTAPI"}},
            409,
            "Outlook mailbox",
            "MailboxNotEnabledForRESTAPI",
        ),
        (
            "list",
            401,
            {"error": {"code": "private-token-value"}},
            409,
            "could not authenticate",
            "unknown",
        ),
    ],
)
async def test_outlook_failures_log_only_bounded_diagnostics(
    stage, status, body, expected_status, message, code, caplog
) -> None:
    body["error_description"] = "private-provider-description"
    response = httpx2.Response(
        status,
        json=body,
        headers={"WWW-Authenticate": 'Bearer realm="private-realm", error="invalid_token"'},
    )
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(lambda request: response)) as http:
        client = CalendarClient(config("outlook"), http)
        call = (
            client.tokens(code="private-auth-code", verifier="private-verifier")
            if stage == "code"
            else client.calendars("private-access")
        )
        with pytest.raises(CalendarError, match=message) as failure:
            await call
    assert failure.value.status == expected_status
    lines = [
        record.getMessage() for record in caplog.records if record.name == "copilot_core.calendars"
    ]
    (line,) = lines
    assert "private-" not in line
    assert "http" + "s://" not in line
    assert f"http={status}" in line
    assert f"code={code}" in line
    assert ("stage=code_exchange" if stage == "code" else "stage=calendar_list") in line
    assert "challenge=invalid_token" in line
    if code == "invalid_client":
        assert "aadsts=7000215" in line
        assert not failure.value.reauthorize


async def test_outlook_refresh_retains_original_scope() -> None:
    def token(request):
        fields = parse_qs(request.content.decode())
        assert fields["grant_type"] == ["refresh_token"]
        assert "scope" not in fields
        return httpx2.Response(200, json={"access_token": "refreshed-token"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(token)) as http:
        result = await CalendarClient(config("outlook"), http).tokens(refresh_token="refresh")
    assert result["access_token"] == "refreshed-token"


@pytest.mark.parametrize(
    ("response_scope", "shared", "details"),
    [
        ("Calendars.ReadBasic", False, False),
        ("Calendars.Read", False, True),
        ("https://graph.microsoft.com/Calendars.Read.Shared", True, True),
        ("Calendars.ReadWrite.Shared", True, True),
        (None, True, True),
    ],
)
async def test_outlook_shared_consent_checks_returned_scope(response_scope, shared, details):
    cfg = config("outlook")
    request_scopes = parse_qs(
        urlsplit(authorization_url(cfg, "state", "verifier", shared_calendars=True)).query
    )
    assert request_scopes["prompt"] == ["consent"]
    assert set(request_scopes["scope"][0].split()) == {
        "https://graph.microsoft.com/Calendars.Read.Shared",
        "https://graph.microsoft.com/Calendars.Read",
        "offline_access",
    }
    assert not any(scope.endswith(".Shared") for scope in cfg.requested_scopes())

    def exchange(request):
        assert parse_qs(request.content.decode())["scope"] == request_scopes["scope"]
        body = {"access_token": "access", "refresh_token": "refresh"}
        if response_scope is not None:
            body["scope"] = response_scope
        return httpx2.Response(200, json=body)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(exchange)) as http:
        tokens = await CalendarClient(cfg, http).tokens(
            code="code", verifier="verifier", shared_calendars=True
        )
    assert tokens["shared_calendars_granted"] is shared
    assert tokens["event_details_granted"] is details


@pytest.mark.parametrize(
    ("stage", "status", "code", "challenge", "denied"),
    [
        ("events", 403, "ErrorAccessDenied", "", True),
        ("events", 403, "Authorization_RequestDenied", "", True),
        ("events", 403, "", "insufficient_scope", True),
        ("events", 403, "ErrorAccessDenied", "insufficient_claims", False),
        ("events", 403, "ErrorAccessDenied", "invalid_token", False),
        ("events", 403, "InvalidAuthenticationToken", "", False),
        ("events", 403, "MailboxNotEnabledForRESTAPI", "", False),
        ("events", 401, "ErrorAccessDenied", "", False),
        ("events", 500, "ErrorAccessDenied", "", False),
        ("list", 403, "ErrorAccessDenied", "", False),
    ],
)
async def test_shared_event_read_denial_excludes_other_graph_failures(
    stage, status, code, challenge, denied
):
    response = httpx2.Response(
        status,
        json={"error": {"code": code}},
        headers={"WWW-Authenticate": f'Bearer error="{challenge}"'} if challenge else {},
    )
    now = datetime.now(UTC)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(lambda _: response)) as http:
        client = CalendarClient(config("outlook"), http)
        call = (
            client.calendars("token")
            if stage == "list"
            else client.events("token", "calendar", now, now + timedelta(days=1))
        )
        with pytest.raises(CalendarError) as failure:
            await call
    assert failure.value.event_access_denied is denied


async def test_outlook_calendar_ownership_uses_default_mailbox_owner():
    rows = [
        {"id": "team", "owner": {"address": "team@example.test"}},
        {"id": "own", "owner": {"address": "mE@example.test"}},
        {"id": "unknown"},
        {"id": "main", "owner": {"address": "Me@example.test"}, "isDefaultCalendar": True},
    ]
    response = httpx2.Response(200, json={"value": rows})
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(lambda _: response)) as http:
        items = await CalendarClient(config("outlook"), http).calendars("token")
    assert [c.get("is_shared") for c in items] == [True, False, None, False]
    assert [c.get("account_label") for c in items] == [None, None, None, "Me@example.test"]


@pytest.mark.parametrize(
    ("http_status", "legacy_reason", "detail_reason", "challenge", "expected"),
    [
        (404, "notFound", None, None, (404, True, False, False)),
        (404, None, None, None, (404, True, False, False)),
        (403, "forbidden", None, None, (403, True, False, False)),
        (403, "userRateLimitExceeded", None, None, (429, False, True, False)),
        (403, "rateLimitExceeded", None, None, (429, False, True, False)),
        (403, "quotaExceeded", None, None, (429, False, True, False)),
        (403, "dailyLimitExceeded", None, None, (429, False, True, False)),
        (429, "rateLimitExceeded", None, None, (429, False, True, False)),
        (401, "authError", None, "invalid_token", (409, False, False, True)),
        (403, "insufficientPermissions", None, None, (409, False, False, True)),
        (403, "forbidden", "ACCESS_TOKEN_SCOPE_INSUFFICIENT", None, (409, False, False, True)),
        (403, "forbidden", None, "insufficient_scope", (409, False, False, True)),
        (403, "forbidden", None, "invalid_token", (409, False, False, True)),
        (403, "forbidden", "RATE_LIMIT_EXCEEDED", None, (429, False, True, False)),
    ],
)
async def test_google_event_list_distinguishes_lost_calendar_from_quota_and_oauth(
    http_status, legacy_reason, detail_reason, challenge, expected
):
    body = {"code": http_status, "message": "private-provider-text"}
    if legacy_reason:
        body["errors"] = [{"domain": "global", "reason": legacy_reason}]
    if detail_reason:
        body["details"] = [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": detail_reason}
        ]
    response = httpx2.Response(
        http_status,
        json={"error": body},
        headers={"WWW-Authenticate": f'Bearer error="{challenge}"'} if challenge else {},
    )
    now = datetime.now(UTC)
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(lambda _: response)) as http:
        with pytest.raises(CalendarError) as failure:
            await CalendarClient(config("google"), http).events(
                "private-token", "private-calendar", now, now + timedelta(days=1)
            )
    error = failure.value
    assert (error.status, error.event_access_denied, error.temporary, error.reauthorize) == expected
    assert "private" not in str(error)


async def test_google_calendar_list_error_does_not_invalidate_a_single_folder():
    response = httpx2.Response(403, json={"error": {"errors": [{"reason": "forbidden"}]}})
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(lambda _: response)) as http:
        with pytest.raises(CalendarError) as failure:
            await CalendarClient(config("google"), http).calendars("token")
    assert failure.value.reauthorize
    assert not failure.value.event_access_denied
