"""The REST API against the local stack: auth and first login, settings, uploads, jobs and
interviews, sessions with decrypted outputs, the user's audio, usage and account deletion."""

import hashlib
import json
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import asyncpg
import httpx2
import pytest
from pydantic import SecretStr

from copilot_api import data_cache
from copilot_api.testing import Api
from copilot_core import jobs, keys
from copilot_core.auth import Principal
from copilot_core.crypto import segment_row_id
from copilot_core.document_limits import DOC_TYPE, DOCX_TYPE, MAX_OFFICE_BYTES
from copilot_core.logs import ContextFilter
from copilot_core.storage import me_audio_key

pytestmark = pytest.mark.stack


async def test_auth_is_required_and_first_login_creates_the_user(api: Api) -> None:
    assert (await api.client.get("/v1/me")).status_code == 401
    bad = await api.client.get("/v1/me", headers={"Authorization": "Bearer nope"})
    assert bad.status_code == 401
    uid, h = api.user("Alex Doe")
    r = await api.client.get("/v1/me", headers=h)
    assert r.status_code == 200
    me = r.json()
    assert me["id"] == str(uid)
    assert me["display_name"] == "Alex Doe"
    assert me["email"] == f"{uid.hex}@example.com"
    assert me["plan"] == "free"
    assert await api.admin.fetchval("select count(*) from app.users where id = $1", uid) == 1
    await api.client.get("/v1/me", headers=h)  # the second request creates nothing
    assert await api.admin.fetchval("select count(*) from app.users where id = $1", uid) == 1


async def test_first_login_without_email_is_refused(api: Api) -> None:
    uid = uuid.uuid4()
    api.verifier.principals["no-email"] = Principal(uid, "x", None, email=None)
    r = await api.client.get("/v1/me", headers={"Authorization": "Bearer no-email"})
    assert r.status_code == 403


async def test_the_api_connects_as_app_api_under_rls(api: Api) -> None:
    async with api.svc.pool.acquire() as conn:
        assert await conn.fetchval("select current_user") == "app_api"
        # No user set (missing, or empty on a reused pooled connection): fails closed.
        with pytest.raises(asyncpg.PostgresError):
            await conn.fetch("select * from app.users")


async def test_patch_settings(api: Api) -> None:
    _, h = api.user()
    r = await api.client.patch("/v1/me", headers=h, json={"display_name": "Alex D."})
    assert r.status_code == 200, r.text
    assert r.json()["display_name"] == "Alex D."
    r = await api.client.patch(
        "/v1/me/settings",
        headers=h,
        json={"standup_time": "09:30", "timezone": "Europe/Berlin",
              "consent": {"store_transcript": True}},
    )  # fmt: skip
    assert r.status_code == 200, r.text
    r = await api.client.patch("/v1/me/settings", headers=h, json={"retention_days": 30})
    assert r.json()["settings"] == {
        "standup_time": "09:30",
        "timezone": "Europe/Berlin",
        "consent": {"store_transcript": True},
        "retention_days": 30,
    }
    r = await api.client.patch("/v1/me/settings", headers=h, json={"standup_time": None})
    assert "standup_time" not in r.json()["settings"]
    for bad in ({"timezone": "Mars/Base"}, {"standup_time": "9:30"}, {"retention_days": 0},
                {"unknown": 1}):  # fmt: skip
        assert (await api.client.patch("/v1/me/settings", headers=h, json=bad)).status_code == 422
    # Each path takes only its own fields.
    r = await api.client.patch("/v1/me", headers=h, json={"settings": {"retention_days": 7}})
    assert r.status_code == 422
    r = await api.client.patch("/v1/me", headers=h, json={"retention_days": 7})
    assert r.status_code == 422
    r = await api.client.patch("/v1/me/settings", headers=h, json={"display_name": "X"})
    assert r.status_code == 422
    assert (await api.client.get("/v1/me", headers=h)).json()["display_name"] == "Alex D."


async def upload_document(
    api: Api, h: dict[str, str], body: bytes, kind: str = "resume", **metadata: str
) -> str:
    r = await api.client.post(
        "/v1/documents",
        headers=h,
        json={"kind": kind, "content_type": "text/markdown", "size_bytes": len(body),
              "sha256": hashlib.sha256(body).hexdigest(), **metadata},
    )  # fmt: skip
    assert r.status_code == 201, r.text
    data = r.json()
    upload = data["upload"]
    assert upload["method"] == "PUT"
    async with httpx2.AsyncClient() as s3:  # straight to S3 with the presigned URL
        put = await s3.put(upload["url"], content=body, headers=upload["headers"])
        assert put.status_code == 200, put.text
    return data["document_id"]


async def test_interview_documents_stay_in_their_setup_and_can_be_removed(api: Api) -> None:
    _, owner = api.user()
    _, other = api.user()
    role = await api.client.post(
        "/v1/applications",
        headers=owner,
        json={"company": "Acme", "role": "Designer", "jd_text": "Design new products."},
    )
    assert role.status_code == 201, role.text
    role_id = role.json()["id"]
    api.take("pack.build")  # The new application's background build uses the shared test queue.
    body = b"Discuss the portfolio and project constraints."
    general = await upload_document(api, owner, body, "interview_document", label="Portfolio.md")
    scoped = await upload_document(
        api, owner, body, "interview_document", label="Brief.md", application_id=role_id
    )
    uploads = [(scoped, "Brief.md", role_id), (general, "Portfolio.md", None)]
    for doc_id, label, role_scope in uploads:
        response = await api.client.post(f"/v1/documents/{doc_id}/ingest", headers=owner)
        assert response.status_code == 202
        doc = response.json()
        assert doc["status"] == "ingesting"
        assert (doc["label"], doc["application_id"]) == (label, role_scope)
        assert doc["resume_version_id"] is None
    assert (await api.client.get("/v1/documents", headers=other)).json()["documents"] == []
    assert (await api.client.delete(f"/v1/documents/{scoped}", headers=other)).status_code == 404
    removed = await api.client.delete(f"/v1/applications/{role_id}", headers=owner)
    assert removed.status_code == 204, removed.text
    listed = (await api.client.get("/v1/documents", headers=owner)).json()["documents"]
    assert [(d["id"], d["label"], d["application_id"]) for d in listed] == [
        (general, "Portfolio.md", None)
    ]
    assert (await api.client.delete(f"/v1/documents/{general}", headers=owner)).status_code == 204
    assert (await api.client.get("/v1/documents", headers=owner)).json()["documents"] == []


