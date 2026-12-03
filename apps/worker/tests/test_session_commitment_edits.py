from datetime import date

import pytest

from copilot_core.ids import uuid7
from copilot_worker.sessionlog import replace_session_commitments
from copilot_worker.testing import Stack

pytestmark = pytest.mark.stack


async def test_reprocessing_preserves_edited_session_commitments(stack: Stack) -> None:
    uid = await stack.new_user()
    eid, earlier, sid = uuid7(), uuid7(), uuid7()
    day = date(2026, 10, 19)
    async with stack.ctx.user(uid) as conn:
        await conn.execute(
            "insert into app.employers (id, user_id, name, title) "
            "values ($1, $2, 'Acme', 'Engineer')",
            eid,
            uid,
        )
        await replace_session_commitments(
            conn, uid, eid, earlier, day, [{"text": "Keep closed"}, {"text": "Owner reopened"}]
        )
        older = {
            r["title"]: r["id"]
            for r in await conn.fetch(
                "select id, title from app.memory_nodes where employer_id=$1", eid
            )
        }
        closable = {"n:keep": older["Keep closed"], "n:reopen": older["Owner reopened"]}
        assert await replace_session_commitments(
            conn,
            uid,
            eid,
            sid,
            day,
            [{"text": "Send migration notes"}, {"text": "Obsolete automatic commitment"}],
            list(closable),
            closable,
        ) == (2, 2)

        correction = {
            "edited": True,
            "extracted_as": "Send migration notes",
            "state": "done",
            "closed_by": None,
            "last_sync_source": {"label": "Release owner"},
        }
        fact_id = await conn.fetchval(
            "update app.memory_nodes set title='Publish approved notes',"
            " summary='Confirmed at launch', body=body || $2 where employer_id=$1"
            " and title='Send migration notes' returning id",
            eid,
            correction,
        )
        await conn.execute(
            "update app.memory_nodes set body=body || $2 where id=$1",
            older["Keep closed"],
            {"edited": True},
        )
        await conn.execute(
            "update app.memory_nodes set body=body || $2 where id=$1",
            older["Owner reopened"],
            {"edited": True, "state": "open", "closed_by": None},
        )

        assert await replace_session_commitments(
            conn,
            uid,
            eid,
            sid,
            day,
            [
                {"text": "Send migration notes"},
                {"text": "Publish approved notes"},
                {"text": "Follow up"},
            ],
            ["n:reopen"],
            closable,
            reprocessing=True,
        ) == (1, 0)
        rows = await conn.fetch(
            "select id, title, summary, body, source from app.memory_nodes where employer_id=$1",
            eid,
        )
        by_title = {r["title"]: r for r in rows}
        assert len(rows) == 4
        assert set(by_title) == {
            "Publish approved notes",
            "Follow up",
            "Keep closed",
            "Owner reopened",
        }
        edited = by_title["Publish approved notes"]
        assert (edited["id"], edited["summary"]) == (fact_id, "Confirmed at launch")
        assert edited["source"] == {"type": "session", "ref": str(sid)}
        assert edited["body"] == {
            **correction,
            "due_date": "",
            "session_id": str(sid),
        }
        assert by_title["Keep closed"]["body"]["closed_by"] == str(sid)
        assert by_title["Keep closed"]["body"]["state"] == "done"
        assert by_title["Owner reopened"]["body"]["state"] == "open"

        # A later standup can still close the commitment when the owner reports completion.
        assert await replace_session_commitments(
            conn,
            uid,
            eid,
            uuid7(),
            day,
            [],
            ["n:reopen"],
            closable,
        ) == (0, 1)
