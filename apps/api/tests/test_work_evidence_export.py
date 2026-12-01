"""Verify attribution and delegated reads with the real, migrated API role."""

from contextlib import asynccontextmanager
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import asyncpg
import httpx2
import pytest
from fastapi import FastAPI, HTTPException

from copilot_api.deps import Services, services
from copilot_api.routes import employers
from copilot_api.routes import xruby_work_evidence as evidence
from copilot_api.routes.xruby_oauth import EVIDENCE_SCOPE, Delegation, delegated
from copilot_core.auth import Principal
from copilot_core.db import user_tx
from copilot_core.teststack import as_role, temp_database

pytestmark = pytest.mark.stack


async def test_owned_speech_and_log_authorship(monkeypatch):
    async with temp_database("coruby_work_evidence") as url:
        admin = await asyncpg.connect(url)
        pool = await asyncpg.create_pool(as_role(url, "app_api"), min_size=1, max_size=2)
        uid, editor, employer, sid = (uuid4() for _ in range(4))
        day = date(2026, 11, 20)
        raw = b"I reduced the wait time by 20 minutes per report."
        owner = Principal(uid, "Owner", None)
        grant = Delegation(
            "synthetic",
            {
                "account_id": str(uid),
                "profile_id": str(uid),
                "employer_id": str(employer),
                "id": "fixture",
                "scope": EVIDENCE_SCOPE + " xruby:sources:read xruby:retrospective:read",
                "expires_at": (datetime.now(UTC) + timedelta(hours=1)).timestamp(),
                "resource": "https://example.invalid/v1/xruby",
            },
        )
        crypto = SimpleNamespace(
            encrypt=AsyncMock(side_effect=lambda *args: (args[-1].encode(), 1)),
            decrypt=AsyncMock(side_effect=lambda *args: args[-2].decode()),
        )
        service_stub = SimpleNamespace(
            crypto=crypto,
            enqueue=AsyncMock(),
            tx=lambda _: user_tx(pool, uid, actor_account_id=uid),
        )
        svc = cast(Services, service_stub)
        try:
            for identity in (uid, editor):
                await admin.execute(
                    "insert into app.users(id,email,display_name) values($1,$2,'Fixture')",
                    identity,
                    f"{identity}@example.invalid",
                )
            await admin.execute(
                "insert into app.workspace_memberships(workspace_id,account_id,role)"
                " values($1,$2,'editor')",
                uid,
                editor,
            )
            await admin.execute(
                "insert into app.employers(id,user_id,name) values($1,$2,'Fixture')", employer, uid
            )
            await admin.execute(
                "insert into app.sessions(id,user_id,employer_id,mode,created_by_account_id,"
                "payer_account_id,started_at,ended_at,store_transcript)"
                " values($1,$2,$3,'meeting',$2,$2,now(),now(),true)",
                sid,
                uid,
                employer,
            )
            for channel, speech in (("me", raw), ("them", b"A colleague's unexportable words")):
                await admin.execute(
                    "insert into app.transcript_segments(session_id,channel,seg_id,user_id,"
                    "start_ms,end_ms,text_enc,key_version)"
                    " values($1,$2,1,$3,5000,6700,$4,1)",
                    sid,
                    channel,
                    uid,
                    speech,
                )
            await admin.execute(
                "insert into app.transcript_segments(session_id,channel,seg_id,user_id,start_ms,"
                "end_ms,text_enc,key_version,speaker_id) values($1,'them',2,$2,7000,7400,$3,1,2)",
                sid,
                uid,
                b"A numbered speaker's unexportable response",
            )
            await admin.execute(
                "insert into app.session_writer_claims(session_id,generation,writer_id,"
                "actor_account_id)"
                " values($1,1,$2,$3)",
                sid,
                uuid4(),
                uid,
            )
            assert not await admin.fetchval(
                "select has_table_privilege('app_api','app.session_writer_claims','SELECT')"
            )
            async with svc.tx(owner) as conn:
                value = await evidence.source(conn, svc, grant, "work_meeting", sid, "UTC")
                assert value["content"]["text"] == "00:05 You: " + raw.decode()

            @asynccontextmanager
            async def live_scope(_svc, _grant, required):
                assert required == EVIDENCE_SCOPE
                async with svc.tx(owner) as conn:
                    yield conn

            monkeypatch.setattr(evidence, "read_scope", live_scope)
            app = FastAPI()
            app.include_router(evidence.router)
            app.dependency_overrides[services] = lambda: svc
            app.dependency_overrides[delegated] = lambda: grant
            http = httpx2.ASGITransport(app=app)
            base = "/v1/xruby/work-evidence"
            today = datetime.now(UTC).date()
            period = {"start": today.isoformat(), "end": (today + timedelta(days=1)).isoformat()}
            async with httpx2.AsyncClient(transport=http, base_url="https://coruby.test") as client:
                result = await client.get(base, params={"kind": "work_meeting", **period})
                assert result.status_code == 200, result.text
                assert "unexportable" not in result.text
                seen = result.json()["items"][0]["source"]
                assert seen["id"] == str(sid)
                selected = base + f"/work_meeting/{sid}"
                params = {"revision": seen["revision"], "expected_hash": seen["source_hash"]}
                assert (await client.get(selected, params=params)).status_code == 200
                params["expected_hash"] = "f" * 64
                assert (await client.get(selected, params=params)).status_code == 409
                assert (await client.get(base, params={"kind": "work_context"})).status_code == 422
                assert (await client.get(base, params={"kind": "work_item"})).status_code == 403
            await admin.execute(
                "insert into app.session_writer_claims(session_id,generation,writer_id,"
                "actor_account_id)"
                " values($1,2,$2,$3)",
                sid,
                uuid4(),
                editor,
            )
            async with svc.tx(owner) as conn:
                with pytest.raises(HTTPException, match="unavailable"):
                    await evidence.source(conn, svc, grant, "work_meeting", sid, "UTC")
            saved = await employers.put_log(
                employer, day, employers.LogIn(text=raw.decode()), svc, owner
            )
            log_id = UUID(saved["id"])
            async with user_tx(pool, uid, actor_account_id=editor) as conn:
                await conn.execute(
                    "update app.work_logs set content_sha256=$2 where id=$1", log_id, "d" * 64
                )
            async with svc.tx(owner) as conn:
                value = await evidence.source(conn, svc, grant, "work_log", log_id, "UTC")
                assert value["content"]["provenance"] == "user_report"
            historical = uuid4()
            await admin.execute(
                "insert into app.work_logs(id,user_id,employer_id,day,text_enc,key_version,"
                "content_sha256,status) values($1,$2,$3,$4,$5,1,$6,'saved')",
                historical,
                uid,
                employer,
                day - timedelta(days=1),
                raw,
                "e" * 64,
            )
            async with svc.tx(owner) as conn:
                old = await evidence.source(conn, svc, grant, "work_log", historical, "UTC")
                assert old["content"]["provenance"] == "profile_log_author_unrecorded"
                assert old["source_hash"] != value["source_hash"]
            service_stub.tx = lambda _: user_tx(pool, uid, actor_account_id=editor)
            await employers.put_log(
                employer, day, employers.LogIn(text="The editor wrote another log."), svc, owner
            )
            async with user_tx(pool, uid, actor_account_id=uid) as conn:
                with pytest.raises(HTTPException, match="unavailable"):
                    await evidence.source(conn, svc, grant, "work_log", log_id, "UTC")
        finally:
            await pool.close()
            await admin.close()