async def test_interview_replacement_requires_the_same_owner_scope_and_logical_file(
    api: Api,
) -> None:
    _, owner = api.user()
    _, other = api.user()
    role = await api.client.post(
        "/v1/applications",
        headers=owner,
        json={"company": "Acme", "role": "Designer", "jd_text": "Design new products."},
    )
    assert role.status_code == 201, role.text
    role_id = role.json()["id"]
    api.take("pack.build")
    slot = await upload_document(
        api, owner, b"Original", "interview_document", application_id=role_id
    )
    general = await upload_document(api, owner, b"General", "interview_document")
    metadata = {
        "kind": "interview_document",
        "replace_document_id": slot,
        "content_type": "text/plain",
        "size_bytes": 1,
        "sha256": "0" * 64,
    }
    for headers, updates, expected in [
        (owner, {}, 404),
        (owner, {"replace_document_id": general, "application_id": role_id}, 404),
        (other, {"replace_document_id": general}, 404),
        (owner, {"kind": "resume"}, 422),
    ]:
        r = await api.client.post("/v1/documents", headers=headers, json={**metadata, **updates})
        assert r.status_code == expected, r.text
    accepted = await api.client.post(
        "/v1/documents", headers=owner, json={**metadata, "application_id": role_id}
    )
    assert accepted.status_code == 201, accepted.text
    candidate = accepted.json()["document_id"]
    nested = await api.client.post(
        "/v1/documents",
        headers=owner,
        json={**metadata, "application_id": role_id, "replace_document_id": candidate},
    )
    assert nested.status_code == 404
    assert (await api.client.delete(f"/v1/documents/{candidate}", headers=owner)).status_code == 404
    removed = await api.client.delete(f"/v1/applications/{role_id}", headers=owner)
    assert removed.status_code == 204, removed.text
    assert (
        await api.admin.fetchval(
            "select count(*) from app.documents where id=any($1::uuid[])",
            [uuid.UUID(slot), uuid.UUID(candidate)],
        )
        == 0
    )


@pytest.mark.parametrize(("content_type", "extension"), [(DOC_TYPE, "doc"), (DOCX_TYPE, "docx")])
async def test_word_interview_upload_preserves_file_type_and_schedules_extraction(
    api: Api, content_type: str, extension: str
) -> None:
    uid, headers = api.user()
    body = b"\x00\x01\xffInterview briefing"
    label = f"Panel notes.{extension}"
    doc = await upload_document(
        api, headers, body, "interview_document", content_type=content_type, label=label
    )
    key = f"uploads/{uid}/documents/{doc}.{extension}"
    obj = await api.svc.store.head(key)
    assert obj is not None
    assert obj["ContentType"] == content_type
    assert await api.svc.store.get(key) == body
    response = await api.client.post(f"/v1/documents/{doc}/ingest", headers=headers)
    assert response.status_code == 202, response.text
    assert response.json()["content_type"] == content_type
    assert response.json()["label"] == label
    assert any(job["payload"] == {"document_id": doc} for job in api.take("memory.extract"))


async def test_word_upload_kind_and_actual_size_are_checked(api: Api) -> None:
    uid, headers = api.user()
    body = {"content_type": DOC_TYPE, "size_bytes": 1, "sha256": "0" * 64}
    for kind in ("resume", "job_description", "other", "linkedin_export"):
        r = await api.client.post("/v1/documents", headers=headers, json={**body, "kind": kind})
        assert r.status_code == 422, r.text
    body["kind"] = "interview_document"
    r = await api.client.post(
        "/v1/documents", headers=headers, json={**body, "size_bytes": MAX_OFFICE_BYTES + 1}
    )
    assert r.status_code == 413
    r = await api.client.post("/v1/documents", headers=headers, json=body)
    assert r.status_code == 201
    doc = r.json()["document_id"]
    key = f"uploads/{uid}/documents/{doc}.doc"
    await api.svc.store.put(key, bytes(MAX_OFFICE_BYTES + 1), DOC_TYPE)
    r = await api.client.post(f"/v1/documents/{doc}/ingest", headers=headers)
    assert r.status_code == 413


