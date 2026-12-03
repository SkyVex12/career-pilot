"""Read-only Google/Outlook calendar adapters; no background jobs or session creation."""

import base64
import hashlib
import logging
import math
import os
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime, time
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from itertools import groupby
from typing import Any, Literal, NotRequired, TypedDict, cast
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx2

Provider = Literal["google", "outlook"]
Stage = Literal["code_exchange", "token_refresh", "calendar_list", "event_list", "event_detail"]
log = logging.getLogger(__name__)
_MAILBOX_ERRORS = {
    "MailboxNotEnabledForRESTAPI",
    "MailboxNotSupportedForRESTAPI",
    "ErrorMailboxNotFound",
    "ErrorNonExistentMailbox",
}
_SETUP_ERRORS = {"invalid_client", "unauthorized_client", "invalid_scope"}
_SETUP_CODES = {50011, 700016, 7000215, 7000218, 7000222, 700025, 70011}
_EVENT_ACCESS_ERRORS = {
    "ErrorAccessDenied",
    "AccessDenied",
    "accessDenied",
    "Authorization_RequestDenied",
    "access_denied",
    "insufficient_scope",
}
_PROVIDER_CODES = (
    _EVENT_ACCESS_ERRORS
    | _MAILBOX_ERRORS
    | _SETUP_ERRORS
    | {
        "invalid_grant",
        "InvalidAuthenticationToken",
        "insufficient_claims",
        "invalid_token",
        "interaction_required",
        "consent_required",
        "ErrorInvalidUser",
        "ErrorInvalidToken",
        "AuthenticationError",
        "InvalidToken",
        "InvalidUser",
    }
)
LEGACY_REVOKED = "Calendar permission expired or was revoked; reconnect"
OUTLOOK_READ_RETRY = (
    "Microsoft couldn't open the calendar with basic access. "
    "Reconnect in CoRuby to allow read-only calendar access."
)
OUTLOOK_READ_DENIED = (
    "Microsoft still couldn't open this calendar. Open Outlook on the web "
    "to check the selected account's calendar."
)

GOOGLE_SCOPES = (
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    "https://www.googleapis.com/auth/calendar.events.readonly",
)
GOOGLE_FILES_SCOPE = "https://www.googleapis.com/auth/drive.readonly"
OUTLOOK_SCOPES = ("https://graph.microsoft.com/Calendars.ReadBasic", "offline_access")
OUTLOOK_READ_SCOPES = ("https://graph.microsoft.com/Calendars.Read", "offline_access")
OUTLOOK_SHARED_SCOPES = (*OUTLOOK_READ_SCOPES, "https://graph.microsoft.com/Calendars.Read.Shared")
MAX_PAGES = 5
MAX_EVENTS = 2000


class CalendarError(Exception):
    def __init__(
        self,
        message: str,
        *,
        reauthorize: bool = False,
        status: int = 502,
        temporary: bool = False,
        calendar_list_denied: bool = False,
        event_access_denied: bool = False,
    ) -> None:
        super().__init__(message)
        self.calendar_list_denied = calendar_list_denied
        self.event_access_denied = event_access_denied
        self.temporary = temporary
        self.reauthorize = reauthorize
        self.status = status
        self.retry_after: int | None = None


@dataclass(frozen=True)
class ProviderConfig:
    provider: Provider
    client_id: str
    client_secret: str = field(repr=False)
    redirect_uri: str
    tenant: str = "common"

    def __post_init__(self) -> None:
        target = urlsplit(self.redirect_uri)
        if target.scheme != "https" and not (
            target.scheme == "http" and target.hostname in ("localhost", "127.0.0.1")
        ):
            raise ValueError("Calendar redirect URI must use HTTPS (or localhost for development)")
        if target.username or target.password or target.fragment or target.query:
            raise ValueError(
                "Calendar redirect URI must not contain credentials, query or fragment"
            )
        if not target.hostname or not re.fullmatch(r"[A-Za-z0-9.-]{1,128}", self.tenant):
            raise ValueError("Invalid calendar OAuth configuration")

    @property
    def authorize_endpoint(self) -> str:
        return (
            "https://accounts.google.com/o/oauth2/v2/auth"
            if self.provider == "google"
            else f"https://login.microsoftonline.com/{self.tenant}/oauth2/v2.0/authorize"
        )

    @property
    def token_endpoint(self) -> str:
        return (
            "https://oauth2.googleapis.com/token"
            if self.provider == "google"
            else f"https://login.microsoftonline.com/{self.tenant}/oauth2/v2.0/token"
        )

    @property
    def scopes(self) -> tuple[str, ...]:
        return self.requested_scopes()

    def requested_scopes(
        self,
        outlook_read: bool = False,
        shared_calendars: bool = False,
        *,
        event_files: bool = False,
    ) -> tuple[str, ...]:
        if self.provider == "google":
            return GOOGLE_SCOPES + ((GOOGLE_FILES_SCOPE,) if event_files else ())
        if shared_calendars:
            return OUTLOOK_SHARED_SCOPES
        return OUTLOOK_READ_SCOPES if outlook_read or event_files else OUTLOOK_SCOPES


def configured(provider: Provider) -> ProviderConfig | None:
    prefix = f"COPILOT_CALENDAR_{provider.upper()}_"
    values = [
        os.environ.get(prefix + name, "").strip()
        for name in ("CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI")
    ]
    if not all(values):
        return None
    try:
        return ProviderConfig(provider, *values, tenant=os.environ.get(prefix + "TENANT", "common"))
    except ValueError:
        return None


