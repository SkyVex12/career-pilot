"""On-demand reads for materials on one calendar invitation and user-selected mail threads."""

import asyncio
import base64
import binascii
import json
import re
from datetime import UTC, datetime
from email.message import Message
from typing import Any, TypedDict, cast
from urllib.parse import parse_qs, quote, urlsplit

import httpx2

from copilot_core.calendars import (
    CalendarClient,
    CalendarError,
    ProviderConfig,
    detail_text,
    invitation_prose,
    provider_object,
    unavailable_event,
)

GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"
GRAPH_MAIL = "https://graph.microsoft.com/v1.0/me/messages"
DRIVE = "https://www.googleapis.com/drive/v3/files"
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_ATTACHMENTS = 50
MAX_MESSAGES = 30
MAX_THREAD_CHARS = 32_000
SEARCH_RESULTS = 8
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
GOOGLE_EXPORTS = {
    "application/vnd.google-apps.spreadsheet": (XLSX, ".xlsx"),
    "application/vnd.google-apps.document": ("application/pdf", ".pdf"),
    "application/vnd.google-apps.presentation": ("application/pdf", ".pdf"),
}


class Attachment(TypedDict):
    id: str
    name: str
    mime_type: str
    size: int | None


class ThreadSummary(TypedDict):
    id: str
    subject: str
    sender: str
    date: str


class MailThread(TypedDict):
    id: str
    subject: str
    text: str


def _id(value: object) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 2000
        or value in {".", ".."}
        or re.search(r"[\x00-\x1f\x7f]", value)
    ):
        raise CalendarError("Invalid calendar material identifier.", status=422)
    return value


def _rows(value: object) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    return [
        cast(dict[str, Any], item) for item in cast(list[object], value) if isinstance(item, dict)
    ]


def _size(value: object) -> int | None:
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,20}", value):
        return int(value)
    return None


def _file_format(name: str, mime: str) -> tuple[str, str]:
    if mime in GOOGLE_EXPORTS:
        mime, extension = GOOGLE_EXPORTS[mime]
        if not name.lower().endswith(extension):
            name += extension
    return name, mime


def _headers(payload: dict[str, Any]) -> dict[str, str]:
    return {
        str(row.get("name", "")).lower(): value
        for row in _rows(payload.get("headers"))
        if (value := detail_text(row.get("value"), limit=512))
    }


def _date(message: dict[str, Any], headers: dict[str, str]) -> str:
    millis = _size(message.get("internalDate"))
    if millis is not None and millis <= 253402300799000:
        return datetime.fromtimestamp(millis / 1000, UTC).isoformat()
    return headers.get("date", "")


def _sender(row: dict[str, Any]) -> str:
    person = provider_object(provider_object(row.get("from")).get("emailAddress"))
    name, address = detail_text(person.get("name")), detail_text(person.get("address"))
    return f"{name} <{address}>" if name and address else name or address or ""


def _thread_text(entries: list[tuple[str, str, str]], incomplete: bool) -> str:
    # Keep the newest material when a long conversation exceeds the call's text budget.
    remaining = MAX_THREAD_CHARS - 150
    messages: list[str] = []
    for date, sender, body in sorted(entries, key=lambda entry: entry[0], reverse=True):
        header = " · ".join(value for value in (date, sender) if value)
        message = (header + "\n" + body).strip()
        if len(message) + 2 > remaining:
            if remaining > 150:
                messages.append(message[: remaining - 2])
            incomplete = True
            break
        messages.append(message)
        remaining -= len(message) + 2
    text = "\n\n".join(reversed(messages))
    return text + ("\n[Email thread shortened to fit.]" if incomplete else "")


def _google_body_part(payload: dict[str, Any], depth: int = 0) -> dict[str, Any] | None:
    if depth > 12 or payload.get("filename"):
        return None
    headers = _headers(payload)
    if headers.get("content-disposition", "").lower().startswith("attachment"):
        return None
    mime = str(payload.get("mimeType", "")).lower()
    if mime in {"text/plain", "text/html"}:
        return payload
    if not mime.startswith("multipart/"):
        return None
    # Select one message body. Other text or MIME attachments are separate documents.
    first = None
    for part in _rows(payload.get("parts"))[:64]:
        body = _google_body_part(part, depth + 1)
        if body:
            if body.get("mimeType") == "text/plain":
                return body
            first = first or body
    return first