async def test_document_upload_and_ingest(api: Api) -> None:
    uid, h = api.user()
    body = b"# Alex Doe\nSenior Backend Engineer at Acme, 2021 to now.\n"
    r = await api.client.post(
        "/v1/documents",
        headers=h,
        json={"kind": "resume", "content_type": "text/markdown", "size_bytes": len(body),
              "sha256": hashlib.sha256(body).hexdigest()},
    )  # fmt: skip
    early = r.json()["document_id"]
    assert (await api.client.post(f"/v1/documents/{early}/ingest", headers=h)).status_code == 409
    doc = await upload_document(api, h, body)
    key = await api.admin.fetchval("select s3_key from app.documents where id = $1", uuid.UUID(doc))
    assert key.startswith(f"uploads/{uid}/documents/")
    r = await api.client.post(f"/v1/documents/{doc}/ingest", headers=h)
    assert r.status_code == 202
    assert r.json()["status"] == "ingesting"
    # A resume upload is the base resume version's content: resume.extract reads it.
    [job] = api.take("resume.extract")
    version = await api.admin.fetchval(
        "select id from app.resume_versions where user_id = $1 and kind = 'base'", uid
    )
    assert job["payload"] == {
        "resume_version_id": str(version),
        "content_sha256": hashlib.sha256(body).hexdigest(),
        "resume_revision_id": str(
            await api.admin.fetchval(
                "select current_revision_id from app.resume_versions where id=$1", version
            )
        ),
    }
    assert job["user_id"] == str(uid)
    assert r.json()["resume_version_id"] == str(version)
    listed = (await api.client.get("/v1/documents", headers=h)).json()
    assert {d["id"]: d["status"] for d in listed["documents"]} == {
        doc: "ingesting",  # until memory.extract ends
        early: "uploaded",
    }
    assert listed["digest"] is None
    # Asking again changes nothing and queues nothing.
    assert (await api.client.post(f"/v1/documents/{doc}/ingest", headers=h)).status_code == 202
    assert api.take("resume.extract") == []
    # A document the worker could not read is uploaded again, not re-ingested.
    await api.admin.execute(
        "update app.documents set status = 'failed' where id = $1", uuid.UUID(doc)
    )
    assert (await api.client.post(f"/v1/documents/{doc}/ingest", headers=h)).status_code == 409
    # Once the worker wrote the digest, the list says so.
    await api.svc.valkey.set(
        keys.digest(uid),
        json.dumps({"schema": "digest.v1", "version": "sha256:" + "cd" * 32, "text": "x",
                    "refs": {}, "built_at": "2026-10-06T10:00:00Z"}),
    )  # fmt: skip
    listed = (await api.client.get("/v1/documents", headers=h)).json()
    assert listed["digest"] == {
        "version": "sha256:" + "cd" * 32, "built_at": "2026-10-06T10:00:00Z", "facts": 0,
    }  # fmt: skip
    # Another user cannot see or ingest it.
    _, other = api.user()
    assert (await api.client.post(f"/v1/documents/{doc}/ingest", headers=other)).status_code == 404
    # Limits.
    too_big = {
        "kind": "resume",
        "content_type": "text/plain",
        "size_bytes": 10**9,
        "sha256": "0" * 64,
    }
    assert (await api.client.post("/v1/documents", headers=h, json=too_big)).status_code == 413
    exe = {**too_big, "size_bytes": 10, "content_type": "application/x-msdownload"}
    assert (await api.client.post("/v1/documents", headers=h, json=exe)).status_code == 422


async def test_tampered_presigned_url_is_refused_by_s3(api: Api) -> None:
    _, h = api.user()
    body = b"resume"
    r = await api.client.post(
        "/v1/documents",
        headers=h,
        json={"kind": "resume", "content_type": "text/plain", "size_bytes": 6,
              "sha256": hashlib.sha256(body).hexdigest()},
    )  # fmt: skip
    url = r.json()["upload"]["url"].replace("/documents/", "/documents/other-")
    async with httpx2.AsyncClient() as s3:
        put = await s3.put(url, content=body, headers={"Content-Type": "text/plain"})
    assert put.status_code == 403


async def test_jobs_interviews_and_their_packs(api: Api) -> None:
    uid, h = api.user()
    await api.svc.valkey.set(
        keys.digest(uid),
        json.dumps(
            {"schema": "digest.v1", "version": "sha256:" + "ab" * 32, "text": "x", "refs": {}}
        ),
    )
    r = await api.client.post(
        "/v1/jobs",
        headers=h,
        json={"company": "Globex", "title": "Staff Engineer", "description": "Payments."},
    )
    assert r.status_code == 201
    job = r.json()
    [build] = api.take("pack.build")
    assert build["payload"]["context"] == f"job:{job['id']}"
    tag = jobs.embedding_tag(api.svc.settings.embedding_model_id)
    # No resume version yet: no digest ("none"), then the pairing (no version, the JD, rev 0).
    key = build["idempotency_key"]
    assert key.startswith(f"pack.build:{uid}:job:{job['id']}:none:{tag}:none:")
    assert key.endswith(":r0")

    listed = (await api.client.get("/v1/jobs", headers=h)).json()["jobs"]
    assert [j["pack"] for j in listed] == [None]
    pack_id = str(uuid.uuid4())
    pack = {"schema": "session_pack.v1", "pack_id": pack_id, "user_id": str(uid),
            "mode": "interview", "built_at": "2026-10-06T10:00:00Z", "digest_version": "x",
            "context": {"round": "technical"}, "prepared_answers": [
                {"question": "Q?", "talking_points": ["a"]}]}  # fmt: skip
    await api.svc.valkey.set(keys.pack(uid, pack_id), json.dumps(pack))
    await api.svc.valkey.hset(keys.pack_index(uid), mapping={f"job:{job['id']}": pack_id})
    listed = (await api.client.get("/v1/jobs", headers=h)).json()["jobs"]
    assert listed[0]["pack"]["available"] is True
    assert listed[0]["pack"]["prepared_answers"] == 1

    starts = (datetime.now(UTC) + timedelta(days=2)).isoformat()
    r = await api.client.post(
        "/v1/interviews", headers=h,
        json={"job_id": job["id"], "round": "technical", "starts_at": starts},
    )  # fmt: skip
    assert r.status_code == 201, r.text
    interview = r.json()
    [build] = api.take("pack.build")
    assert build["payload"]["context"] == f"interview:{interview['id']}"
    assert build["payload"]["due_at"].startswith(starts[:16].replace("+00:00", ""))
    assert (interview["company"], interview["title"]) == (job["company"], job["title"])
    [listed_interview] = (await api.client.get("/v1/interviews", headers=h)).json()["interviews"]
    assert listed_interview["company"] == job["company"]
    assert listed_interview["pack"]["available"] is False
    assert listed_interview["pack"]["operation_state"] == "queued"
    # A job of another user is not found; a naive start time is refused.
    _, other = api.user()
    r = await api.client.post(
        "/v1/interviews", headers=other,
        json={"job_id": job["id"], "round": "technical", "starts_at": starts},
    )  # fmt: skip
    assert r.status_code == 404
    r = await api.client.post(
        "/v1/interviews", headers=h,
        json={"job_id": job["id"], "round": "technical", "starts_at": "2026-10-08T10:00:00"},
    )  # fmt: skip
    assert r.status_code == 422


