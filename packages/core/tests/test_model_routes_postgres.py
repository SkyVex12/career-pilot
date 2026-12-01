import asyncio
from uuid import uuid4

import asyncpg
import pytest

from copilot_core.db import create_pool
from copilot_core.model_routes import (
    ModelRouteUpdate,
    RouteConflict,
    read_route_state,
    save_route_state,
)
from copilot_core.teststack import as_role, temp_database


@pytest.mark.stack
async def test_concurrent_writers_retry_reset_and_reader_permissions():
    async with temp_database("model_routes") as url:
        api = await create_pool(as_role(url, "app_api"), 1, 3)
        try:

            async def save(update, actor="staff-1"):
                async with api.acquire() as conn:
                    return await save_route_state(conn, update, actor)

            def change(profile):
                return ModelRouteUpdate(
                    request_id=uuid4(),
                    reason="Compare answer quality",
                    expected_revision=0,
                    overrides={"deep": profile},
                )

            choices = [change("terra-fast"), change("sol-ultrafast")]
            results = await asyncio.gather(
                *(save(choice) for choice in choices), return_exceptions=True
            )
            assert sum(isinstance(result, RouteConflict) for result in results) == 1
            winner = choices[
                next(i for i, result in enumerate(results) if not isinstance(result, Exception))
            ]
            assert (await save(winner)).revision == 1
            with pytest.raises(RouteConflict):
                await save(winner, "other-staff")

            for role in ("app_worker", "app_gateway"):
                reader = await create_pool(as_role(url, role), 1, 1)
                try:
                    async with reader.acquire() as conn:
                        assert (await read_route_state(conn)).overrides == winner.overrides
                        with pytest.raises(asyncpg.InsufficientPrivilegeError):
                            await conn.execute("UPDATE app.model_route_policy SET overrides='{}'")
                        with pytest.raises(asyncpg.InsufficientPrivilegeError):
                            await conn.fetch("SELECT * FROM app.model_route_changes")
                finally:
                    await reader.close()
            reset = ModelRouteUpdate(
                request_id=uuid4(),
                reason="Restore deployment defaults",
                expected_revision=1,
                overrides={},
            )
            assert (await save(reset)).revision == 2
            assert (await save(winner)).overrides == {}
            noop = reset.model_copy(update={"expected_revision": 2, "request_id": uuid4()})
            assert (await save(noop)).revision == 2
            async with api.acquire() as conn, conn.transaction():
                # The API has to enter its explicit administrator transaction to see audit rows.
                assert await conn.fetchval("SELECT count(*) FROM app.model_route_changes") == 0
                await conn.execute("SELECT set_config('app.manage_model_routes','1',true)")
                rows = await conn.fetch("SELECT * FROM app.model_route_changes ORDER BY created_at")
                assert len(rows) == 3
                assert rows[0]["actor"] == "staff-1"
                assert rows[1]["previous_overrides"] == winner.overrides
                assert rows[1]["reason"] == reset.reason
                assert rows[2]["applied_revision"] == rows[2]["expected_revision"] == 2
        finally:
            await api.close()
