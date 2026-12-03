"""Read file attachments from one selected calendar invitation."""

import json
import re
from typing import Any, TypedDict, cast
from urllib.parse import parse_qs, quote, urlsplit

import httpx2

from copilot_core.calendars import (
    CalendarClient,
    CalendarError,
    ProviderConfig,
    detail_text,
    provider_object,
    unavailable_event,
)

DRIVE = "https://www.googleapis.com/drive/v3/files"
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_ATTACHMENTS = 50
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
        self, token: str, url: str, params: dict[str, str], *, maximum: int
    ) -> tuple[list[dict[str, Any]], bool]:
        collected: list[dict[str, Any]] = []
        cursor: dict[str, str] = {}
        for _ in range(4):
            page = await self._material_json(token, url, {**params, **cursor})
            collected.extend(_rows(page.get("value")))
            more = page.get("@odata.nextLink")
            if len(collected) >= maximum or not more:
                return collected[:maximum], len(collected) > maximum or bool(more)
            if not isinstance(more, str) or len(more) > 8192:
                raise CalendarError("Invalid calendar material pagination.")
            parsed = urlsplit(more)
            if parsed.scheme != "https" or parsed.netloc != "graph.microsoft.com":
                raise CalendarError("Invalid calendar material pagination.")
            # Preserve the selected event's attachment path and fields on every page.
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