async def seed_session(api: Api, uid: uuid.UUID, *, ended: bool = True, outputs: bool = True,
                       store_transcript: bool = True, minutes: int = 10) -> uuid.UUID:  # fmt: skip
    sid = uuid.uuid4()
    started = datetime.now(UTC) - timedelta(hours=1)
    await api.admin.execute(
        "insert into app.sessions (id, user_id, mode, store_transcript, started_at, ended_at,"
        " billed_seconds, platform) values ($1, $2, 'interview', $3, $4, $5, $6, 'zoom')",
        sid,
        uid,
        store_transcript,
        started,
        started + timedelta(minutes=minutes) if ended else None,
        minutes * 60 if ended else 0,
    )
    async with api.svc.tx(Principal(uid, "x", None)) as conn:
        if store_transcript:
            for seg_id, (channel, text) in enumerate(
                [("them", "Why Globex?"), ("me", "Payments.")]
            ):
                enc, v = await api.svc.crypto.encrypt(
                    conn, uid, "transcript_segments", segment_row_id(sid, channel, seg_id), text
                )
                await conn.execute(
                    "insert into app.transcript_segments (session_id, channel, seg_id, user_id,"
                    " start_ms, end_ms, text_enc, key_version) values ($1,$2,$3,$4,$5,$6,$7,$8)",
                    sid, channel, seg_id, uid, seg_id * 1000, seg_id * 1000 + 900, enc, v,
                )  # fmt: skip
        if outputs:
            oid = uuid.uuid4()
            enc, v = await api.svc.crypto.encrypt(
                conn, uid, "session_outputs", str(oid), "Went well."
            )
            await conn.execute(
                "insert into app.session_outputs (id, session_id, user_id, kind, content_enc,"
                " key_version) values ($1, $2, $3, 'summary', $4, $5)",
                oid, sid, uid, enc, v,
            )  # fmt: skip
            await conn.execute(
                "update app.sessions set outputs_ready_at = now() where id = $1", sid
            )
    return sid


async def test_legacy_follow_up_is_excluded_from_session_and_ask_sources(api: Api, monkeypatch):
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    sid = await seed_session(api, uid)
    retired = uuid.uuid4()
    cipher, version = await api.svc.crypto.encrypt(
        api.admin, uid, "session_outputs", str(retired), "A previously written email"
    )
    await api.admin.execute(
        "insert into app.session_outputs (id,session_id,user_id,kind,content_enc,key_version)"
        " values ($1,$2,$3,'follow_up_email',$4,$5)",
        retired, sid, uid, cipher, version,
    )  # fmt: skip

    path = f"/v1/sessions/{sid}"
    make_etag = data_cache.validator
    with monkeypatch.context() as previous:
        previous.setattr(
            data_cache, "validator", lambda version, *parts: make_etag("data-v1", *parts)
        )
        old = await api.client.get(path, headers=headers)
    detail = await api.client.get(path, headers={**headers, "If-None-Match": old.headers["etag"]})
    assert detail.status_code == 200
    assert detail.json()["outputs"] == {"summary": "Went well."}
    hidden = await api.client.get(f"/v1/ask/sources/summary/{retired}", headers=headers)
    assert hidden.status_code == 404
    summary = await api.admin.fetchval(
        "select id from app.session_outputs where session_id=$1 and kind='summary'", sid
    )
    citation = await api.client.get(f"/v1/ask/sources/summary/{summary}", headers=headers)
    assert citation.status_code == 200
    assert citation.json()["content"] == "Went well."


async def test_sessions_list_detail_transcript_and_delete(api: Api) -> None:
    uid, h = api.user()
    await api.client.get("/v1/me", headers=h)
    ready = await seed_session(api, uid)
    processing = await seed_session(api, uid, outputs=False)
    listed = (await api.client.get("/v1/sessions", headers=h)).json()["sessions"]
    assert {s["id"]: s["status"] for s in listed} == {
        str(ready): "ready",
        str(processing): "processing",
    }
    detail = (await api.client.get(f"/v1/sessions/{ready}", headers=h)).json()
    assert detail["outputs"] == {"summary": "Went well."}
    assert detail["status"] == "ready"
    transcript = (await api.client.get(f"/v1/sessions/{ready}/transcript", headers=h)).json()
    assert [(s["channel"], s["text"]) for s in transcript["segments"]] == [
        ("them", "Why Globex?"), ("me", "Payments."),
    ]  # fmt: skip
    assert all("speaker_id" not in s for s in transcript["segments"])  # legacy rows
    _, other = api.user()
    assert (await api.client.get(f"/v1/sessions/{ready}", headers=other)).status_code == 404
    assert (await api.client.delete(f"/v1/sessions/{ready}", headers=other)).status_code == 404

    await api.svc.store.put(me_audio_key(uid, ready), b"audio", "audio/wav")
    assert (await api.client.delete(f"/v1/sessions/{ready}", headers=h)).status_code == 204
    for table in ("sessions", "transcript_segments", "session_outputs"):
        column = "id" if table == "sessions" else "session_id"
        n = await api.admin.fetchval(f"select count(*) from app.{table} where {column} = $1", ready)
        assert n == 0, table
    assert await api.svc.store.head(me_audio_key(uid, ready)) is None