class CalendarMaterialsClient(CalendarClient):
    def __init__(self, config: ProviderConfig, http: httpx2.AsyncClient) -> None:
        super().__init__(config, http)
        # Link-shared Drive files may need a resource key. Keep it server-side on this read.
        self._listed_drive_files: dict[tuple[str, str, str], dict[str, str | None]] = {}

    async def _read(
        self,
        token: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        limit: int = MAX_JSON_BYTES,
    ) -> bytes:
        request_headers = {"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"}
        request_headers.update(headers or {})
        data = bytearray()
        try:
            async with self.http.stream(
                "GET", url, headers=request_headers, params=params, follow_redirects=False
            ) as response:
                if response.status_code in {401, 403}:
                    raise CalendarError(
                        "The connected account cannot read this calendar material.", status=403
                    )
                if response.status_code in {404, 410}:
                    raise CalendarError(
                        "This calendar material is no longer available.", status=404
                    )
                if response.status_code == 429:
                    raise CalendarError(
                        "The provider is busy. Try again shortly.", status=429, temporary=True
                    )
                if response.status_code != 200:
                    raise CalendarError(
                        "The calendar provider could not read this material.",
                        temporary=response.status_code >= 500,
                    )
                size = _size(response.headers.get("Content-Length"))
                if size is not None and size > limit:
                    raise CalendarError(
                        "This calendar material exceeds the import size limit.", status=413
                    )
                async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                    if len(data) + len(chunk) > limit:
                        raise CalendarError(
                            "This calendar material exceeds the import size limit.", status=413
                        )
                    data.extend(chunk)
        except httpx2.RequestError:
            raise CalendarError(
                "The calendar provider is unavailable. Try again.", temporary=True
            ) from None
        return bytes(data)

    async def _material_json(
        self, token: str, url: str, params: dict[str, Any], *, headers: dict[str, str] | None = None
    ) -> dict[str, Any]:
        data = await self._read(token, url, params=params, headers=headers)
        try:
            raw = json.loads(data)
        except (ValueError, RecursionError):
            raise CalendarError("The provider returned invalid calendar material.") from None
        if not isinstance(raw, dict):
            raise CalendarError("The provider returned invalid calendar material.")
        return cast(dict[str, Any], raw)

    async def _graph_rows(
        self, token: str, url: str, params: dict[str, str], *, maximum: int, text_body: bool = False
    ) -> tuple[list[dict[str, Any]], bool]:
        collected: list[dict[str, Any]] = []
        cursor: dict[str, str] = {}
        for _ in range(4):
            page = await self._material_json(
                token,
                url,
                {**params, **cursor},
                headers={"Prefer": 'outlook.body-content-type="text"'} if text_body else None,
            )
            collected.extend(_rows(page.get("value")))
            more = page.get("@odata.nextLink")
            if len(collected) >= maximum or not more:
                return collected[:maximum], len(collected) > maximum or bool(more)
            if not isinstance(more, str) or len(more) > 8192:
                raise CalendarError("Invalid calendar material pagination.")
            parsed = urlsplit(more)
            if parsed.scheme != "https" or parsed.netloc != "graph.microsoft.com":
                raise CalendarError("Invalid calendar material pagination.")
            # Retain our original path, mailbox filter and field selection on every page.
            next_params = parse_qs(parsed.query)
            next_cursor = {
                key: next_params[key][0] for key in ("$skip", "$skiptoken") if key in next_params
            }
            if not next_cursor or next_cursor == cursor:
                raise CalendarError("Invalid calendar material pagination.")
            cursor = next_cursor
        return collected, True

    async def event_attachments(
        self, token: str, calendar_id: str, instance_id: str
    ) -> list[Attachment]:
        url = self._occurrence_url(calendar_id, instance_id)
        google = self.config.provider == "google"
        event_key = (token, calendar_id, instance_id)
        self._listed_drive_files.pop(event_key, None)
        params = (
            {
                "fields": (
                    "id,status,attendees(self,responseStatus),"
                    "attachments(fileId,fileUrl,title,mimeType)"
                )
            }
            if google
            else {"$select": "id,isCancelled,responseStatus,hasAttachments"}
        )
        row = await self._material_json(token, url, params)
        if row.get("id") != instance_id or unavailable_event(self.config.provider, row):
            raise CalendarError("This event is no longer available in the calendar.", status=404)
        if google:
            files = _rows(row.get("attachments"))
            if len(files) > MAX_ATTACHMENTS:
                raise CalendarError(
                    "This invitation has too many attachments to import.", status=413
                )
        elif not row.get("hasAttachments"):
            return []
        else:
            files, more = await self._graph_rows(
                token,
                url + "/attachments",
                {"$select": "id,name,contentType,size,isInline", "$top": str(MAX_ATTACHMENTS)},
                maximum=MAX_ATTACHMENTS,
            )
            if more:
                raise CalendarError(
                    "This invitation has too many attachments to import.", status=413
                )
        result: list[Attachment] = []
        drive_files: dict[str, str | None] = {}
        for item in files:
            if google:
                ident = item.get("fileId")
                if not isinstance(ident, str) or not re.fullmatch(r"[\w-]{1,250}", ident, re.ASCII):
                    continue
                resource_key = None
                link = str(item.get("fileUrl") or "")
                if link:
                    try:
                        parsed = urlsplit(link)
                    except ValueError:
                        continue
                    if parsed.scheme != "https" or parsed.netloc not in {
                        "drive.google.com",
                        "docs.google.com",
                    }:
                        continue
                    key = parse_qs(parsed.query).get("resourcekey", [""])[0]
                    if re.fullmatch(r"[\w-]{1,250}", key, re.ASCII):
                        resource_key = key
                drive_files[ident] = resource_key
                name, mime = item.get("title"), item.get("mimeType")
            else:
                if item.get("@odata.type") != "#microsoft.graph.fileAttachment" or item.get(
                    "isInline"
                ):
                    continue
                ident, name, mime = item.get("id"), item.get("name"), item.get("contentType")
            name, mime = _file_format(
                detail_text(name, limit=256) or "Attachment",
                str(mime or "application/octet-stream"),
            )
            result.append(
                {"id": _id(ident), "name": name, "mime_type": mime, "size": _size(item.get("size"))}
            )
        if google:
            self._listed_drive_files[event_key] = drive_files
        return result

    async def attachment_bytes(
        self, token: str, calendar_id: str, instance_id: str, attachment: Attachment
    ) -> bytes:
        """Download metadata obtained from event_attachments for this exact occurrence."""
        ident = _id(attachment["id"])
        if (attachment["size"] or 0) > MAX_FILE_BYTES:
            raise CalendarError("This attachment exceeds the 8 MiB import limit.", status=413)
        if self.config.provider == "outlook":
            url = (
                self._occurrence_url(calendar_id, instance_id)
                + "/attachments/"
                + quote(ident, safe="")
                + "/$value"
            )
            return await self._read(token, url, limit=MAX_FILE_BYTES)
        drive_files = self._listed_drive_files.get((token, calendar_id, instance_id), {})
        if ident not in drive_files:
            raise CalendarError("This file is not attached to the selected invitation.", status=404)
        url = DRIVE + "/" + quote(ident, safe="")
        headers = (
            {"X-Goog-Drive-Resource-Keys": f"{ident}/{key}"} if (key := drive_files[ident]) else {}
        )
        meta = await self._material_json(
            token,
            url,
            {
                "fields": "id,mimeType,size,trashed,capabilities(canDownload)",
                "supportsAllDrives": "true",
            },
            headers=headers,
        )
        if meta.get("id") != ident or meta.get("trashed"):
            raise CalendarError("The attached Drive file is no longer available.", status=404)
        if provider_object(meta.get("capabilities")).get("canDownload") is False:
            raise CalendarError(
                "The file owner has disabled downloading this attachment.", status=403
            )
        if (_size(meta.get("size")) or 0) > MAX_FILE_BYTES:
            raise CalendarError("This attachment exceeds the 8 MiB import limit.", status=413)
        native = meta.get("mimeType")
        if native in GOOGLE_EXPORTS:
            params = {"mimeType": GOOGLE_EXPORTS[native][0]}
            url += "/export"
        elif isinstance(native, str) and not native.startswith("application/vnd.google-apps."):
            params = {"alt": "media", "supportsAllDrives": "true"}
        else:
            raise CalendarError("This Drive file cannot be imported.", status=422)
        return await self._read(token, url, params=params, headers=headers, limit=MAX_FILE_BYTES)

    async def search_threads(self, token: str, query: str) -> list[ThreadSummary]:
        query = " ".join(query.split())
        if not 2 <= len(query) <= 256:
            raise CalendarError("Enter 2 to 256 characters to search email.", status=422)
        if self.config.provider == "google":
            page = await self._material_json(
                token,
                GMAIL + "/threads",
                {"q": query, "maxResults": SEARCH_RESULTS, "fields": "threads(id)"},
            )
            ids = [_id(item.get("id")) for item in _rows(page.get("threads"))[:SEARCH_RESULTS]]
            # Gmail search returns IDs. Read only the headers needed for the matching rows.
            summaries: list[ThreadSummary] = []
            for offset in range(0, len(ids), 4):
                batch = await asyncio.gather(
                    *(self._google_summary(token, ident) for ident in ids[offset : offset + 4])
                )
                summaries.extend(item for item in batch if item is not None)
            return summaries
        escaped = query.replace("\\", "\\\\").replace('"', '\\"')
        page = await self._material_json(
            token,
            GRAPH_MAIL,
            {
                "$search": f'"{escaped}"',
                "$select": "conversationId,subject,from,receivedDateTime",
                "$top": "25",
            },
        )
        result: dict[str, ThreadSummary] = {}
        for item in _rows(page.get("value")):
            if not item.get("conversationId"):
                continue
            ident = _id(item["conversationId"])
            result.setdefault(
                ident,
                {
                    "id": ident,
                    "subject": detail_text(item.get("subject")) or "(No subject)",
                    "sender": _sender(item),
                    "date": detail_text(item.get("receivedDateTime")) or "",
                },
            )
            if len(result) == SEARCH_RESULTS:
                break
        return list(result.values())

    async def _google_summary(self, token: str, ident: str) -> ThreadSummary | None:
        try:
            thread = await self._material_json(
                token,
                GMAIL + "/threads/" + quote(ident, safe=""),
                {
                    "format": "metadata",
                    "metadataHeaders": ["Subject", "From", "Date"],
                    "fields": "id,messages(threadId,internalDate,payload/headers)",
                },
            )
        except CalendarError as failure:
            if failure.status == 404:
                return None
            raise
        messages = _rows(thread.get("messages"))
        if thread.get("id") != ident or not messages:
            return None
        message = messages[-1]
        headers = _headers(provider_object(message.get("payload")))
        return {
            "id": ident,
            "subject": headers.get("subject") or "(No subject)",
            "sender": headers.get("from", ""),
            "date": _date(message, headers),
        }

    async def mail_thread(self, token: str, thread_id: str) -> MailThread:
        ident = _id(thread_id)
        subject: str | None = None
        entries: list[tuple[str, str, str]] = []
        if self.config.provider == "google":
            thread = await self._material_json(
                token,
                GMAIL + "/threads/" + quote(ident, safe=""),
                {"format": "full", "fields": "id,messages(id,threadId,internalDate,payload)"},
            )
            if thread.get("id") != ident:
                raise CalendarError("The selected email thread is unavailable.", status=404)
            messages = _rows(thread.get("messages"))
            incomplete = len(messages) > MAX_MESSAGES
            for message in messages[-MAX_MESSAGES:]:
                if message.get("threadId") != ident:
                    raise CalendarError("The provider returned a different email thread.")
                payload = provider_object(message.get("payload"))
                headers = _headers(payload)
                subject = subject or headers.get("subject")
                body = await self._gmail_body(token, message, payload)
                entries.append((_date(message, headers), headers.get("from", ""), body))
        else:
            escaped_id = ident.replace("'", "''")
            messages, incomplete = await self._graph_rows(
                token,
                GRAPH_MAIL,
                {
                    "$filter": f"conversationId eq '{escaped_id}'",
                    "$select": "conversationId,subject,from,receivedDateTime,uniqueBody,body",
                    "$top": "10",
                },
                maximum=MAX_MESSAGES,
                text_body=True,
            )
            for message in messages:
                if message.get("conversationId") != ident:
                    raise CalendarError("The provider returned a different email thread.")
                body = provider_object(message.get("uniqueBody")) or provider_object(
                    message.get("body")
                )
                content, _, _ = invitation_prose(
                    body.get("content"),
                    html=str(body.get("contentType", "")).lower() == "html",
                    limit=12_000,
                )
                entries.append(
                    (
                        detail_text(message.get("receivedDateTime")) or "",
                        _sender(message),
                        content or "",
                    )
                )
                subject = subject or detail_text(message.get("subject"))
        if not entries:
            raise CalendarError("The selected email thread is unavailable.", status=404)
        return {
            "id": ident,
            "subject": subject or "(No subject)",
            "text": _thread_text(entries, incomplete),
        }

    async def _gmail_body(
        self, token: str, message: dict[str, Any], payload: dict[str, Any]
    ) -> str:
        part = _google_body_part(payload)
        if not part:
            return ""
        body = provider_object(part.get("body"))
        data = body.get("data")
        if not data and body.get("attachmentId"):
            message_id = quote(_id(message.get("id")), safe="")
            body_id = quote(_id(body.get("attachmentId")), safe="")
            external = await self._material_json(
                token, f"{GMAIL}/messages/{message_id}/attachments/{body_id}", {"fields": "data"}
            )
            data = external.get("data")
        if not isinstance(data, str) or not data:
            return ""
        try:
            raw = base64.b64decode(data + "=" * (-len(data) % 4), altchars=b"-_", validate=True)
        except (ValueError, binascii.Error):
            raise CalendarError("Gmail returned an unreadable message body.") from None
        content_type = Message()
        content_type["Content-Type"] = _headers(part).get("content-type", "")
        try:
            text = raw.decode(content_type.get_content_charset() or "utf-8", errors="replace")
        except LookupError:
            text = raw.decode("utf-8", errors="replace")
        content, _, _ = invitation_prose(
            text, html=part.get("mimeType") == "text/html", limit=12_000
        )
        return content or ""
