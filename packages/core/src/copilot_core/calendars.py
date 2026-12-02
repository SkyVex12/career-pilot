"""Read-only Google/Outlook calendar adapters; no background jobs or session creation."""

import base64
import hashlib
import logging
import os
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, cast
from urllib.parse import quote, urlencode, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx2

Provider = Literal["google", "outlook"]
Stage = Literal["code_exchange", "token_refresh", "calendar_list", "event_list"]
log = logging.getLogger(__name__)
_MAILBOX_ERRORS = {
    "MailboxNotEnabledForRESTAPI",
    "MailboxNotSupportedForRESTAPI",
    "ErrorMailboxNotFound",
    "ErrorNonExistentMailbox",
}
_SETUP_ERRORS = {"invalid_client", "unauthorized_client", "invalid_scope"}
_SETUP_CODES = {50011, 700016, 7000215, 7000218, 7000222, 700025, 70011}
_PROVIDER_CODES = (
    _MAILBOX_ERRORS
    | _SETUP_ERRORS
    | {
        "invalid_grant",
        "access_denied",
        "InvalidAuthenticationToken",
        "ErrorAccessDenied",
        "Authorization_RequestDenied",
        "insufficient_claims",
        "insufficient_scope",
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
OUTLOOK_SCOPES = ("https://graph.microsoft.com/Calendars.ReadBasic", "offline_access")
OUTLOOK_READ_SCOPES = ("https://graph.microsoft.com/Calendars.Read", "offline_access")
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
    ) -> None:
        super().__init__(message)
        self.calendar_list_denied = calendar_list_denied
        self.temporary = temporary
        self.reauthorize = reauthorize
        self.status = status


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

    def requested_scopes(self, outlook_read: bool = False) -> tuple[str, ...]:
        if self.provider == "google":
            return GOOGLE_SCOPES
        return OUTLOOK_READ_SCOPES if outlook_read else OUTLOOK_SCOPES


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
) -> str:
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=")
    query = {
        "client_id": config.client_id,
        "redirect_uri": config.redirect_uri,
        "response_type": "code",
        "scope": " ".join(config.requested_scopes(outlook_read)),
        "state": state,
        "code_challenge": challenge.decode(),
        "code_challenge_method": "S256",
    }
    if config.provider == "google":
        query.update(
            access_type="offline", prompt="select_account consent" if choose_account else "consent"
        )
    else:
        query.update(response_mode="query", prompt="consent" if outlook_read else "select_account")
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


def normalize_event(
    provider: Provider, event: dict[str, Any], calendar_id: str
) -> dict[str, Any] | None:
    """Provider-expanded recurrence instances; cancelled/deleted rows never survive snapshots."""
    if event.get("status") == "cancelled" or event.get("isCancelled") or "@removed" in event:
        return None
    declined = (
        any(
            cast(dict[str, Any], item).get("self")
            and cast(dict[str, Any], item).get("responseStatus") == "declined"
            for item in event.get("attendees", [])
            if isinstance(item, dict)
        )
        if provider == "google"
        else event.get("responseStatus", {}).get("response") == "declined"
    )
    if declined:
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
    return result


def _provider_error(provider: Provider, stage: Stage, response: httpx2.Response) -> CalendarError:
    # Provider descriptions and authentication headers may contain private data.
    try:
        payload = response.json()
    except ValueError:
        payload = None
    code = "unknown"
    aadsts = None
    if isinstance(payload, dict):
        body = cast(dict[str, Any], payload)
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
            raise _provider_error(self.config.provider, stage, response)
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
            data["scope"] = " ".join(self.config.requested_scopes(outlook_read))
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
        return {
            "access_token": access,
            "refresh_token": refresh,
            "expires_at": datetime.now(UTC).timestamp() + lifetime,
        }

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

    async def calendars(self, token: str) -> list[dict[str, str]]:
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
        result: list[dict[str, str]] = []
        for row in rows:
            if not row.get("id") or row.get("deleted"):
                continue
            item = {
                "id": str(row["id"]),
                "name": str(row.get("summary" if google else "name") or "Calendar")[:500],
            }
            if google and row.get("primary"):
                item["account_label"] = str(row["id"])[:500]
            if not google and row.get("isDefaultCalendar"):
                owner = row.get("owner")
                if isinstance(owner, dict):
                    address = cast(dict[str, Any], owner).get("address")
                    if isinstance(address, str) and address:
                        item["account_label"] = address[:500]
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
                    "id,subject,start,end,isAllDay,isCancelled,responseStatus,seriesMasterId,originalStartTimeZone"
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