@pytest.mark.parametrize("strategy", [None, "adaptive_on_demand"])
async def test_a_replay_is_what_the_overlay_showed(api: Api, strategy: str | None) -> None:
    uid, h = api.user()
    await api.client.get("/v1/me", headers=h)
    sid = await seed_session(api, uid)
    started = await api.admin.fetchval("select started_at from app.sessions where id = $1", sid)
    kept, dropped = uuid.uuid4(), uuid.uuid4()
    async with api.svc.tx(Principal(uid, "x", None)) as conn:
        await conn.execute(
            "update app.transcript_segments set speaker_id = 2 where session_id = $1"
            " and channel = 'them'",
            sid,
        )
        for qid, keep, text in ((kept, True, "Why Globex?"), (dropped, False, "Why?")):
            enc, v = await api.svc.crypto.encrypt(conn, uid, "questions", str(qid), text)
            await conn.execute(
                "insert into app.questions (id, session_id, user_id, text_enc, key_version, type,"
                " addressed_to_user, speculative_kept, detected_at)"
                " values ($1, $2, $3, $4, $5, 'behavioral', true, $6, $7)",
                qid, sid, uid, enc, v, keep, started + timedelta(milliseconds=1500),
            )  # fmt: skip
        for pass_, model, text in (("fast", "prepared", "- Payments"), ("deep", "m", "Because.")):
            aid = uuid.uuid4()
            enc, v = await api.svc.crypto.encrypt(conn, uid, "answers", str(aid), text)
            await conn.execute(
                "insert into app.answers (id, question_id, user_id, pass, model, tier, text_enc,"
                " key_version, latency_ms, feedback) values ($1, $2, $3, $4, $5, 'standard',"
                " $6, $7, $8::jsonb, 'up')",
                aid, kept, uid, pass_, model, enc, v,
                json.dumps({"answer_strategy": strategy} if strategy else {}),
            )  # fmt: skip
    r = await api.client.get(f"/v1/sessions/{sid}/replay", headers=h)
    assert r.status_code == 200, r.text
    replay = r.json()
    assert replay["segments"][0]["speaker_id"] == 2
    assert "speaker_id" not in replay["segments"][1]
    assert [(s["channel"], s["text"], s["start_ms"]) for s in replay["segments"]] == [
        ("them", "Why Globex?", 0), ("me", "Payments.", 1000),
    ]  # fmt: skip
    [q] = replay["questions"]
    assert (q["id"], q["text"], q["type"], q["offset_ms"]) == (str(kept), "Why Globex?",
                                                               "behavioral", 1500)  # fmt: skip
    assert q["feedback"] == "up"
    assert q.get("answer_strategy") == strategy
    assert (q["fast"]["text"], q["fast"]["source"]) == ("- Payments", "prepared")
    assert (q["deep"]["text"], q["deep"]["source"]) == ("Because.", "model")
    _, other = api.user()
    assert (await api.client.get(f"/v1/sessions/{sid}/replay", headers=other)).status_code == 404


async def test_a_live_session_is_reported_and_cannot_be_deleted(api: Api) -> None:
    uid, h = api.user()
    sid = uuid.uuid4()
    await api.svc.valkey.hset(keys.sess_state(sid), mapping={
        "user_id": str(uid), "status": "active", "mode": "standup", "store_transcript": "1",
        "started_at": datetime.now(UTC).isoformat(),
    })  # fmt: skip
    detail = (await api.client.get(f"/v1/sessions/{sid}", headers=h)).json()
    assert detail["status"] == "live"
    assert (await api.client.delete(f"/v1/sessions/{sid}", headers=h)).status_code == 409


async def test_no_audio_upload_after_the_call(api: Api) -> None:
    """The gateway transcribes the user's mic live; the upload routes are gone."""
    uid, h = api.user()
    await api.client.get("/v1/me", headers=h)
    sid = await seed_session(api, uid, outputs=False)
    for path in ("me-audio", "me-audio/complete"):
        r = await api.client.post(f"/v1/sessions/{sid}/{path}", headers=h, json={})
        assert r.status_code in (404, 405)
    assert api.take("me_audio.transcribe") == []


async def test_usage_and_account_deletion(api: Api) -> None:
    uid, h = api.user()
    await api.client.get("/v1/me", headers=h)
    await seed_session(api, uid, minutes=10)
    await seed_session(api, uid, minutes=5, outputs=False)
    await seed_session(api, uid, ended=False)  # live: not billed yet
    usage = (await api.client.get("/v1/usage", headers=h)).json()
    assert usage["live_seconds"] == 900
    assert usage["live_minutes"] == 15
    assert usage["sessions"] == 2
    assert (await api.client.get("/v1/usage?month=2026-13", headers=h)).status_code == 422

    r = await api.client.delete("/v1/me", headers=h)
    assert r.status_code == 202
    [job] = api.take("user.delete")
    assert job["idempotency_key"] == f"user.delete:{uid}"


async def test_cognito_tokens_end_to_end(api: Api) -> None:
    """The Cognito verifier behind the same interface, with a locally generated key pair."""
    import time

    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa
    from jwt.algorithms import RSAAlgorithm

    from copilot_core.auth import CognitoVerifier, JwksCache

    issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Local"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = {**json.loads(RSAAlgorithm.to_jwk(key.public_key())), "kid": "k1", "alg": "RS256"}

    async def fetch(url: str) -> dict[str, Any]:
        return {"keys": [jwk]}

    verifier = CognitoVerifier(issuer, ["desktop"], JwksCache(f"{issuer}/jwks", fetch=fetch))
    uid = uuid.uuid4()
    now = int(time.time())
    claims = {"sub": str(uid), "iss": issuer, "client_id": "desktop", "token_use": "access",
              "iat": now, "exp": now + 600, "username": "sam",
              "email": "sam@example.com"}  # fmt: skip
    token = jwt.encode(claims, key, "RS256", headers={"kid": "k1"})
    expired = jwt.encode({**claims, "exp": now - 120}, key, "RS256", headers={"kid": "k1"})
    previous = api.svc.verifier
    api.svc.verifier = verifier
    try:
        r = await api.client.get("/v1/me", headers={"Authorization": f"Bearer {token}"})
        assert r.status_code == 200, r.text
        assert r.json()["email"] == "sam@example.com"
        assert r.json()["id"] == str(uid)
        r = await api.client.get("/v1/me", headers={"Authorization": f"Bearer {expired}"})
        assert r.status_code == 401
        assert "expired" in r.json()["detail"]
    finally:
        api.svc.verifier = previous


