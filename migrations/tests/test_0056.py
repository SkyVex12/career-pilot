"""Upgrade populated sessions, preserving only unambiguous interview identity."""

from pathlib import Path
from shutil import copyfile
from uuid import uuid4

import asyncpg
import pytest

from copilot_core import teststack
from copilot_core.migrate import apply

pytestmark = pytest.mark.stack


async def test_backfill_explicit_context_and_owned_tailored_revision(tmp_path: Path, monkeypatch):
    current = teststack.MIGRATIONS
    for path in current.glob("*.sql"):
        if path.name[:4] < "0056":
            copyfile(path, tmp_path / path.name)
    monkeypatch.setattr(teststack, "MIGRATIONS", tmp_path)
    async with teststack.temp_database("copilot_interview_upgrade") as url:
        conn = await asyncpg.connect(url)
        try:
            owner, job, other, tailored, base, scheduled = (uuid4() for _ in range(6))
            await conn.execute(
                "insert into app.accounts(id,email,display_name) values($1,$2,'Test')",
                owner, f"{owner}@example.invalid",
            )  # fmt: skip
            await conn.executemany(
                "insert into app.applications(id,user_id,role,company,jd_text)"
                " values($1,$2,$3,$4,'')",
                [(job, owner, "Engineer", "Aster"), (other, owner, "Designer", "Clover")],
            )
            await conn.executemany(
                "insert into app.resume_versions(id,user_id,kind,application_id,label,source,"
                "text_enc,key_version,content_sha256) values($1,$2,$3,$4,'Fixture','text',$5,1,$6)",
                [
                    (base, owner, "base", None, b"fixture", "0" * 64),
                    (tailored, owner, "tailored", job, b"fixture", "1" * 64),
                ],
            )
            await conn.execute(
                "insert into app.interviews(id,user_id,job_id,round,starts_at)"
                " values($1,$2,$3,'technical',now())", scheduled, owner, other,
            )  # fmt: skip
            direct, legacy, by_round, general = (uuid4() for _ in range(4))
            await conn.executemany(
                "insert into app.sessions(id,user_id,mode,store_transcript,started_at,ended_at,"
                "job_id,interview_id)"
                " values($1,$2,'interview',false,now(),now(),$3,$4)",
                [
                    (direct, owner, job, None),
                    (legacy, owner, job, None),
                    (by_round, owner, None, scheduled),
                    (general, owner, None, None),
                ],
            )
            await conn.execute("update app.sessions set job_id=null where id=$1", legacy)
            await apply(url, current)
            rows = await conn.fetch("select id,interview_role,interview_company from app.sessions")
            assert {r["id"]: (r["interview_role"], r["interview_company"]) for r in rows} == {
                direct: ("Engineer", "Aster"),
                legacy: ("Engineer", "Aster"),
                by_round: ("Designer", "Clover"),
                general: (None, None),
            }
            await conn.execute("delete from app.applications where id=$1", job)
            assert (
                await conn.fetchval(
                    "select interview_company from app.sessions where id=$1", legacy
                )
                == "Aster"
            )
        finally:
            await conn.close()
