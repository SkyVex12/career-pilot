"""The overlay notebook follows its signed-in owner across calls and shared workspaces."""

import asyncio
from uuid import uuid4

import pytest

from copilot_api.testing import Api
from copilot_core import profiles
from copilot_core.auth import Principal
from copilot_core.db import user_tx

pytestmark = pytest.mark.stack
URL = "/v1/me/overlay-notes"


async def test_private_notes_follow_the_account_and_are_encrypted(api: Api) -> None:
    owner, headers = api.user()
    other, other_headers = api.user()
    assert (await api.client.get(URL)).status_code == 401
    for uid, auth in ((owner, headers), (other, other_headers)):
        result = await api.client.get(URL, headers=auth)
        assert result.json() == {"account_id": str(uid), "limit": 30, "notes": []}
        assert "no-store" in result.headers["cache-control"]

    person = str(uuid4())
    workspace = await profiles.ensure(api.svc.pool, Principal(owner, "Owner", None), person, "Ada")
    assert (
        await profiles.ensure(api.svc.pool, Principal(other, "Other", None), person, "Ada")
        == workspace
    )
    shared = {**headers, "x-copilot-profile": str(workspace)}
    other_shared = {**other_headers, "x-copilot-profile": str(workspace)}
    nid = str(uuid4())
    data = {
        "account_id": str(owner),
        "id": nid,
        "title": "Phone screen",
        "body": "Ask about on-call.",
    }
    response = await api.client.post(URL, headers=shared, json=data)
    assert response.status_code == 200, response.text
    saved = response.json()
    assert saved == {
        "id": nid,
        "title": data["title"],
        "body": data["body"],
        "revision": 1,
        "updated_at": saved["updated_at"],
    }
    assert (await api.client.post(URL, headers=headers, json=data)).json() == saved
    assert (
        await api.client.post(URL, headers=headers, json={**data, "body": "Changed"})
    ).status_code == 409
    api.svc.crypto.forget(owner)
    assert (await api.client.get(URL, headers=headers)).json()["notes"] == [saved]
    assert (await api.client.get(URL, headers=other_shared)).json()["notes"] == []

    # Requests still in flight from the previous sign-in must never be applied to another account.
    edit = {"account_id": str(owner), "revision": 1, "title": "Title", "body": "Body"}
    item = f"{URL}/{nid}"
    assert (
        await api.client.get(URL, headers=other_shared, params={"account_id": str(owner)})
    ).status_code == 409
    assert (await api.client.post(URL, headers=other_shared, json=data)).status_code == 409
    assert (await api.client.put(item, headers=other_shared, json=edit)).status_code == 409
    assert (
        await api.client.delete(
            item, headers=other_shared, params={"account_id": str(owner), "revision": 1}
        )
    ).status_code == 409
    assert (
        await api.client.put(item, headers=other_shared, json={**edit, "account_id": str(other)})
    ).status_code == 404

    async with user_tx(api.svc.pool, workspace, actor_account_id=other) as conn:
        assert not await conn.fetch("select * from app.overlay_notes")
    row = await api.admin.fetchrow(
        "select content_enc, key_version from app.overlay_notes where account_id=$1", owner
    )
    assert row is not None
    assert data["body"].encode() not in row["content_enc"]
    assert data["title"].encode() not in row["content_enc"]
    assert await api.admin.fetchval(
        "select 1 from app.account_keys where account_id=$1 and version=$2",
        owner,
        row["key_version"],
    )
    # Reproduce the ownership transfer and final deletion performed by the deletion job.
    async with api.admin.transaction():
        await api.admin.execute(
            "update app.workspace_memberships set role='owner'"
            " where workspace_id=$1 and account_id=$2",
            workspace,
            other,
        )
        await api.admin.execute("delete from app.workspaces where id=$1", owner)
        await api.admin.execute("delete from app.accounts where id=$1", owner)
    assert not await api.admin.fetchval(
        "select 1 from app.overlay_notes where account_id=$1", owner
    )


async def test_concurrent_edits_preserve_saved_notes_and_limit(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    uid, headers = api.user()
    monkeypatch.setattr(api, "process_accepted_work", False)
    base = {"account_id": str(uid), "title": "", "body": ""}
    first = {**base, "id": str(uuid4())}
    second = {**base, "id": str(uuid4())}
    assert (await api.client.post(URL, headers=headers, json=first)).status_code == 200
    assert (await api.client.post(URL, headers=headers, json=second)).status_code == 200
    item = f"{URL}/{first['id']}"
    edit = {**base, "revision": 1, "title": "My questions"}
    results = await asyncio.gather(
        *(
            api.client.put(item, headers=headers, json={**edit, "body": draft})
            for draft in ("First draft.", "Second draft.")
        )
    )
    assert sorted(result.status_code for result in results) == [200, 409]
    winner = next(result.json() for result in results if result.status_code == 200)
    assert winner["revision"] == 2
    notes = (await api.client.get(URL, headers=headers)).json()["notes"]
    assert notes[0] == winner
    assert notes[1]["id"] == second["id"]
    params = {"account_id": str(uid), "revision": "1"}
    assert (await api.client.delete(item, headers=headers, params=params)).status_code == 409
    assert (
        await api.client.put(item, headers=headers, json={**edit, "body": "x" * 50_001})
    ).status_code == 422

    # Put 29 notes on the account, then race for the final slot.
    for _ in range(27):
        result = await api.client.post(URL, headers=headers, json={**base, "id": str(uuid4())})
        assert result.status_code == 200, result.text
    creates = await asyncio.gather(
        *(
            api.client.post(URL, headers=headers, json={**base, "id": str(uuid4())})
            for _ in range(2)
        )
    )
    assert sorted(result.status_code for result in creates) == [200, 409]
    assert (await api.client.post(URL, headers=headers, json=second)).status_code == 200
    assert len((await api.client.get(URL, headers=headers)).json()["notes"]) == 30
    assert (
        await api.client.delete(item, headers=headers, params={**params, "revision": "2"})
    ).json() == {"deleted": True}
    remaining = (await api.client.get(URL, headers=headers)).json()["notes"]
    assert len(remaining) == 29
    assert first["id"] not in {note["id"] for note in remaining}