async def test_request_lines_name_the_session_and_user(api: Api, caplog) -> None:
    # CloudWatch filters on session_id: requests under /v1/sessions/{id} carry it, and every
    # authenticated request carries the user id.
    uid, h = api.user()
    await api.client.get("/v1/me", headers=h)
    sid = await seed_session(api, uid)
    caplog.set_level(logging.INFO, logger="copilot_api")
    caplog.handler.addFilter(ContextFilter())
    await api.client.get(f"/v1/sessions/{sid}", headers=h)
    await api.client.get("/v1/sessions", headers=h)
    lines = {r.getMessage().rsplit(" ", 1)[0]: r for r in caplog.records}
    one = lines[f"GET /v1/sessions/{sid} 200"]
    assert (getattr(one, "session_id", None), getattr(one, "user_id", None)) == (str(sid), str(uid))
    listing = lines["GET /v1/sessions 200"]
    assert getattr(listing, "session_id", None) is None


async def test_auth_config_tells_the_app_how_to_sign_in(api: Api) -> None:
    # No token needed: the desktop app asks before it has one. Without email sign-in the
    # answers are exactly what installed apps have always been given (test_email_auth.py has
    # the answer with it).
    saved, saved_email = api.svc.settings, api.svc.email
    api.svc.email = None
    try:
        api.svc.settings = saved.model_copy(update={
            "auth": "cognito", "cognito_client_ids": ["client123"],
            "cognito_domain": "https://copilot-x.auth.us-east-1.amazoncognito.com/",
        })  # fmt: skip
        body = (await api.client.get("/v1/auth/config")).json()
        assert body == {
            "provider": "cognito", "client_id": "client123",
            "domain": "https://copilot-x.auth.us-east-1.amazoncognito.com",
            "scopes": ["openid", "email", "profile"],
        }  # fmt: skip
        api.svc.settings = saved.model_copy(update={
            "auth": "google", "google_client_ids": ["123-abc.apps.googleusercontent.com"],
            "google_client_secret": SecretStr("GOCSPX-desktop"), "google_allowed_emails": ["a@b.c"],
        })  # fmt: skip
        body = (await api.client.get("/v1/auth/config")).json()
        assert body == {
            "provider": "google", "client_id": "123-abc.apps.googleusercontent.com",
            "client_secret": "GOCSPX-desktop", "scopes": ["openid", "email", "profile"],
            "authorize_url": "https://accounts.google.com/o/oauth2/v2/auth",
            "token_url": "https://oauth2.googleapis.com/token",
            "revoke_url": "https://oauth2.googleapis.com/revoke",
            "bearer": "id_token",
            "authorize_params": {"access_type": "offline", "prompt": "consent"},
        }  # fmt: skip
        assert "a@b.c" not in str(body)  # the allow-list stays on the server
        api.svc.settings = saved.model_copy(update={"auth": "dev"})
        assert (await api.client.get("/v1/auth/config")).json() == {"provider": "dev"}
    finally:
        api.svc.settings, api.svc.email = saved, saved_email


async def test_session_notes_are_encrypted_owned_and_independent_of_transcript(api: Api) -> None:
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    sid = await seed_session(api, uid, store_transcript=False)
    path = f"/v1/sessions/{sid}"
    assert (await api.client.get(path, headers=headers)).json()["notes"] == ""
    notes = "Ask about the team.\nFollow up on Monday."
    saved = await api.client.put(f"{path}/notes", headers=headers, json={"text": notes})
    assert saved.status_code == 200
    assert saved.json() == {"notes": notes}
    row = await api.admin.fetchrow(
        "select notes_enc, notes_key_version from app.sessions where id = $1", sid
    )
    assert row is not None
    assert row["notes_key_version"] is not None
    assert notes.encode() not in bytes(row["notes_enc"])
    assert (await api.client.get(path, headers=headers)).json()["notes"] == notes
    _, other = api.user()
    assert (await api.client.get(path, headers=other)).status_code == 404
    denied = await api.client.put(f"{path}/notes", headers=other, json={"text": "overwrite"})
    assert denied.status_code == 404
    assert (await api.client.put(f"{path}/notes", json={"text": "anonymous"})).status_code == 401
    assert (await api.client.get(path, headers=headers)).json()["notes"] == notes
    cleared = await api.client.put(f"{path}/notes", headers=headers, json={"text": ""})
    assert cleared.status_code == 200
    assert (await api.client.get(path, headers=headers)).json()["notes"] == ""
    assert await api.admin.fetchval("select notes_enc from app.sessions where id = $1", sid) is None
    await api.client.put(f"{path}/notes", headers=headers, json={"text": notes})
    assert (await api.client.delete(path, headers=headers)).status_code == 204
    assert (await api.client.get(path, headers=headers)).status_code == 404


async def test_session_notes_reject_long_invalid_and_live_requests(api: Api) -> None:
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    sid = await seed_session(api, uid)
    path = f"/v1/sessions/{sid}/notes"
    for body in ({"text": "x" * 20_001}, {"text": None}, {"text": "ok", "owner": "other"}):
        assert (await api.client.put(path, headers=headers, json=body)).status_code == 422
    live = await seed_session(api, uid, ended=False, outputs=False)
    assert (
        await api.client.put(
            f"/v1/sessions/{live}/notes", headers=headers, json={"text": "still talking"}
        )
    ).status_code == 409
    assert (
        await api.client.put(
            f"/v1/sessions/{uuid.uuid4()}/notes", headers=headers, json={"text": "missing"}
        )
    ).status_code == 404


