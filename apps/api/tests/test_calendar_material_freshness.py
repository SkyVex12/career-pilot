"""Calendar material freshness, retry behavior, and bounded prefetch."""

from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from copilot_api.deps import Services
from copilot_api.routes import calendar
from copilot_api.routes import calendar_materials as materials
from copilot_core.auth import Principal
from copilot_core.calendars import CalendarError


@pytest.mark.parametrize(
    ("provider", "access", "tracks_sync"),
    [("google", True, True), ("google", False, False), ("outlook", True, False)],
)
def test_source_revision_only_rechecks_external_files_that_can_change(
    provider, access, tracks_sync
):
    event = {"source_version": "same", "has_attachments": True}
    source = {"last_sync_at": datetime.now(UTC)}
    tokens = {"event_files_granted": access}
    first = materials.source_stamp(event, source, tokens, provider)
    source["last_sync_at"] += timedelta(minutes=5)
    second = materials.source_stamp(event, source, tokens, provider)
    assert (first != second) is tracks_sync
    assert (
        materials.source_stamp(event, source, {"event_files_granted": not access}, provider)
        != second
    )


@pytest.mark.parametrize("list_fails", [True, False])
async def test_partial_import_retries_unchanged_outlook_event_after_provider_backoff(list_fails):
    ref = materials.EventRef(connection_id=uuid4(), calendar_id="calendar", instance_id="event")
    rate_limit = CalendarError("Rate limited", status=429)
    rate_limit.retry_after = 700
    doc = {"id": "a", "name": "notes.txt", "size": 10, "mime_type": "text/plain"}
    client = Mock()
    client.event_attachments = AsyncMock(
        side_effect=rate_limit if list_fails else None, return_value=[doc]
    )
    client.attachment_bytes = AsyncMock(side_effect=rate_limit)
    files, warning, delay = await materials.import_files(client, "token", ref, [])
    assert delay == 700
    if list_fails:
        assert not files
        assert warning
    else:
        assert files[0]["status"] == "unavailable"
    stamp = {"version": "unchanged", "sync": None, "files": True}
    now = datetime.now(UTC).timestamp()
    snapshot = {"source": stamp, "retry_at": now + delay}
    assert materials.material_current(snapshot, stamp)
    assert materials.material_current(snapshot, {**stamp, "sync": "another refresh"})
    assert not materials.material_current(snapshot, {**stamp, "files": False})
    assert not materials.material_current({**snapshot, "retry_at": now - 1}, stamp)


async def test_prefetch_skips_opt_out_and_continues_past_one_denied_event_with_bounded_work(
    monkeypatch,
):
    account = Principal(uuid4(), "", None)
    connection = uuid4()
    rows = [{"calendar_id": "cal", "instance_id": "0", "content_enc": None}]

    async def cursor(*args, **kwargs):
        for row in rows:
            yield row

    svc = Mock(spec=Services)
    svc.tx.return_value = nullcontext(SimpleNamespace(cursor=cursor))
    monkeypatch.setattr(materials, "material_sync_enabled", AsyncMock(return_value=True))
    monkeypatch.setattr(calendar, "connection", AsyncMock(return_value={"last_sync_at": None}))
    monkeypatch.setattr(calendar, "token_of", AsyncMock(return_value={}))
    events = [
        {"calendar_id": "cal", "instance_id": str(i), "has_attachments": True} for i in range(20)
    ]
    checked = []

    async def refresh(_svc, _account, _user, _provider, ref, *, automatic):
        assert automatic
        checked.append(ref.instance_id)
        if ref.instance_id == "1":
            raise HTTPException(403, "This invitation is private")

    monkeypatch.setattr(materials, "sync_occurrence", refresh)
    await materials.sync_selected_materials(svc, account, account, "outlook", connection, events)
    assert checked == [str(i) for i in range(1, materials.MAX_PREFETCH_OCCURRENCES + 1)]


async def test_permission_narrowing_during_an_import_discards_the_pending_snapshot(monkeypatch):
    account = Principal(uuid4(), "", None)
    ref = materials.EventRef(connection_id=uuid4(), calendar_id="cal", instance_id="event")
    svc = Mock(spec=Services)
    svc.tx.return_value = nullcontext(object())
    monkeypatch.setattr(materials, "material_sync_enabled", AsyncMock(return_value=True))
    source = {"last_sync_at": datetime.now(UTC), "updated_at": datetime.now(UTC)}
    granted = {"access_token": "token", "event_files_granted": True}
    monkeypatch.setattr(calendar, "connection", AsyncMock(return_value=source))
    monkeypatch.setattr(
        calendar, "selected_event", AsyncMock(return_value={"source_version": "v1"})
    )
    monkeypatch.setattr(materials, "material_row", AsyncMock(return_value=None))
    monkeypatch.setattr(
        calendar,
        "token_of",
        AsyncMock(side_effect=[granted, {**granted, "event_files_granted": False}]),
    )
    monkeypatch.setattr(
        calendar, "authorized_connection", AsyncMock(return_value=(granted, source, {}))
    )
    monkeypatch.setattr(calendar, "provider_http", lambda: nullcontext(None))
    monkeypatch.setattr(calendar, "config_of", lambda _: None)
    client = SimpleNamespace(
        event_details=AsyncMock(return_value={}), event_attachments=AsyncMock(return_value=[])
    )
    monkeypatch.setattr(materials, "CalendarMaterialsClient", lambda *_: client)
    store = AsyncMock()
    monkeypatch.setattr(materials, "store_snapshot", store)
    with pytest.raises(HTTPException) as rejected:
        await materials.sync_occurrence(svc, account, account, "google", ref, automatic=True)
    assert rejected.value.status_code == 409
    store.assert_not_awaited()
