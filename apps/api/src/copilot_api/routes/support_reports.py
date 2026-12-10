"""Explicit, account-owned desktop diagnostic reports. Request bodies never enter request logs."""

import re
from datetime import datetime
from typing import Annotated, Literal, Self
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from copilot_api.deps import AccountDep, SvcDep

router = APIRouter()
MAX_BODY_BYTES = 12 * 1024

EVENT_CODES = {
    "audio": {
        "state_snapshot",
        "device_unavailable",
        "microphone_denied",
        "discovery_failed",
        "stream_configuration_failed",
        "stream_start_failed",
        "stream_stopped",
        "check_failed",
    },
    "session": {"start_failed", "resume_failed"},
    "project": {
        "storage_unavailable",
        "folder_denied",
        "folder_unavailable",
        "no_readable_text",
        "scan_interrupted",
    },
    "runtime": {"panic"},
    "network": {"reconnecting", "connection_closed", "request_failed"},
    "updater": {"check_failed", "download_failed", "install_failed"},
    "agent": {
        "request_failed",
        "usage_limit",
        "region_restricted",
        "authentication_failed",
        "unavailable",
        "launch_option_rejected",
        "work_tool_policy_blocked",
        "interrupted",
    },
    "ui": {
        "window_error",
        "unhandled_rejection",
        "render_error",
        "window_load_failed",
        "recording_error",
        "agent_error",
    },
}
UTC_TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|\+00:00)"
)
Coordinate = Annotated[int, Field(ge=1, le=1_000_000)]


class DiagnosticEvent(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    at: Annotated[str, Field(json_schema_extra={"format": "date-time"})]
    component: Literal[
        "audio", "session", "project", "network", "updater", "agent", "ui", "runtime"
    ]
    code: str
    native_domain: (
        Literal["screencapturekit", "osstatus", "cocoa", "posix", "authorization", "other"] | None
    ) = None
    native_code: Annotated[int, Field(ge=-(2**31), lt=2**31)] | None = None
    mic_authorization: (
        Literal["granted", "denied", "restricted", "not_determined", "unknown"] | None
    ) = None
    screen_preflight: bool | None = None
    surface: Literal["workspace", "overlay", "other"] | None = None
    line: Coordinate | None = None
    column: Coordinate | None = None
    exception_class: (
        Literal["TypeError", "RangeError", "ReferenceError", "SyntaxError", "Error", "Other"] | None
    ) = None

    @field_validator("at")
    @classmethod
    def utc_timestamp(cls, value: str) -> str:
        if not UTC_TIMESTAMP.fullmatch(value):
            raise ValueError("expected a UTC timestamp")
        # Check calendar validity while retaining the native clock's fractional precision.
        datetime.fromisoformat(value)
        return value

    @model_validator(mode="after")
    def check_diagnostics(self) -> Self:
        if self.code not in EVENT_CODES[self.component]:
            raise ValueError("unknown diagnostic code for this component")
        if self.component != "ui" and any(
            value is not None for value in (self.line, self.column, self.exception_class)
        ):
            raise ValueError("renderer detail requires a UI event")
        return self


class DiagnosticReport(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal[1]
    submission_id: UUID
    platform: Literal["macos", "windows", "linux"]
    app_version: Annotated[
        str,
        Field(pattern=r"^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(-(ci|alpha|beta|rc)(\.[0-9]{1,5})?)?$"),
    ]
    os_version: (
        Annotated[str, Field(pattern=r"^[0-9]{1,5}(\.[0-9]{1,5}){0,3}$", max_length=24)] | None
    ) = None
    arch: Literal["aarch64", "x86_64", "x86", "arm", "other"] | None = None
    signing: Literal["ad_hoc", "signed", "unknown"] | None = None
    events: Annotated[list[DiagnosticEvent], Field(max_length=32)]

    @field_validator("schema_version", mode="before")
    @classmethod
    def integer_version(cls, value: object) -> object:
        if type(value) is not int:
            raise ValueError("expected an integer schema version")
        return value

    @model_validator(mode="after")
    def check_mac_details(self) -> Self:
        if self.signing is not None and self.platform != "macos":
            raise ValueError("Mac signing status requires macOS")
        for event in self.events:
            if (event.mic_authorization is not None or event.screen_preflight is not None) and (
                self.platform != "macos" or event.component != "audio"
            ):
                raise ValueError("Mac permission details require a macOS audio event")
        return self


class ReportReceipt(BaseModel):
    report_id: UUID


async def read_report(request: Request) -> DiagnosticReport:
    length = request.headers.get("content-length")
    if length is not None:
        if not length.isascii() or not length.isdigit() or len(length) > 10:
            raise HTTPException(400, "Invalid content length.")
        if int(length) > MAX_BODY_BYTES:
            raise HTTPException(413, "Diagnostic report is too large.")
    data = bytearray()
    async for chunk in request.stream():
        if len(chunk) > MAX_BODY_BYTES - len(data):
            raise HTTPException(413, "Diagnostic report is too large.")
        data.extend(chunk)
    try:
        return DiagnosticReport.model_validate_json(data)
    except ValidationError:
        # Do not echo invalid inputs (which might contain private content) back as diagnostics.
        raise HTTPException(422, "Invalid diagnostic report.") from None


@router.post("/support/reports")
async def submit_report(
    request: Request, response: Response, svc: SvcDep, account: AccountDep
) -> ReportReceipt:
    body = await read_report(request)
    events = [event.model_dump(mode="json", exclude_none=True) for event in body.events]
    response.headers["Cache-Control"] = "no-store"
    async with svc.tx(account) as conn:
        # Serialize only submissions for this account so simultaneous clicks on multiple
        # devices cannot exceed the cap. Check replays before charging a new submission.
        await conn.execute(
            "select pg_advisory_xact_lock(hashtextextended('support-report:' || $1, 0))",
            str(account.user_id),
        )
        previous = await conn.fetchrow(
            "select report_id, platform, app_version, os_version, arch, signing, events "
            "from app.desktop_support_reports "
            "where account_id=$1 and submission_id=$2",
            account.user_id,
            body.submission_id,
        )
        if previous:
            if (
                previous["platform"],
                previous["app_version"],
                previous["os_version"],
                previous["arch"],
                previous["signing"],
                previous["events"],
            ) != (
                body.platform,
                body.app_version,
                body.os_version,
                body.arch,
                body.signing,
                events,
            ):
                raise HTTPException(409, "This submission ID was already used.")
            return ReportReceipt(report_id=previous["report_id"])
        retry = await conn.fetchval(
            "select greatest(1, ceil(extract(epoch from "
            "min(received_at) + interval '1 hour' - now())))::int "
            "from app.desktop_support_reports where account_id=$1 "
            "and received_at > now() - interval '1 hour' having count(*) >= 5",
            account.user_id,
        )
        if retry is not None:
            raise HTTPException(
                429,
                "Please try sending a new diagnostic report later.",
                headers={"Retry-After": str(retry)},
            )
        receipt = await conn.fetchval(
            "insert into app.desktop_support_reports "
            "(account_id,submission_id,schema_version,platform,app_version,os_version,"
            "arch,signing,events) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning report_id",
            account.user_id,
            body.submission_id,
            body.schema_version,
            body.platform,
            body.app_version,
            body.os_version,
            body.arch,
            body.signing,
            events,
        )
    response.status_code = 201
    return ReportReceipt(report_id=receipt)