async def test_history_names_come_from_each_calls_saved_context(api: Api) -> None:
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    application, interview, employer = (uuid.uuid4() for _ in range(3))
    await api.admin.execute(
        "insert into app.applications(id,user_id,role,company,jd_text)"
        " values($1,$2,'Senior Frontend Engineer','SpinQuest','')",
        application,
        uid,
    )
    await api.admin.execute(
        "insert into app.interviews(id,user_id,job_id,round,starts_at)"
        " values($1,$2,$3,'technical',now())",
        interview,
        uid,
        application,
    )
    await api.admin.execute(
        "insert into app.employers(id,user_id,title,name)"
        " values($1,$2,'Product Designer','AssetPanda')",
        employer,
        uid,
    )
    direct, scheduled, meeting, unnamed = (uuid.uuid4() for _ in range(4))
    await api.admin.executemany(
        "insert into app.sessions(id,user_id,mode,job_id,interview_id,employer_id,title,"
        " store_transcript,started_at,ended_at) values($1,$2,$3,$4,$5,$6,$7,false,now(),now())",
        [
            (direct, uid, "interview", application, None, None, None),
            (scheduled, uid, "interview", None, interview, None, None),
            (meeting, uid, "meeting", None, None, employer, "Design review"),
            (unnamed, uid, "interview", None, None, None, None),
        ],
    )
    rows = (await api.client.get("/v1/sessions", headers=headers)).json()["sessions"]
    assert {s["id"]: (s["title"], s["job_title"], s["company"]) for s in rows} == {
        str(direct): (None, "Senior Frontend Engineer", "SpinQuest"),
        str(scheduled): (None, "Senior Frontend Engineer", "SpinQuest"),
        str(meeting): ("Design review", "Product Designer", "AssetPanda"),
        str(unnamed): (None, None, None),
    }
    path = f"/v1/sessions/{scheduled}"
    detail = await api.client.get(path, headers=headers)
    assert detail.json()["job_title"] == "Senior Frontend Engineer"
    await api.admin.execute(
        "update app.applications set role='Staff Engineer' where id=$1", application
    )
    updated = await api.client.get(
        path, headers={**headers, "If-None-Match": detail.headers["etag"]}
    )
    assert updated.status_code == 304
    assert (await api.client.get(path, headers=headers)).json()[
        "job_title"
    ] == "Senior Frontend Engineer"

    # A legacy live session may have only its gateway interview ID; resolve it for its owner.
    live = uuid.uuid4()
    await api.svc.valkey.set(keys.user_active_session(uid), str(live))
    await api.svc.valkey.hset(
        keys.sess_state(live),
        mapping={
            "user_id": str(uid),
            "status": "active",
            "mode": "interview",
            "interview_id": str(interview),
        },
    )
    [active] = (await api.client.get("/v1/sessions/live", headers=headers)).json()["sessions"]
    assert (active["job_title"], active["company"]) == ("Staff Engineer", "SpinQuest")
    # A current live call uses its admitted parent, even without those links in gateway state.
    await api.admin.execute("update app.sessions set ended_at=null where id=$1", meeting)
    await api.svc.valkey.set(keys.user_active_session(uid), str(meeting))
    await api.svc.valkey.hset(
        keys.sess_state(meeting),
        mapping={
            "user_id": str(uid),
            "status": "active",
            "mode": "meeting",
            "writer_generation": "1",
        },
    )
    [active] = (await api.client.get("/v1/sessions/live", headers=headers)).json()["sessions"]
    assert active["title"] == "Design review"
    assert (active["job_title"], active["company"]) == ("Product Designer", "AssetPanda")
    _, other = api.user()
    assert (await api.client.get("/v1/sessions", headers=other)).json()["sessions"] == []
    assert (await api.client.get(path, headers=other)).status_code == 404

    identity = path + "/interview-identity"
    corrected = await api.client.patch(identity, headers=headers, json={"role": "  Lead Engineer "})
    assert corrected.status_code == 200, corrected.text
    assert corrected.json() == {"job_title": "Lead Engineer", "company": "SpinQuest"}
    assert (
        await api.client.patch(identity, headers=other, json={"role": "Hidden"})
    ).status_code == 404
    assert (await api.client.patch(identity, headers=headers, json={})).status_code == 422
    assert (
        await api.client.patch(identity, headers=headers, json={"company": "x" * 201})
    ).status_code == 422
    assert (
        await api.client.patch(
            f"/v1/sessions/{meeting}/interview-identity",
            headers=headers,
            json={"company": "Wrong mode"},
        )
    ).status_code == 409
    fresh = await api.client.get(path, headers={**headers, "If-None-Match": detail.headers["etag"]})
    assert fresh.status_code == 200
    assert fresh.json()["job_title"] == "Lead Engineer"
    assert fresh.json()["interview_id"] == str(interview)
    await api.admin.execute("delete from app.applications where id=$1", application)
    assert (await api.client.get(path, headers=headers)).json()["company"] == "SpinQuest"
    rows = (await api.client.get("/v1/sessions?include_mock=true", headers=headers)).json()[
        "sessions"
    ]
    kept = next(s for s in rows if s["id"] == str(direct))
    assert (kept["job_title"], kept["company"], kept["job_id"]) == (
        "Senior Frontend Engineer",
        "SpinQuest",
        None,
    )
    clear = await api.client.patch(identity, headers=headers, json={"company": "   "})
    assert clear.json() == {"job_title": "Lead Engineer", "company": None}


