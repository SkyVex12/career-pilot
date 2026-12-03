"""Current meetings keep their exact launch setup even when older than the notes history."""

import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from copilot_api.testing import Api
from copilot_core.auth import Principal
from copilot_core.crypto import seal

pytestmark = pytest.mark.stack


async def test_current_occurrence_setup_survives_the_preparation_history_limit(api: Api) -> None:
    owner, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    connection, application = uuid4(), uuid4()
    await api.admin.execute(
        "insert into app.applications(id,user_id,company,role,jd_text)"
        " values($1,$2,'Acme','Engineer','Design systems')",
        application,
        owner,
    )
    start = datetime.now(UTC) + timedelta(minutes=5)
    cache = {
        "calendars": [{"id": "team", "name": "Team"}],
        "events": [
            {
                "calendar_id": "team",
                "series_id": "weekly",
                "instance_id": "upcoming",
                "title": "Review",
                "all_day": False,
                "start": start.isoformat(),
                "end": (start + timedelta(hours=1)).isoformat(),
            }
        ],
    }
    principal = Principal(owner, "Owner", None)
    async with api.svc.tx(principal) as conn:
        sealed, version = await api.svc.crypto.encrypt(
            conn, owner, "calendar_connections:cache", str(connection), json.dumps(cache)
        )
        await conn.execute(
            "insert into app.calendar_connections(id,user_id,profile_id,provider,status,"
            "selected_calendars,cache_enc,cache_key_version) "
            "values($1,$2,$2,'google','active',array['team'],$3,$4)",
            connection,
            owner,
            sealed,
            version,
        )
    for scope, target in (("series", None), ("occurrence", str(application))):
        saved = await api.client.put(
            "/v1/calendars/google/context",
            headers=headers,
            params={"connection_id": str(connection)},
            json={
                "calendar_id": "team",
                "instance_id": "upcoming",
                "scope": scope,
                "call_context": {"mode": "interview", "application_id": target},
            },
        )
        assert saved.status_code == 200, saved.text

    async with api.svc.tx(principal) as conn:
        version, key = await api.svc.crypto.current_key(conn, owner, account_private=True)
        notes = '{"unfinished_actions":["Follow up"]}'
        ids = [uuid4() for _ in range(1001)]
        await conn.executemany(
            "insert into app.calendar_meeting_context"
            "(id,user_id,profile_id,connection_id,calendar_id,instance_id,context_enc,key_version)"
            " values($1,$2,$2,$3,$4,$5,$6,$7)",
            [
                (
                    i,
                    owner,
                    connection,
                    "team",
                    str(i),
                    seal(key, "calendar_meeting_context", str(i), notes),
                    version,
                )
                for i in ids
            ],
        )
    agenda = await api.client.get("/v1/calendars/events", headers=headers)
    assert agenda.status_code == 200, agenda.text
    assert agenda.json()["items"][0]["call_context"]["application_id"] == str(application)
    preparation = await api.client.get("/v1/meeting-preparation", headers=headers)
    assert preparation.status_code == 200, preparation.text
    assert preparation.json()["items"][0]["selected_application_id"] == str(application)