def authorization_url(
    config: ProviderConfig,
    state: str,
    verifier: str,
    *,
    choose_account: bool = False,
    outlook_read: bool = False,
    shared_calendars: bool = False,
    event_files: bool = False,
) -> str:
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=")
    query = {
        "client_id": config.client_id,
        "redirect_uri": config.redirect_uri,
        "response_type": "code",
        "scope": " ".join(
            config.requested_scopes(outlook_read, shared_calendars, event_files=event_files)
        ),
        "state": state,
        "code_challenge": challenge.decode(),
        "code_challenge_method": "S256",
    }
    if config.provider == "google":
        query.update(
            access_type="offline", prompt="select_account consent" if choose_account else "consent"
        )
    else:
        query.update(
            response_mode="query",
            prompt="consent"
            if outlook_read or shared_calendars or event_files
            else "select_account",
        )
    return config.authorize_endpoint + "?" + urlencode(query)


def state_key(state: str) -> str:
    return "calendar:oauth:" + hashlib.sha256(state.encode()).hexdigest()


def _timestamp(value: dict[str, Any], *, outlook: bool = False) -> str:
    raw = value.get("dateTime") or value.get("date")
    if not isinstance(raw, str):
        raise ValueError("Event time missing")
    parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        if value.get("dateTime") and not value.get("timeZone"):
            raise ValueError("Event timezone missing")
        zone = str(value.get("timeZone") or "UTC")
        # Graph is explicitly requested in UTC; do not guess Windows timezone names.
        if outlook and zone not in ("UTC", "Etc/UTC"):
            raise ValueError("Provider did not honor requested UTC timezone")
        try:
            parsed = parsed.replace(tzinfo=UTC if zone in ("UTC", "Etc/UTC") else ZoneInfo(zone))
        except ZoneInfoNotFoundError as error:
            raise ValueError("Event timezone unavailable") from error
    return parsed.astimezone(UTC).isoformat()


def unavailable_event(provider: Provider, event: dict[str, Any]) -> bool:
    if event.get("status") == "cancelled" or event.get("isCancelled") or "@removed" in event:
        return True
    return (
        any(
            cast(dict[str, Any], item).get("self")
            and cast(dict[str, Any], item).get("responseStatus") == "declined"
            for item in event.get("attendees", [])
            if isinstance(item, dict)
        )
        if provider == "google"
        else event.get("responseStatus", {}).get("response") == "declined"
    )


def _original_series_start(provider: Provider, event: dict[str, Any]) -> str | None:
    original = (
        provider_object(event.get("originalStartTime"))
        if provider == "google"
        else {"dateTime": event.get("originalStart")}
    )
    try:
        return _timestamp(original)
    except ValueError:
        return None


def normalize_event(
    provider: Provider, event: dict[str, Any], calendar_id: str
) -> dict[str, Any] | None:
    """Provider-expanded recurrence instances; cancelled/deleted rows never survive snapshots."""
    if unavailable_event(provider, event):
        return None
    start = event.get("start")
    end = event.get("end")
    if not isinstance(start, dict) or not isinstance(end, dict):
        raise CalendarError("Calendar returned an event without a valid time")
    start_time, end_time = cast(dict[str, Any], start), cast(dict[str, Any], end)
    try:
        starts_at = _timestamp(start_time, outlook=provider == "outlook")
        ends_at = _timestamp(end_time, outlook=provider == "outlook")
        if datetime.fromisoformat(ends_at) <= datetime.fromisoformat(starts_at):
            raise ValueError("End precedes start")
    except ValueError as error:
        raise CalendarError("Calendar returned an invalid event timezone or interval") from error
    event_id = event.get("id")
    if not isinstance(event_id, str) or not event_id:
        raise CalendarError("Calendar returned an event without identity")
    result = {
        "calendar_id": calendar_id,
        "instance_id": event_id,
        "title": str(event.get("summary" if provider == "google" else "subject") or "Meeting")[
            :500
        ],
        "start": starts_at,
        "end": ends_at,
        "all_day": bool(start_time.get("date") or event.get("isAllDay")),
        "series_id": event.get("recurringEventId" if provider == "google" else "seriesMasterId"),
    }
    if result["all_day"]:
        # Calendar dates are local to the source. The UTC instants above are also
        # retained for existing cached-event consumers.
        result["start_date"] = str(start_time.get("date") or start_time["dateTime"])[:10]
        result["end_date"] = str(end_time.get("date") or end_time["dateTime"])[:10]
    if result["series_id"] and (original := _original_series_start(provider, event)):
        result["series_start"] = original
    version = event.get("etag" if provider == "google" else "changeKey")
    if isinstance(version, str) and 0 < len(version) <= 1024:
        result["source_version"] = version
    if provider == "google" and ("attachments" in event or version):
        result["has_attachments"] = bool(event.get("attachments"))
    elif provider == "outlook" and isinstance(event.get("hasAttachments"), bool):
        result["has_attachments"] = event["hasAttachments"]
    return result


def occurrence_series_start(event: dict[str, Any]) -> datetime:
    """Order moved occurrences by their original slot, falling back for older snapshots."""
    return datetime.fromisoformat(event.get("series_start") or event["start"]).astimezone(UTC)