async def test_history_title_preserves_the_session_topic_and_interview_identity(api: Api) -> None:
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    sid = await seed_session(api, uid, store_transcript=False, outputs=False)
    await api.admin.execute(
        "update app.sessions set title='Technical panel', interview_role='Engineer',"
        " interview_company='Northwind' where id=$1", sid,
    )  # fmt: skip
    detail_url = f"/v1/sessions/{sid}"
    title_url = detail_url + "/title"
    original = await api.client.get(detail_url, headers=headers)
    assert original.json()["history_title"] is None
    result = await api.client.patch(title_url, headers=headers, json={"title": "  Round two  "})
    assert result.status_code == 200
    assert result.json() == {"history_title": "Round two"}
    updated = await api.client.get(
        detail_url, headers={**headers, "If-None-Match": original.headers["etag"]}
    )
    assert updated.status_code == 200
    saved = updated.json()
    assert (saved["history_title"], saved["title"], saved["job_title"], saved["company"]) == (
        "Round two",
        "Technical panel",
        "Engineer",
        "Northwind",
    )
    [listed] = (await api.client.get("/v1/sessions?include_mock=true", headers=headers)).json()[
        "sessions"
    ]
    assert listed["history_title"] == "Round two"
    assert (
        await api.client.patch(title_url, headers=headers, json={"title": "Round two"})
    ).status_code == 200
    assert (
        await api.client.get(
            detail_url, headers={**headers, "If-None-Match": updated.headers["etag"]}
        )
    ).status_code == 304
    for clear in ("  ", None):
        assert (
            await api.client.patch(title_url, headers=headers, json={"title": clear})
        ).json() == {"history_title": None}
    restored = (await api.client.get(detail_url, headers=headers)).json()
    assert restored["history_title"] is None
    assert restored["title"] == "Technical panel"
    for invalid in ({}, {"title": "a" * 201}, {"title": "Example", "role": "other"}):
        assert (await api.client.patch(title_url, headers=headers, json=invalid)).status_code == 422
    _, other = api.user()
    assert (
        await api.client.patch(title_url, headers=other, json={"title": "hidden"})
    ).status_code == 404


async def test_history_uses_the_resume_pinned_when_the_interview_started(api: Api) -> None:
    uid, headers = api.user()
    await api.client.get("/v1/me", headers=headers)
    no_resume = await seed_session(api, uid, store_transcript=False, outputs=False)
    app_id = uuid.uuid4()
    await api.admin.execute(
        "insert into app.applications(id,user_id,role,company,jd_text)"
        " values($1,$2,'Analyst','Example','')", app_id, uid,
    )  # fmt: skip
    await api.admin.executemany(
        "insert into app.resume_versions(id,user_id,kind,application_id,label,source,text_enc,"
        " key_version,content_sha256) values($1,$2,$3,$4,'Resume','text',$5,1,'fixture')",
        [
            (uuid.uuid4(), uid, kind, job, b"fixture")
            for kind, job in (("base", None), ("tailored", app_id))
        ],
    )
    general = await seed_session(api, uid, store_transcript=False, outputs=False)
    linked = uuid.uuid4()
    await api.admin.execute(
        "insert into app.sessions(id,user_id,job_id,mode,store_transcript,started_at,ended_at)"
        " values($1,$2,$3,'interview',false,now(),now())", linked, uid, app_id,
    )  # fmt: skip

    rows = (await api.client.get("/v1/sessions?include_mock=true", headers=headers)).json()[
        "sessions"
    ]
    assert {row["id"]: row["resume_kind"] for row in rows} == {
        str(no_resume): None,
        str(general): "base",
        str(linked): "tailored",
    }
    path = f"/v1/sessions/{linked}"
    detail = await api.client.get(path, headers=headers)
    assert detail.json()["resume_kind"] == "tailored"
    await api.admin.execute("delete from app.applications where id=$1", app_id)
    after = await api.client.get(path, headers={**headers, "If-None-Match": detail.headers["etag"]})
    assert after.status_code == 200
    assert after.json()["resume_kind"] is None
    assert after.json()["job_title"] == "Analyst"


async def test_interview_identity_respects_workspace_and_private_session_access(api: Api) -> None:
    owner, owner_headers = api.user()
    member, member_headers = api.user()
    for headers in [owner_headers, member_headers]:
        assert (await api.client.get("/v1/me", headers=headers)).status_code == 200
    await api.admin.execute(
        "insert into app.profiles(id,user_id,career_os_user_id,name) values($1,$2,$3,'Shared')",
        owner, member, f"shared-{owner}",
    )  # fmt: skip
    await api.admin.execute(
        "insert into app.workspace_memberships(workspace_id,account_id,role)"
        " values($1,$2,'viewer')",
        owner, member,
    )  # fmt: skip
    sid = uuid.uuid4()
    await api.admin.execute(
        "insert into app.sessions(id,user_id,mode,store_transcript,started_at,ended_at)"
        " values($1,$2,'interview',false,now(),now())", sid, owner,
    )  # fmt: skip
    member_profile = {**member_headers, "X-Copilot-Profile": str(owner)}
    url = f"/v1/sessions/{sid}/interview-identity"
    correction = {"role": "Planner", "company": "Example"}
    detail = f"/v1/sessions/{sid}"
    viewer = await api.client.get(detail, headers=member_profile)
    assert viewer.json()["can_edit_interview_identity"] is False
    assert (await api.client.patch(url, headers=member_profile, json=correction)).status_code == 403
    assert (
        await api.client.patch(detail + "/title", headers=member_profile, json={"title": "test"})
    ).status_code == 403
    await api.admin.execute(
        "update app.workspace_memberships set role='editor'"
        " where workspace_id=$1 and account_id=$2",
        owner, member,
    )  # fmt: skip
    promoted = await api.client.get(
        detail, headers={**member_profile, "If-None-Match": viewer.headers["etag"]}
    )
    assert promoted.status_code == 200
    assert promoted.json()["can_edit_interview_identity"] is True
    assert (await api.client.patch(url, headers=member_profile, json=correction)).json() == {
        "job_title": "Planner",
        "company": "Example",
    }
    await api.admin.execute(
        "update app.sessions set private_context_account_id=$2 where id=$1", sid, owner
    )
    assert (
        await api.client.patch(url, headers=member_profile, json={"role": None})
    ).status_code == 404
    assert (
        await api.client.patch(detail + "/title", headers=member_profile, json={"title": "test"})
    ).status_code == 404
    await api.admin.execute("update app.sessions set ended_at=null where id=$1", sid)
    assert (await api.client.patch(url, headers=owner_headers, json=correction)).status_code == 409
    assert (
        await api.client.patch(detail + "/title", headers=owner_headers, json={"title": "test"})
    ).status_code == 409
    await api.admin.execute(
        "update app.sessions set ended_at=now(), mode='meeting' where id=$1", sid
    )
    assert (
        await api.client.patch(detail + "/title", headers=owner_headers, json={"title": "test"})
    ).status_code == 409
