from pathlib import Path
from shutil import copyfile
from uuid import uuid4

import asyncpg
import pytest

from copilot_core import teststack
from copilot_core.migrate import apply


@pytest.mark.stack
async def test_existing_work_connector_and_queued_question_keep_their_fixed_agent(
    tmp_path: Path, monkeypatch
):
    migrations = teststack.MIGRATIONS
    for path in migrations.glob("*.sql"):
        if path.name[:4] < "0074":
            copyfile(path, tmp_path / path.name)
    monkeypatch.setattr(teststack, "MIGRATIONS", tmp_path)
    async with teststack.temp_database("work_project_agents_upgrade") as url:
        conn = await asyncpg.connect(url)
        try:
            owner, project, question = uuid4(), uuid4(), uuid4()
            await conn.execute(
                "insert into app.accounts(id,email,display_name) "
                "values($1,'legacy@example.test','Legacy')",
                owner,
            )
            await conn.execute(
                """insert into app.work_connectors
                (id,account_id,description_enc,key_version,agent,device_token_hash)
                values($1,$2,$3,1,'claude',$4)""",
                project,
                owner,
                b"saved labels",
                b"token hash",
            )
            await conn.execute(
                """insert into app.work_connector_questions
                (connector_id,account_id,id,question_enc,question_key_version)
                values($1,$2,$3,$4,1)""",
                project,
                owner,
                question,
                b"saved question",
            )
            assert "0074_work_connector_chat_agents" in await apply(url, migrations)
            row = await conn.fetchrow(
                """select c.agent,c.host_agents_digest,c.description_enc,
                          q.agent_id,q.question_enc,q.status
                from app.work_connectors c
                join app.work_connector_questions q on c.id=q.connector_id
                where c.id=$1 and q.id=$2""",
                project,
                question,
            )
            assert row is not None
            assert tuple(row) == (
                "claude",
                None,
                b"saved labels",
                None,
                b"saved question",
                "queued",
            )
            assert await apply(url, migrations) == []
        finally:
            await conn.close()