def _google_event_list_error(
    status: int, body: dict[str, Any], challenge: str
) -> CalendarError | None:
    # Google returns calendar ACL failures and quota or OAuth failures under the same HTTP 403.
    if status == 404:
        return CalendarError(
            "Google could not find this calendar or no longer allows access to it.",
            status=404,
            event_access_denied=True,
        )
    if status != 403:
        return None
    error = provider_object(body.get("error"))
    reasons: set[str] = set()
    for key in ("errors", "details"):
        entries = error.get(key)
        if isinstance(entries, list):
            for entry in cast(list[object], entries)[:20]:
                reason = provider_object(entry).get("reason")
                if isinstance(reason, str):
                    reasons.add(reason)
    if challenge == "invalid_token" or "authError" in reasons:
        return CalendarError(LEGACY_REVOKED, status=409, reauthorize=True)
    if challenge == "insufficient_scope" or reasons & {
        "insufficientPermissions",
        "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    }:
        return CalendarError(
            "Google did not grant calendar read access. Reconnect this Google account.",
            status=409,
            reauthorize=True,
        )
    if error.get("status") == "RESOURCE_EXHAUSTED" or reasons & {
        "rateLimitExceeded",
        "userRateLimitExceeded",
        "quotaExceeded",
        "dailyLimitExceeded",
        "RATE_LIMIT_EXCEEDED",
        "QUOTA_EXCEEDED",
    }:
        return CalendarError(
            "Google Calendar reached its request limit. Try again later.",
            status=429,
            temporary=True,
        )
    if "forbidden" in reasons:
        return CalendarError(
            "Google denied access to this calendar. Check its sharing settings in Google Calendar.",
            status=403,
            event_access_denied=True,
        )
    return None


def _provider_error(provider: Provider, stage: Stage, response: httpx2.Response) -> CalendarError:
    # Provider descriptions and authentication headers may contain private data.
    try:
        payload = response.json()
    except ValueError:
        payload = None
    code = "unknown"
    aadsts = None
    body = provider_object(payload)
    if body:
        error = body.get("error")
        if isinstance(error, dict):
            error = cast(dict[str, Any], error).get("code")
        if isinstance(error, str) and error in _PROVIDER_CODES:
            code = error
        numbers = body.get("error_codes")
        if isinstance(numbers, list):
            aadsts = next(
                (
                    n
                    for n in cast(list[Any], numbers)[:5]
                    if type(n) is int and 1000 <= n <= 99999999
                ),
                None,
            )
        description = body.get("error_description")
        if aadsts is None and isinstance(description, str):
            match = re.match(r"^AADSTS([0-9]{4,8})\b", description[:24])
            if match:
                aadsts = int(match[1])
    match = re.search(
        r'(?:^Bearer\s+|,\s*)error\s*=\s*"?([A-Za-z_]+)"?(?:,|$)',
        response.headers.get("WWW-Authenticate", "")[:4096],
        re.IGNORECASE,
    )
    reason = match[1].lower() if match else ""
    if reason not in {"invalid_token", "insufficient_scope", "insufficient_claims"}:
        reason = "unknown"
    status = response.status_code
    log.warning(
        "Calendar provider failure provider=%s stage=%s http=%s code=%s aadsts=%s challenge=%s",
        provider,
        stage,
        status,
        code,
        aadsts,
        reason,
    )
    if provider == "google" and stage in ("calendar_list", "event_list", "event_detail"):
        google_error = _google_event_list_error(status, body, reason)
        if google_error is not None and (stage == "event_list" or google_error.status == 429):
            return google_error
    if stage == "event_detail" and status in (404, 410):
        return CalendarError("This event is no longer available in the calendar.", status=404)
    if stage in ("code_exchange", "token_refresh"):
        if code in _SETUP_ERRORS or aadsts in _SETUP_CODES:
            name = "Outlook" if provider == "outlook" else "Google"
            return CalendarError(
                f"CoRuby's {name} calendar sign-in needs attention from the app administrator.",
                status=503,
            )
        if stage == "code_exchange" and code == "invalid_grant":
            return CalendarError(
                "This sign-in expired or was already used. "
                "Start a new calendar connection in CoRuby.",
                status=409,
                reauthorize=True,
            )
    elif provider == "outlook":
        if code in _MAILBOX_ERRORS:
            return CalendarError(
                "Microsoft could not open an Outlook mailbox for this account. "
                "Open Outlook on the web to check that its calendar is available.",
                status=409,
            )
        if status in (401, 403):
            return CalendarError(
                "Microsoft denied access to this calendar. Check the calendar permissions "
                "for the Microsoft account you selected."
                if status == 403
                else "Microsoft could not authenticate this calendar request. "
                "Connect Outlook again in CoRuby.",
                status=403 if status == 403 else 409,
                reauthorize=True,
                calendar_list_denied=stage == "calendar_list",
                event_access_denied=(
                    stage == "event_list"
                    and status == 403
                    and reason not in {"invalid_token", "insufficient_claims"}
                    and (code in _EVENT_ACCESS_ERRORS or reason == "insufficient_scope")
                ),
            )
    if status in (401, 403) or code == "invalid_grant":
        return CalendarError(LEGACY_REVOKED, status=409, reauthorize=True)
    if status == 429:
        return CalendarError(
            "Calendar provider rate limit; try again later", status=429, temporary=True
        )
    return CalendarError(
        "Calendar provider request failed; try again later",
        temporary=status == 408 or status >= 500,
    )


class InvitationRun(TypedDict):
    text: str
    href: NotRequired[str]


_MAX_INVITATION_INPUT = 65536
_WEB_LINK = re.compile(r"""(?<![\w@./:+%?#=&-])(?:https?://|www\.)[^\s<>"'`]+""", re.I)
_LINE_BREAK = re.compile(r"\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]")


def _invitation_web_url(raw: object) -> str | None:
    if not isinstance(raw, str) or re.search(r'[\s\\\x00-\x1f\x7f-\x9f<>"]', raw):
        return None
    try:
        if len(raw.encode("utf-8")) > _MAX_INVITATION_INPUT:
            return None
        url = urlsplit(raw)
        if url.scheme not in ("http", "https") or not url.hostname or url.username is not None:
            return None
        _ = url.port  # Validate the port without rewriting the provider's URL.
    except ValueError:
        return None
    return raw


class _DescriptionText(HTMLParser):
    """Keep visible text and its source anchor together, including inline formatting."""

    _hidden = frozenset({"head", "script", "style", "template"})
    _blocks = frozenset({"div", "li", "p", "tr", "h1", "h2", "h3", "h4", "blockquote"})

    def __init__(self) -> None:
        super().__init__()
        self.parts: list[tuple[str, str | None]] = []
        self.links: list[str] = []
        self.hidden_depth = 0
        self.href: str | None = None
        self.anchor_label = ""
        self.anchor_has_text = False

    def _finish_anchor(self) -> None:
        if self.href and not self.anchor_has_text:
            self.parts.append((self.anchor_label or self.href, self.href))
        self.href = None
        self.anchor_label = ""
        self.anchor_has_text = False

    def _block_break(self, count: int = 1) -> None:
        # Adjacent closing/opening tags describe one layout boundary. A new paragraph
        # adds a blank line, while consecutive explicit <br> tags count individually.
        previous = self.parts[-1][0] if self.parts else ""
        existing = len(previous) - len(previous.rstrip("\n"))
        if existing < count:
            self.parts.append(("\n" * (count - existing), self.href))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._hidden:
            self.hidden_depth += 1
        elif not self.hidden_depth:
            if tag == "br":
                self.parts.append(("\n", self.href))
            elif tag in self._blocks:
                self._block_break(2 if tag == "p" else 1)
            elif tag == "a":
                self._finish_anchor()
                attributes = dict(attrs)
                if href := attributes.get("href"):
                    self.links.append(href)
                    # An empty string keeps an invalid anchor's visible label inert.
                    self.href = _invitation_web_url(href) or ""
                    self.anchor_label = (
                        attributes.get("aria-label") or attributes.get("title") or ""
                    )
            elif tag == "img" and self.href and (label := dict(attrs).get("alt")):
                self.handle_data(label)

    def handle_endtag(self, tag: str) -> None:
        if tag in self._hidden:
            self.hidden_depth = max(0, self.hidden_depth - 1)
        elif not self.hidden_depth:
            if tag in self._blocks:
                self._block_break()
            elif tag == "a":
                self._finish_anchor()

    def handle_data(self, data: str) -> None:
        if not self.hidden_depth:
            self.parts.append((data, self.href))
            if self.href and data.strip():
                self.anchor_has_text = True

    def close(self) -> None:
        super().close()
        self._finish_anchor()


def _strip_prose_punctuation(value: str) -> str:
    value = value.rstrip(".,;!?")
    for opening, closing in (("(", ")"), ("[", "]"), ("{", "}")):
        trailing = len(value) - len(value.rstrip(closing))
        excess = min(trailing, value.count(closing) - value.count(opening))
        if excess > 0:
            value = value[:-excess]
    return value


def _prose_href(label: str) -> str | None:
    if not label.lower().startswith("www."):
        return _invitation_web_url(label)
    address = _invitation_web_url("https://" + label)
    if address:
        hostname = urlsplit(address).hostname or ""
        if re.fullmatch(r"www\.(?:[^.\W_](?:[\w-]*[^.\W_])?\.)+[^.\W_]{2,}", hostname, re.I):
            return address
    return None


def detail_text(raw: object, *, limit: int = 500) -> str | None:
    if not isinstance(raw, str):
        return None
    lines = [" ".join(line.split()) for line in raw[:_MAX_INVITATION_INPUT].splitlines()]
    return "\n".join(line for line in lines if line)[:limit].strip() or None


def _normalized_runs(fragments: list[tuple[str, str | None]], limit: int) -> list[InvitationRun]:
    runs: list[InvitationRun] = []
    separator = ""
    for fragment, href in fragments:
        for word in re.findall(r"\S+|\s+", fragment):
            if word.isspace():
                breaks = len(_LINE_BREAK.findall(word))
                if breaks:
                    separator = "\n" * min(2, separator.count("\n") + breaks)
                elif not separator:
                    separator = " "
                continue
            if runs and separator:
                if len(separator) >= limit:
                    return runs
                if runs[-1].get("href") == (href or None):
                    runs[-1]["text"] += separator
                else:
                    runs.append({"text": separator})
                limit -= len(separator)
            separator = ""
            if not limit:
                break
            piece = word[:limit]
            if runs and runs[-1].get("href") == (href or None):
                runs[-1]["text"] += piece
            elif href:
                runs.append({"text": piece, "href": href})
            else:
                runs.append({"text": piece})
            limit -= len(piece)
            if not limit:
                break
        if not limit:
            break
    if runs:
        runs[-1]["text"] = runs[-1]["text"].rstrip()
        if not runs[-1]["text"]:
            runs.pop()
    return runs


def invitation_prose(
    raw: object, *, html: bool = False, limit: int = 500, location_uri: object = None
) -> tuple[str | None, list[InvitationRun], list[str]]:
    venue = _invitation_web_url(location_uri)
    source = raw if isinstance(raw, str) and raw.strip() else venue
    if not source:
        return None, [], []
    text = source[:_MAX_INVITATION_INPUT]
    # A truncated provider input can end mid-URL. Keep its label without inventing a destination.
    cut_url = (
        len(source) > len(text)
        and not re.match(r"""[\s<>"'`]""", source[len(text)])
        and any(match.end() == len(text) for match in _WEB_LINK.finditer(text))
    )
    parts: list[tuple[str, str | None]] = [(text, None)]
    links: list[str] = []
    if html:
        parser = _DescriptionText()
        try:
            parser.feed(text)
            parser.close()
        except (AssertionError, ValueError):
            return None, [], []
        parts, links = parser.parts, parser.links
    fragments: list[tuple[str, str | None]] = []
    has_links = bool(links)
    groups = [
        (href, "".join(part[0] for part in group))
        for href, group in groupby(parts, key=lambda p: p[1])
    ]
    for index, (href, chunk) in enumerate(groups):
        if href is not None:
            fragments.append((chunk, href))
            continue
        start = 0
        for match in _WEB_LINK.finditer(chunk):
            has_links = True
            label = _strip_prose_punctuation(match[0])
            fragments.append((chunk[start : match.start()], None))
            incomplete = cut_url and index == len(groups) - 1 and match.end() == len(chunk)
            address = None if incomplete else _prose_href(label)
            fragments.append((label, address))
            if address:
                links.append(address)
            start = match.start() + len(label)
        fragments.append((chunk[start:], None))
    if venue:
        links.append(venue)
        if not has_links:
            fragments = [(text, venue)]
            has_links = True
    runs = _normalized_runs(fragments, limit)
    return "".join(run["text"] for run in runs) or None, runs if has_links else [], links


def _detail_url(raw: object, hosts: set[str] | None = None) -> str | None:
    if not isinstance(raw, str) or len(raw) > 4096 or re.search(r"[\s\\\x00-\x1f\x7f]", raw):
        return None
    try:
        url = urlsplit(raw)
        if url.scheme != "https" or not url.hostname or url.username is not None:
            return None
        port = url.port  # Validate the port even when a meeting provider uses a custom one.
        if hosts is not None and (url.hostname not in hosts or port not in (None, 443)):
            return None
    except ValueError:
        return None
    return raw


def _invitation_join_url(raw: str) -> str | None:
    # Free-form invitations also contain agendas, tracking and attachments. Infer only a
    # recognized room URL, never an arbitrary link, and do not follow redirects over the network.
    for _ in range(3):
        if not _detail_url(raw):
            return None
        url = urlsplit(raw)
        host, path = url.hostname or "", url.path
        if url.port not in (None, 443) or any(part in (".", "..") for part in path.split("/")):
            return None
        if host in {"google.com", "www.google.com"} and path == "/url":
            keys = ("q", "url")
        elif (
            host == "safelinks.protection.outlook.com"
            or host.endswith(".safelinks.protection.outlook.com")
        ) and path == "/":
            keys = ("url",)
        else:
            break
        query = parse_qs(url.query)
        target = next((query[key][0] for key in keys if len(query.get(key, [])) == 1), "")
        raw = target
    else:
        return None

    if host == "meet.google.com":
        valid = re.fullmatch(r"/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup/[\w.-]+)/?", path, re.I)
    elif host in {
        "teams.microsoft.com",
        "teams.live.com",
        "teams.microsoft.us",
        "gov.teams.microsoft.us",
        "dod.teams.microsoft.us",
    }:
        valid = re.fullmatch(r"/(?:l/meetup-join/[^/]+(?:/0)?|meet/\d+)/?", path, re.I)
    elif any(
        host == domain or host.endswith("." + domain)
        for domain in ("zoom.us", "zoom.com", "zoomgov.com")
    ):
        valid = re.fullmatch(r"/(?:(?:j|wc/join)/\d+|my/[\w.-]+)/?", path, re.I)
    elif host == "webex.com" or host.endswith(".webex.com"):
        if re.fullmatch(r"/[^/]+/j\.php", path, re.I):
            return raw if parse_qs(url.query).get("MTID") else None
        valid = re.fullmatch(r"/(?:meet|join)/[\w.-]+/?", path, re.I)
    elif host == "meet.goto.com":
        valid = re.fullmatch(r"/[\w.-]+/?", path)
    elif host == "global.gotomeeting.com":
        valid = re.fullmatch(r"/join/\d+/?", path)
    else:
        return None
    return raw if valid else None


def provider_object(raw: object) -> dict[str, Any]:
    return cast(dict[str, Any], raw) if isinstance(raw, dict) else {}


def _retry_delay(value: str) -> int | None:
    if re.fullmatch(r"[0-9]{1,10}", value):
        seconds = int(value)
    elif 0 < len(value) <= 128:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                return None
            seconds = math.ceil((date - datetime.now(UTC)).total_seconds())
        except (ValueError, TypeError, OverflowError):
            return None
    else:
        return None
    return max(1, min(seconds, 2**31 - 1))


def _contact_label(raw: object, google: bool) -> str | None:
    contact = (
        provider_object(raw)
        if google
        else provider_object(provider_object(raw).get("emailAddress"))
    )
    name = detail_text(contact.get("displayName" if google else "name"))
    return name or detail_text(contact.get("email" if google else "address"))


class CalendarClient:
    def __init__(self, config: ProviderConfig, http: httpx2.AsyncClient) -> None:
        self.config = config
        self.http = http

    async def _json(self, stage: Stage, method: str, url: str, **kwargs: Any) -> dict[str, Any]:
        try:
            response = await self.http.request(method, url, **kwargs)
        except httpx2.RequestError:
            log.warning(
                "Calendar provider unavailable provider=%s stage=%s", self.config.provider, stage
            )
            raise CalendarError(
                "Calendar provider is unavailable; cached meetings remain available", temporary=True
            ) from None
        if response.status_code >= 400:
            failure = _provider_error(self.config.provider, stage, response)
            if failure.status == 429:
                failure.retry_after = _retry_delay(response.headers.get("Retry-After", ""))
            raise failure
        try:
            body = response.json()
        except ValueError as error:
            raise CalendarError("Calendar provider returned an invalid response") from error
        if not isinstance(body, dict):
            raise CalendarError("Calendar provider returned an invalid response")
        return cast(dict[str, Any], body)

    async def tokens(
        self,
        *,
        code: str | None = None,
        verifier: str | None = None,
        refresh_token: str | None = None,
        outlook_read: bool = False,
        shared_calendars: bool = False,
        event_files: bool = False,
    ) -> dict[str, Any]:
        data = {"client_id": self.config.client_id, "client_secret": self.config.client_secret}
        if refresh_token:
            data.update(grant_type="refresh_token", refresh_token=refresh_token)
        elif code and verifier:
            data.update(
                grant_type="authorization_code",
                code=code,
                code_verifier=verifier,
                redirect_uri=self.config.redirect_uri,
            )
        else:
            raise ValueError("Authorization code and verifier or refresh token required")
        if self.config.provider == "outlook" and not refresh_token:
            data["scope"] = " ".join(
                self.config.requested_scopes(
                    outlook_read,
                    shared_calendars,
                    event_files=event_files,
                )
            )
        body = await self._json(
            "token_refresh" if refresh_token else "code_exchange",
            "POST",
            self.config.token_endpoint,
            data=data,
        )
        access = body.get("access_token")
        refresh = body.get("refresh_token") or refresh_token
        if not isinstance(access, str) or not isinstance(refresh, str):
            raise CalendarError(
                "Calendar did not grant offline access; reconnect", reauthorize=True, status=409
            )
        try:
            lifetime = min(max(int(body.get("expires_in", 3600)), 1), 86400)
        except (TypeError, ValueError) as error:
            raise CalendarError("Calendar returned an invalid token lifetime") from error
        tokens: dict[str, Any] = {
            "access_token": access,
            "refresh_token": refresh,
            "expires_at": datetime.now(UTC).timestamp() + lifetime,
        }
        granted = body.get("scope")
        if self.config.provider == "outlook":
            if isinstance(granted, str) and granted.strip():
                scopes = {scope.lower().rsplit("/", 1)[-1] for scope in granted.split()}
                tokens["shared_calendars_granted"] = bool(
                    scopes & {"calendars.read.shared", "calendars.readwrite.shared"}
                )
                tokens["event_details_granted"] = bool(
                    scopes
                    & {
                        "calendars.read",
                        "calendars.readwrite",
                        "calendars.read.shared",
                        "calendars.readwrite.shared",
                    }
                )
            elif not refresh_token:
                # OAuth omits the scope response when the grant matches the requested scopes.
                tokens["event_details_granted"] = outlook_read or shared_calendars or event_files
                tokens["shared_calendars_granted"] = shared_calendars
            if "event_details_granted" in tokens:
                tokens["event_files_granted"] = tokens["event_details_granted"]
        elif isinstance(granted, str) and granted.strip():
            scopes = set(granted.split())
            tokens["event_files_granted"] = GOOGLE_FILES_SCOPE in scopes
        elif not refresh_token:
            tokens["event_files_granted"] = event_files
        return tokens

    async def _pages(
        self, url: str, token: str, params: dict[str, str], *, timezone: str | None = None
    ) -> list[dict[str, Any]]:
        output: list[dict[str, Any]] = []
        google = self.config.provider == "google"
        headers = {"Authorization": f"Bearer {token}"}
        if not google and timezone is not None:
            headers["Prefer"] = f'outlook.timezone="{timezone}"'
        stage: Stage = "event_list" if timezone is not None else "calendar_list"
        for _ in range(MAX_PAGES):
            body = await self._json(
                stage,
                "GET",
                url,
                params=params,
                headers=headers,
            )
            items = body.get("items" if google else "value", [])
            if not isinstance(items, list) or any(
                not isinstance(item, dict) for item in cast(list[Any], items)
            ):
                raise CalendarError("Calendar provider returned an invalid collection")
            output.extend(cast(list[dict[str, Any]], items))
            if len(output) > MAX_EVENTS:
                raise CalendarError("Calendar response exceeds the synchronization limit")
            next_page = body.get("nextPageToken" if google else "@odata.nextLink")
            if not next_page:
                return output
            if google:
                params = {**params, "pageToken": str(next_page)}
            else:
                next_url = urlsplit(str(next_page))
                if (
                    next_url.scheme != "https"
                    or next_url.netloc != "graph.microsoft.com"
                    or not next_url.path.startswith("/v1.0/me/")
                    or next_url.fragment
                ):
                    raise CalendarError("Calendar returned an unsafe pagination URL")
                url, params = str(next_page), {}
        raise CalendarError("Calendar pagination exceeds the synchronization limit")

    async def outlook_default_calendar(self, token: str) -> str:
        default = await self._json(
            "calendar_list",
            "GET",
            "https://graph.microsoft.com/v1.0/me/calendar",
            params={"$select": "id"},
            headers={"Authorization": f"Bearer {token}"},
        )
        identifier = default.get("id")
        if not isinstance(identifier, str) or not identifier:
            raise CalendarError(
                "Microsoft could not verify the original Outlook calendar.", status=409
            )
        return identifier

    async def calendars(self, token: str) -> list[dict[str, Any]]:
        google = self.config.provider == "google"
        url = (
            "https://www.googleapis.com/calendar/v3/users/me/calendarList"
            if google
            else "https://graph.microsoft.com/v1.0/me/calendars"
        )
        rows = await self._pages(
            url,
            token,
            {"maxResults": "100", "minAccessRole": "reader"}
            if google
            else {"$top": "100", "$select": "id,name,isDefaultCalendar,owner"},
        )
        mailbox_owner = next(
            (
                address.casefold()
                for row in rows
                if not google
                and row.get("isDefaultCalendar")
                and not row.get("deleted")
                and isinstance(address := provider_object(row.get("owner")).get("address"), str)
                and address
            ),
            None,
        )
        result: list[dict[str, Any]] = []
        for row in rows:
            if not row.get("id") or row.get("deleted"):
                continue
            item: dict[str, Any] = {
                "id": str(row["id"]),
                "name": str(row.get("summary" if google else "name") or "Calendar")[:500],
            }
            if google and row.get("primary"):
                item["account_label"] = str(row["id"])[:500]
            if not google:
                address = provider_object(row.get("owner")).get("address")
                if isinstance(address, str) and address:
                    if row.get("isDefaultCalendar"):
                        item["account_label"] = address[:500]
                    if mailbox_owner:
                        item["is_shared"] = address.casefold() != mailbox_owner
                elif row.get("isDefaultCalendar"):
                    item["is_shared"] = False
            result.append(item)
        return result

    async def events(
        self, token: str, calendar_id: str, start: datetime, end: datetime
    ) -> list[dict[str, Any]]:
        google = self.config.provider == "google"
        calendar = quote(calendar_id, safe="")
        url = (
            f"https://www.googleapis.com/calendar/v3/calendars/{calendar}/events"
            if google
            else f"https://graph.microsoft.com/v1.0/me/calendars/{calendar}/calendarView"
        )
        params = (
            {
                "fields": (
                    "nextPageToken,items(id,status,summary,start,end,recurringEventId,originalStartTime,"
                    "attendees(self,responseStatus),etag,attachments(fileId))"
                ),
                "timeMin": start.isoformat(),
                "timeMax": end.isoformat(),
                "singleEvents": "true",
                "showDeleted": "true",
                "maxResults": "250",
            }
            if google
            else {
                "startDateTime": start.isoformat(),
                "endDateTime": end.isoformat(),
                "$top": "250",
                "$select": (
                    "id,subject,start,end,isAllDay,isCancelled,responseStatus,seriesMasterId,"
                    "originalStart,originalStartTimeZone,changeKey,hasAttachments"
                ),
            }
        )
        rows = await self._pages(url, token, params, timezone="UTC")
        # Last instance wins, including cancellation tombstones, before filtering.
        unique = {str(row.get("id", "")): row for row in rows}
        normalized: dict[str, dict[str, Any]] = {}
        local_dates: dict[str, set[str]] = {}
        for event_id, row in unique.items():
            item = normalize_event(self.config.provider, row, calendar_id)
            if item is None:
                continue
            normalized[event_id] = item
            zone = row.get("originalStartTimeZone")
            if not google and item["all_day"] and zone and zone not in ("UTC", "Etc/UTC"):
                # Graph returned a UTC view; midnight at the source can fall on the
                # preceding UTC day. Ask Graph to render those dates in its native
                # zone (including Windows zones), once per affected zone.
                if not re.fullmatch(r"[A-Za-z0-9 /_.()+:-]{1,128}", zone):
                    raise CalendarError("Calendar returned an invalid event timezone")
                local_dates.setdefault(zone, set()).add(event_id)
        for zone, ids in local_dates.items():
            local_rows = await self._pages(
                url, token, {**params, "$select": "id,start,end"}, timezone=zone
            )
            for row in local_rows:
                event_id = str(row.get("id"))
                if event_id in ids:
                    try:
                        for field in ("start", "end"):
                            local_time = row[field]["dateTime"]
                            normalized[event_id][field + "_date"] = (
                                datetime.fromisoformat(local_time).date().isoformat()
                            )
                    except (KeyError, ValueError, TypeError) as error:
                        raise CalendarError("Calendar returned an invalid all-day date") from error
                    ids.remove(event_id)
            if ids:
                raise CalendarError("Calendar events changed while syncing; refresh again")
        return list(normalized.values())

    def _occurrence_url(self, calendar_id: str, instance_id: str) -> str:
        if any(value in ("", ".", "..") for value in (calendar_id, instance_id)):
            raise CalendarError("This event is no longer available in the calendar.", status=404)
        calendar = quote(calendar_id, safe="")
        occurrence = quote(instance_id, safe="")
        if self.config.provider == "google":
            return (
                f"https://www.googleapis.com/calendar/v3/calendars/{calendar}/events/{occurrence}"
            )
        return f"https://graph.microsoft.com/v1.0/me/calendars/{calendar}/events/{occurrence}"

    async def occurrence_series_position(
        self, token: str, calendar_id: str, instance_id: str
    ) -> tuple[str, str]:
        """Find the original slot for a recurring occurrence missing it from the sync snapshot."""
        google = self.config.provider == "google"
        params = (
            {"fields": "id,status,recurringEventId,originalStartTime"}
            if google
            else {"$select": "id,isCancelled,seriesMasterId,originalStart"}
        )
        row = await self._json(
            "event_detail",
            "GET",
            self._occurrence_url(calendar_id, instance_id),
            params=params,
            headers={"Authorization": f"Bearer {token}"},
        )
        if row.get("id") != instance_id or unavailable_event(self.config.provider, row):
            raise CalendarError("This event is no longer available in the calendar.", status=404)
        series = row.get("recurringEventId" if google else "seriesMasterId")
        original = _original_series_start(self.config.provider, row)
        if not isinstance(series, str) or not series or original is None:
            raise CalendarError(
                "The calendar could not confirm this event's original slot in the series. "
                "Refresh the calendar and try again.",
                status=409,
            )
        return series, original

    async def event_details(
        self,
        token: str,
        calendar_id: str,
        instance_id: str,
        *,
        event_details_granted: bool | None = None,
    ) -> dict[str, str | bool | list[str] | list[InvitationRun] | None]:
        """Read one selected occurrence for display. Sync never fetches this projection."""
        url = self._occurrence_url(calendar_id, instance_id)
        google = self.config.provider == "google"
        headers = {"Authorization": f"Bearer {token}"}
        include_body = google or event_details_granted is not False
        if google:
            params = {
                "fields": (
                    "id,status,summary,start,end,recurringEventId,visibility,"
                    "attendees(self,responseStatus,displayName,email),"
                    "description,location,"
                    "organizer(displayName,email),htmlLink,hangoutLink,"
                    "conferenceData(entryPoints(entryPointType,uri))"
                ),
            }
        else:
            fields = (
                "id,subject,start,end,isAllDay,originalStartTimeZone,isCancelled,responseStatus,"
                "location,organizer,attendees,webLink,onlineMeeting,onlineMeetingUrl,"
                "seriesMasterId,type"
            )
            headers["Prefer"] = 'outlook.timezone="UTC", outlook.body-content-type="html"'
            params = {"$select": fields + (",body" if include_body else "")}
        try:
            row = await self._json("event_detail", "GET", url, params=params, headers=headers)
        except CalendarError as failure:
            if google or not include_body or failure.status != 403:
                raise
            # Graph can reject the body projection for basic grants instead of omitting it.
            include_body = False
            row = await self._json(
                "event_detail",
                "GET",
                url,
                params={"$select": params["$select"].removesuffix(",body")},
                headers=headers,
            )
        if row.get("id") != instance_id or unavailable_event(self.config.provider, row):
            raise CalendarError("This event is no longer available in the calendar.", status=404)

        is_recurring: bool | None
        if google:
            is_recurring = bool(row.get("recurringEventId"))
            if (
                not is_recurring
                and not row.get("organizer")
                and row.get("visibility")
                in (
                    "private",
                    "confidential",
                )
            ):
                # Private details can be withheld on a shared calendar.
                is_recurring = None
            description, description_runs, body_links = invitation_prose(
                row.get("description"), html=True, limit=8000
            )
            location, location_runs, location_links = invitation_prose(row.get("location"))
            provider_url = _detail_url(
                row.get("htmlLink"), {"calendar.google.com", "www.google.com"}
            )
            meeting_url = _detail_url(row.get("hangoutLink"))
            entries = provider_object(row.get("conferenceData")).get("entryPoints")
            if not meeting_url and isinstance(entries, list):
                for entry in cast(list[object], entries):
                    point = provider_object(entry)
                    if point.get("entryPointType") == "video" and (
                        link := _detail_url(point.get("uri"))
                    ):
                        meeting_url = link
                        break
        else:
            event_type = row.get("type")
            if row.get("seriesMasterId") or event_type in (
                "occurrence",
                "exception",
                "seriesMaster",
            ):
                is_recurring = True
            elif event_type == "singleInstance":
                is_recurring = False
            else:
                # A limited projection may omit both fields. Keep the synced answer available.
                is_recurring = None
            body = provider_object(row.get("body")) if include_body else {}
            description, description_runs, body_links = invitation_prose(
                body.get("content"), html=str(body.get("contentType")).lower() == "html", limit=8000
            )
            venue = provider_object(row.get("location"))
            location, location_runs, location_links = invitation_prose(
                venue.get("displayName"), location_uri=venue.get("locationUri")
            )
            provider_url = _detail_url(
                row.get("webLink"),
                {
                    "outlook.live.com",
                    "outlook.office.com",
                    "outlook.office365.com",
                    "outlook.cloud.microsoft",
                },
            )
            meeting_url = _detail_url(
                provider_object(row.get("onlineMeeting")).get("joinUrl")
            ) or _detail_url(row.get("onlineMeetingUrl"))
        if not meeting_url:
            for candidate in (*location_links, *body_links):
                meeting_url = _invitation_join_url(candidate)
                if meeting_url:
                    break
        people: list[str] = []
        attendees = row.get("attendees")
        if isinstance(attendees, list):
            for person in cast(list[object], attendees):
                name = _contact_label(person, google)
                if name and name not in people:
                    people.append(name)
                    if len(people) == 50:
                        break

        start = end = None
        all_day = None
        zone = row.get("originalStartTimeZone")
        if not google and row.get("isAllDay") and zone not in ("UTC", "Etc/UTC"):
            # A moved occurrence can have different source dates from the last sync. Ask Graph
            # for this exact occurrence in its native zone; never infer dates from a UTC view.
            if isinstance(zone, str) and re.fullmatch(r"[A-Za-z0-9 /_.()+:-]{1,128}", zone):
                local = await self._json(
                    "event_detail",
                    "GET",
                    url,
                    params={
                        "$select": (
                            "id,start,end,isAllDay,originalStartTimeZone,isCancelled,responseStatus"
                        )
                    },
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Prefer": f'outlook.timezone="{zone}"',
                    },
                )
                if local.get("id") != instance_id or unavailable_event("outlook", local):
                    raise CalendarError(
                        "This event is no longer available in the calendar.", status=404
                    )
                if not local.get("isAllDay") or local.get("originalStartTimeZone", zone) != zone:
                    raise CalendarError("The event changed while loading; reopen it.", status=409)
                version = row.get("@odata.etag")
                if version and local.get("@odata.etag", version) != version:
                    raise CalendarError("The event changed while loading; reopen it.", status=409)
                try:
                    local_start = datetime.fromisoformat(local["start"]["dateTime"])
                    local_end = datetime.fromisoformat(local["end"]["dateTime"])
                    if (
                        local_start.time() == local_end.time() == time.min
                        and local_end > local_start
                    ):
                        start, end = local_start.date().isoformat(), local_end.date().isoformat()
                        all_day = True
                except (KeyError, ValueError, TypeError):
                    pass  # The synced date remains available if Graph did not return native dates.
        elif isinstance(row.get("start"), dict) and isinstance(row.get("end"), dict):
            try:
                item = normalize_event(self.config.provider, row, calendar_id)
            except CalendarError:
                item = None
            if item:
                all_day = bool(item["all_day"])
                start = item["start_date" if all_day else "start"]
                end = item["end_date" if all_day else "end"]
        return {
            "title": detail_text(row.get("summary" if google else "subject")),
            "start": start,
            "end": end,
            "all_day": all_day,
            "is_recurring": is_recurring,
            "attendees": people,
            "description": description,
            **({"description_runs": description_runs} if description_runs else {}),
            "location": location,
            **({"location_runs": location_runs} if location_runs else {}),
            "organizer": _contact_label(row.get("organizer"), google),
            "needs_detail_consent": not google
            and (
                event_details_granted is False
                or (
                    event_details_granted is None
                    and (
                        not include_body
                        or not isinstance(provider_object(row.get("body")).get("content"), str)
                    )
                )
            ),
            "provider_url": provider_url,
            "meeting_url": meeting_url,
        }

    async def revoke(self, token: str) -> bool:
        if self.config.provider == "outlook":
            # Graph has no least-privilege per-token revocation endpoint. Removing local
            # credentials is immediate; users may also remove consent in Microsoft My Apps.
            return False
        try:
            response = await self.http.post(
                "https://oauth2.googleapis.com/revoke", data={"token": token}
            )
        except httpx2.RequestError:
            return False
        return response.status_code == 200
