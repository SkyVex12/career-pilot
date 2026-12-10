"""The Career-OS link (ARCHITECTURE.md, "Career-OS link"): connect with a one-time code, search
and pull on demand, pull again after a change, disconnect on both sides. Career-OS is a fake
answering with the contract fixture's shapes (copilot_api.testing.FakeCareerOs)."""

import asyncio
import copy
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest

from copilot_api import tracker_pages
from copilot_api.routes import practice
from copilot_api.testing import Api, FakeCareerOs
from copilot_api.tracker_pages import lookup_batches
from copilot_core.careeros import CareerOsError
from copilot_core.teststack import MIGRATIONS

pytestmark = pytest.mark.stack


@pytest.fixture
def fake(api: Api) -> Iterator[FakeCareerOs]:
    fake = FakeCareerOs()
    api.svc.career_os = fake.client()
    api.jobs.sent.clear()
    try:
        yield fake
    finally:
        api.svc.career_os = None


async def connect(api: Api, fake: FakeCareerOs, h: dict[str, str], user: str = "u1") -> None:
    r = await api.client.post("/v1/career-os/connect", headers=h,
                              json={"code": fake.code_for(user)})  # fmt: skip
    assert r.status_code == 201, r.text


async def pull(api: Api, h: dict[str, str], cos_id: str = "app_acme_1") -> dict[str, Any]:
    r = await api.client.post(f"/v1/career-os/applications/{cos_id}/pull", headers=h)
    assert r.status_code == 200, r.text
    return r.json()


async def test_connect_with_a_one_time_code(api: Api, fake: FakeCareerOs) -> None:
    uid, h = api.user()
    assert (await api.client.get("/v1/career-os/connection", headers=h)).json() == {
        "connected": False, "available": True, "required": False}  # fmt: skip
    r = await api.client.post("/v1/career-os/connect", headers=h, json={"code": "WRONG-CODE"})
    assert r.status_code == 400
    code = fake.code_for("u1")
    r = await api.client.post("/v1/career-os/connect", headers=h, json={"code": code.lower()})
    assert r.status_code == 201, r.text
    conn = r.json()
    assert conn["connected"] is True
    assert conn["user"] == {"id": "u1", "name": "Alex Doe"}
    # The token is sealed with the user's data key.
    [token] = fake.tokens
    sealed = await api.admin.fetchval(
        "select token_enc from app.integrations where user_id = $1 and provider = 'career_os'", uid
    )
    assert token.encode() not in bytes(sealed)
    # The code is single use, and one account has one link.
    r = await api.client.post("/v1/career-os/connect", headers=h, json={"code": code})
    assert r.status_code == 409
    _, other = api.user()
    r = await api.client.post("/v1/career-os/connect", headers=other, json={"code": code})
    assert r.status_code == 400


async def test_search_and_pull_then_pull_again(api: Api, fake: FakeCareerOs) -> None:
    uid, h = api.user()
    await connect(api, fake, h)
    r = await api.client.get("/v1/career-os/applications", headers=h, params={"q": "acme"})
    assert r.status_code == 200, r.text
    [item] = r.json()["items"]
    assert (item["id"], item["company"], item["stage"], item["resume"]) == (
        "app_acme_1", "Acme Payments", "interview", "tailored")  # fmt: skip
    assert item["pulled"] is None

    app = await pull(api, h)
    assert app["pulled"] == "new"
    fields = (app["company"], app["role"], app["stage"], app["source_site"], app["note"])
    assert fields == ("Acme Payments", "Senior Backend Engineer", "interview", "LinkedIn",
                      "Referred by Sam")  # fmt: skip
    assert app["jd_text"].startswith("Acme Payments is hiring")
    assert app["career_os"]["application_id"] == "app_acme_1"
    assert app["resume"]["kind"] == "tailored"
    version = uuid.UUID(app["resume"]["version_id"])
    row = await api.admin.fetchrow(
        "select source, career_os_ref, file_content_type, text_enc,file_s3_key,current_revision_id "
        "from app.resume_versions"
        " where id = $1",
        version,
    )
    assert row is not None
    assert (row["source"], row["career_os_ref"], row["file_content_type"]) == (
        "career_os", "resume_version:rv20261001090000", "application/pdf")  # fmt: skip
    assert b"zero downtime" not in bytes(row["text_enc"])  # sealed
    stored = await api.svc.store.get(row["file_s3_key"])
    assert stored is not None
    assert fake.pdf not in stored  # the file is sealed too
    r = await api.client.get(f"/v1/resumes/{version}/file", headers=h)
    assert r.content == fake.pdf
    assert len(api.take("resume.extract")) == 1
    assert len(api.take("pack.build")) == 1

    # Unchanged in Career-OS: search says so.
    [item] = (await api.client.get("/v1/career-os/applications", headers=h)).json()["items"]
    assert item["pulled"]["application_id"] == app["id"]
    assert item["pulled"]["changed"] is False

    # It changes in Career-OS (a later stage and a new JD): search and status show it; nothing
    # here changed on its own.
    detail = fake.apps["u1"]["app_acme_1"]
    detail["application"]["stage"] = "offer"
    detail["job_description"]["text"] = "Acme Payments: Staff Engineer now."
    [item] = (await api.client.get("/v1/career-os/applications", headers=h)).json()["items"]
    assert item["pulled"]["changed"] is True
    status = (await api.client.get("/v1/career-os/applications/app_acme_1/status",
                                   headers=h)).json()  # fmt: skip
    assert status["changed"] is True
    here = (await api.client.get(f"/v1/applications/{app['id']}", headers=h)).json()
    assert here["stage"] == "interview"

    # An interview and a manual pairing with the base stay through a pull again.
    await api.client.post("/v1/resumes", headers=h, json={"kind": "base", "text": "My base"})
    base = (await api.client.get("/v1/resumes", headers=h)).json()["base"]
    await api.client.patch(f"/v1/applications/{app['id']}", headers=h,
                           json={"resume_version_id": base["id"]})  # fmt: skip
    starts = (datetime.now(UTC) + timedelta(days=2)).isoformat()
    interview = {"job_id": app["id"], "round": "technical", "starts_at": starts}
    r = await api.client.post("/v1/interviews", headers=h, json=interview)
    assert r.status_code == 201
    api.jobs.sent.clear()
    again = await pull(api, h)
    assert again["pulled"] == "again"
    assert again["id"] == app["id"]
    assert (again["stage"], again["jd_text"]) == ("offer", "Acme Payments: Staff Engineer now.")
    assert again["resume"]["version_id"] == base["id"]
    assert again["resume"]["manual"] is True
    assert api.take("resume.extract") == []  # the resume did not change: not read again
    assert (
        await api.admin.fetchval(
            "select current_revision_id from app.resume_versions where id=$1", version
        )
        == row["current_revision_id"]
    )
    contexts = sorted(m["payload"]["context"].split(":")[0] for m in api.take("pack.build"))
    assert contexts == ["interview", "job"]  # the new JD rebuilds the packs
    [item] = (await api.client.get("/v1/career-os/applications", headers=h)).json()["items"]
    assert item["pulled"]["changed"] is False
    assert (
        await api.admin.fetchval("select count(*) from app.applications where user_id = $1", uid)
        == 1
    )

    # The resume changes in Career-OS: pulling again replaces the pulled copy, same version.
    detail["resume_version"]["text"] += "- New bullet\n"
    again = await pull(api, h)
    [extract] = api.take("resume.extract")
    assert extract["payload"]["resume_version_id"] == str(version)


async def test_base_resume_when_career_os_has_no_version(api: Api, fake: FakeCareerOs) -> None:
    for who, cos_id in (("u1", "app_acme_1"), ("u2", "app_other_1")):
        fake.apps[who][cos_id]["resume_version"] = None
    # No base here yet: the Career-OS base becomes this account's base.
    _, h = api.user()
    await connect(api, fake, h)
    app = await pull(api, h)
    assert app["resume"]["kind"] == "base"
    # An account with its own base keeps it; the Career-OS base is this application's own.
    _, h2 = api.user()
    await api.client.post("/v1/resumes", headers=h2, json={"kind": "base", "text": "Mine"})
    await connect(api, fake, h2, "u2")  # another person (one person's accounts share a base)
    app = await pull(api, h2, "app_other_1")
    assert app["resume"]["kind"] == "tailored"
    assert app["resume"]["label"].startswith("HubRuby base resume")
    base = (await api.client.get("/v1/resumes", headers=h2)).json()["base"]
    assert base["source"] == "text"


async def test_tokens_read_only_their_own_career_os_user(api: Api, fake: FakeCareerOs) -> None:
    _, a = api.user()
    _, b = api.user()
    await connect(api, fake, a, "u1")
    # B has no link: nothing to search or pull.
    assert (await api.client.get("/v1/career-os/applications", headers=b)).status_code == 409
    assert (await api.client.post("/v1/career-os/applications/app_acme_1/pull",
                                  headers=b)).status_code == 409  # fmt: skip
    await connect(api, fake, b, "u2")
    ids = [i["id"] for i in (await api.client.get("/v1/career-os/applications",
                                                  headers=b)).json()["items"]]  # fmt: skip
    assert ids == ["app_other_1"]
    # B's token cannot read A's Career-OS application.
    r = await api.client.post("/v1/career-os/applications/app_acme_1/pull", headers=b)
    assert r.status_code == 404
    await pull(api, a)
    assert (await api.client.get("/v1/applications", headers=b)).json()["applications"] == []


async def test_a_user_link_lists_only_its_user(api: Api, fake: FakeCareerOs) -> None:
    _, h = api.user()
    await connect(api, fake, h, "u1")
    conn = (await api.client.get("/v1/career-os/connection", headers=h)).json()
    assert (conn["account_type"], conn["user"]["id"]) == ("user", "u1")
    r = await api.client.get("/v1/career-os/users", headers=h)
    assert r.status_code == 200, r.text
    assert r.json()["items"] == [{"id": "u1", "name": "Alex Doe"}]
    [item] = (await api.client.get("/v1/career-os/applications", headers=h,
                                   params={"user_id": "u1"})).json()["items"]  # fmt: skip
    assert (item["id"], item["user"]) == ("app_acme_1", {"id": "u1", "name": "Alex Doe"})
    r = await api.client.get("/v1/career-os/applications", headers=h, params={"user_id": "u2"})
    assert r.status_code == 404


async def test_an_admin_link_reads_its_users_and_filters_by_user(
    api: Api, fake: FakeCareerOs
) -> None:
    uid, h = api.user()
    await connect(api, fake, h, "a1")
    conn = (await api.client.get("/v1/career-os/connection", headers=h)).json()
    assert (conn["account_type"], conn["user"]) == ("admin", {"id": "a1", "name": "Dana Admin"})
    users = (await api.client.get("/v1/career-os/users", headers=h)).json()["items"]
    assert users == [{"id": "u1", "name": "Alex Doe"}, {"id": "u2", "name": "Blair Roe"}]

    items = (await api.client.get("/v1/career-os/applications", headers=h)).json()["items"]
    assert {i["id"]: i["user"]["id"] for i in items} == {"app_acme_1": "u1", "app_other_1": "u2"}
    get = lambda who: api.client.get(  # noqa: E731
        "/v1/career-os/applications", headers=h, params={"user_id": who}
    )
    assert [i["id"] for i in (await get("u2")).json()["items"]] == ["app_other_1"]
    # A user not linked to the admin is out of reach, and ids are checked before Career-OS.
    assert (await get("u3")).status_code == 404
    assert (await api.client.post("/v1/career-os/applications/app_hooli_1/pull",
                                  headers=h)).status_code == 404  # fmt: skip
    assert (await get("../users")).status_code == 422

    # Each pull lands in its Career-OS user's profile (made on the first pull), with that
    # user's base resume as the profile's base; the account itself gets nothing.
    first = await pull(api, h, "app_other_1")
    assert first["resume"]["kind"] == "base"
    fake.apps["u1"]["app_acme_1"]["resume_version"] = None
    second = await pull(api, h, "app_acme_1")
    assert second["resume"]["kind"] == "base"
    owned = {r["career_os_user_id"]: r["id"] for r in await api.admin.fetch(
        "select id, career_os_user_id from app.profiles where user_id = $1", uid)}  # fmt: skip
    assert set(owned) == {"u1", "u2"}
    assert (first["profile_id"], second["profile_id"]) == (str(owned["u2"]), str(owned["u1"]))
    assert (await api.client.get("/v1/resumes", headers=h)).json()["base"] is None
    assert (await api.client.get("/v1/applications", headers=h)).json()["applications"] == []
    as_u2 = {**h, "x-copilot-profile": str(owned["u2"])}
    base = (await api.client.get("/v1/resumes", headers=as_u2)).json()["base"]
    assert base["career_os"]["ref"] == "base:career-os"
    [mine] = (await api.client.get("/v1/applications", headers=as_u2)).json()["applications"]
    assert mine["id"] == first["id"]
    # Search marks each pull, wherever it lives; switched to a profile it shows its user only.
    items = (await api.client.get("/v1/career-os/applications", headers=h)).json()["items"]
    assert all(i["pulled"] is not None for i in items)
    assert {i["profile_id"] for i in items} == {str(owned["u1"]), str(owned["u2"])}
    items = (await api.client.get("/v1/career-os/applications", headers=as_u2)).json()["items"]
    assert [i["id"] for i in items] == ["app_other_1"]

    # Unlinked in Career-OS: gone from the users and the search at once.
    fake.admin_users["a1"] = ["u1"]
    users = (await api.client.get("/v1/career-os/users", headers=h)).json()["items"]
    assert [u["id"] for u in users] == ["u1"]
    assert (await get("u2")).status_code == 404


async def test_disconnect_revokes_on_both_sides(api: Api, fake: FakeCareerOs) -> None:
    uid, h = api.user()
    await connect(api, fake, h)
    [token] = fake.tokens
    fake.down = True
    r = await api.client.delete("/v1/career-os/connection", headers=h)
    assert r.status_code == 502  # never gone here while still valid there
    assert (await api.client.get("/v1/career-os/connection", headers=h)).json()["connected"]
    fake.down = False
    assert (await api.client.delete("/v1/career-os/connection", headers=h)).status_code == 204
    assert token in fake.revoked
    assert (
        await api.admin.fetchval("select count(*) from app.integrations where user_id = $1", uid)
        == 0
    )
    assert (await api.client.get("/v1/career-os/applications", headers=h)).status_code == 409


async def test_a_link_revoked_in_career_os_asks_to_connect_again(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    fake.revoked.update(fake.tokens)
    r = await api.client.get("/v1/career-os/applications", headers=h)
    assert r.status_code == 409
    conn = (await api.client.get("/v1/career-os/connection", headers=h)).json()
    assert (conn["connected"], conn["status"]) == (False, "revoked")
    # Disconnecting needs no call to Career-OS then, and a new code connects again.
    assert (await api.client.delete("/v1/career-os/connection", headers=h)).status_code == 204
    await connect(api, fake, h)


async def test_without_career_os_configured(api: Api) -> None:
    _, h = api.user()
    assert (await api.client.get("/v1/career-os/connection", headers=h)).json() == {
        "connected": False, "available": False, "required": False}  # fmt: skip
    r = await api.client.post("/v1/career-os/connect", headers=h, json={"code": "ABCDEFGH"})
    assert r.status_code == 503


@pytest.fixture
def required(api: Api) -> Iterator[None]:
    api.svc.settings.require_career_os = True
    try:
        yield
    finally:
        api.svc.settings.require_career_os = False


async def test_a_required_link_gates_the_work_until_connected(
    api: Api, fake: FakeCareerOs, required: None
) -> None:
    _, h = api.user()
    # Without a link: the work is refused with a message asking to link the account.
    for path in ("/v1/applications", "/v1/resumes", "/v1/sessions", "/v1/employers"):
        r = await api.client.get(path, headers=h)
        assert r.status_code == 403, (path, r.text)
        assert "link your HubRuby account" in r.json()["detail"]
    # Settings, profiles and the link itself stay open, so the app can link the account.
    for path in ("/v1/me", "/v1/profiles", "/v1/career-os/connection"):
        assert (await api.client.get(path, headers=h)).status_code == 200, path
    conn = (await api.client.get("/v1/career-os/connection", headers=h)).json()
    assert (conn["connected"], conn["required"]) == (False, True)

    await connect(api, fake, h)
    assert (await api.client.get("/v1/applications", headers=h)).status_code == 200
    # A link Career-OS no longer accepts counts as none.
    fake.revoked.update(fake.tokens)
    assert (await api.client.get("/v1/career-os/applications", headers=h)).status_code == 409
    assert (await api.client.get("/v1/applications", headers=h)).status_code == 403


async def test_accounts_linked_to_one_person_share_their_workspace(
    api: Api, fake: FakeCareerOs
) -> None:
    # Account one (admin a1) pulls Blair's (u2) application into Blair's profile.
    _, first = api.user()
    await connect(api, fake, first, "a1")
    pulled = await pull(api, first, "app_other_1")
    blair = pulled["profile_id"]
    # Account two, the same admin, lists the same profile and sees the application.
    _, second = api.user()
    await connect(api, fake, second, "a1")
    listed = (await api.client.get("/v1/profiles", headers=second)).json()["items"]
    assert blair in [p["id"] for p in listed if not p["me"]]
    as_blair = {**second, "x-copilot-profile": blair}
    apps = (await api.client.get("/v1/applications", headers=as_blair)).json()["applications"]
    assert [a["company"] for a in apps] == [pulled["company"]]
    # Account three is Blair (a user link): its "Me" is the same workspace.
    _, third = api.user()
    await connect(api, fake, third, "u2")
    assert (await api.client.get("/v1/profiles", headers=third)).status_code == 200
    apps = (await api.client.get("/v1/applications", headers=third)).json()["applications"]
    assert [a["company"] for a in apps] == [pulled["company"]]
    # A pull from Blair's own account lands there too, for all three.
    again = await pull(api, third, "app_other_1")
    assert again["pulled"] != "new"


async def test_legacy_import_labels_upgrade_without_reimport_or_changing_user_labels(
    api: Api, fake: FakeCareerOs
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    app = await pull(api, headers)
    imported = uuid.UUID(app["resume"]["version_id"])
    current_revision = await api.admin.fetchval(
        "select current_revision_id from app.resume_versions where id=$1", imported
    )
    custom = await api.client.post(
        "/v1/resumes",
        headers=headers,
        json={"kind": "base", "label": "Career-OS resume (2026-10-01)", "text": "My resume"},
    )
    assert custom.status_code == 201
    migration = (MIGRATIONS / "0053_hubruby_resume_labels.sql").read_text("utf-8")
    for legacy, expected in (
        ("Career-OS resume (2026-10-01)", "HubRuby resume (2026-10-01)"),
        ("Career-OS base resume", "HubRuby base resume"),
        ("Career-OS resume for another role", "Career-OS resume for another role"),
    ):
        await api.admin.execute(
            "update app.resume_versions set label=$2 where id=$1", imported, legacy
        )
        async with api.admin.transaction():
            await api.admin.execute(migration)
        detail = (await api.client.get(f"/v1/applications/{app['id']}", headers=headers)).json()
        assert detail["resume"]["label"] == expected
        assert detail["resume"]["source"] == "career_os"
        resumes = (await api.client.get("/v1/resumes", headers=headers)).json()
        assert resumes["base"]["label"] == "Career-OS resume (2026-10-01)"
        assert resumes["versions"][0]["label"] == expected
        assert resumes["versions"][0]["revision_id"] == str(current_revision)


async def test_live_tracker_lists_pages_without_copying_then_opens_the_selected_owner(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers, "a1")
    path = "/v1/career-os/applications"
    first = (await api.client.get(path, headers=headers, params={"limit": 1})).json()
    second = (
        await api.client.get(
            path, headers=headers, params={"limit": 1, "cursor": first["next_cursor"]}
        )
    ).json()
    assert second["next_cursor"] is None
    rows = {r["user"]["id"]: r for r in first["items"] + second["items"]}
    assert set(rows) == {"u1", "u2"}
    assert all(r["pulled"] is None for r in rows.values())
    assert not any("/applications/" in call for call in fake.calls)
    assert (await api.client.get("/v1/applications", headers=headers)).json()["applications"] == []
    assert api.jobs.sent == []

    route = path + "/app_other_1/open"
    assert (
        await api.client.post(route, headers=headers, json={"user_id": "u1"})
    ).status_code == 404
    opened = await api.client.post(route, headers=headers, json={"user_id": "u2"})
    assert opened.status_code == 200, opened.text
    one = opened.json()
    assert one["company"] == "Initech"
    assert (await api.client.get("/v1/applications", headers=headers)).json()["applications"] == []
    selected = {**headers, "x-copilot-profile": one["profile_id"]}
    visible = (await api.client.get(path, headers=selected)).json()["items"]
    assert [(r["id"], r["pulled"]["application_id"]) for r in visible] == [
        ("app_other_1", one["id"])
    ]
    assert (
        await api.client.get(path, headers=selected, params={"user_id": "u1"})
    ).status_code == 404
    other = await api.client.post(
        path + "/app_acme_1/open", headers=selected, json={"user_id": "u1"}
    )
    assert other.status_code == 404
    fake.admin_users["a1"] = ["u1"]
    assert (
        await api.client.post(route, headers=headers, json={"user_id": "u2"})
    ).status_code == 404


async def test_tracker_open_merges_source_changes_and_preserves_local_notes_pairing_and_labels(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    catalog = "/v1/career-os/applications"
    route = catalog + "/app_acme_1/open"
    owner = {"user_id": "u1"}
    first = await api.client.post(route, headers=h, json=owner)
    assert first.status_code == 200, first.text
    row = first.json()
    application_id, resume_id = row["id"], row["resume"]["version_id"]
    assert api.jobs.sent == []
    assert row["resume"]["status"] == "saved"
    assert row["source_resume"]["filename"] == "resume.pdf"
    assert not any(call.endswith("/resume-file") for call in fake.calls)
    files = fake.calls.count("GET /applications/app_acme_1/resume-file")
    again = await api.client.post(route, headers=h, json=owner)
    assert again.json()["id"] == application_id
    assert fake.calls.count("GET /applications/app_acme_1/resume-file") == files
    assert api.jobs.sent == []

    local_resume = await api.client.post(
        "/v1/resumes", headers=h, json={"kind": "base", "text": "My local base"}
    )
    local_id = local_resume.json()["id"]
    edited = await api.client.patch(
        f"/v1/applications/{application_id}",
        headers=h,
        json={
            "stage": "applied",
            "note": "My private interview note",
            "resume_version_id": local_id,
        },
    )
    assert edited.status_code == 200
    renamed = await api.client.patch(
        f"/v1/resumes/{resume_id}", headers=h, json={"label": "My interview copy"}
    )
    assert renamed.status_code == 200
    remote = fake.apps["u1"]["app_acme_1"]
    remote["application"].update(
        company="Acme Labs", role="Staff Engineer", note="Source note", stage="offer"
    )
    remote["job_description"]["text"] = "New responsibilities"
    remote["resume_version"]["text"] += "\nNew project"
    [projection] = (await api.client.get(catalog, headers=h)).json()["items"]
    assert projection["pulled"]["changed"]
    assert projection["pulled"]["tracker"] == {
        "company": "Acme Labs",
        "role": "Staff Engineer",
        "stage": "applied",
    }
    refreshed = (await api.client.post(route, headers=h, json=owner)).json()
    assert refreshed["id"] == application_id
    assert (refreshed["company"], refreshed["role"], refreshed["jd_text"]) == (
        "Acme Labs",
        "Staff Engineer",
        "New responsibilities",
    )
    assert (refreshed["stage"], refreshed["note"], refreshed["resume"]["version_id"]) == (
        "applied",
        "My private interview note",
        local_id,
    )
    assert (
        next(r for r in refreshed["versions"] if r["id"] == resume_id)["label"]
        == "My interview copy"
    )
    assert not (await api.client.get(catalog, headers=h)).json()["items"][0]["pulled"]["changed"]
    fake.down = True
    assert (await api.client.get(catalog, headers=h)).status_code == 502
    assert (await api.client.get(f"/v1/applications/{application_id}", headers=h)).json()[
        "note"
    ] == "My private interview note"
    fake.down = False
    del fake.apps["u1"]["app_acme_1"]
    assert (await api.client.get(catalog, headers=h)).json()["items"] == []
    assert (await api.client.post(route, headers=h, json=owner)).status_code == 404
    assert (
        await api.client.get(f"/v1/applications/{application_id}", headers=h)
    ).status_code == 200


async def test_tracker_open_follows_withdrawn_resume_without_losing_manual_pairing_or_history(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    remote = fake.apps["u1"]["app_acme_1"]
    owner = {"user_id": "u1"}
    route = "/v1/career-os/applications/app_acme_1/open"
    first = (await api.client.post(route, headers=h, json=owner)).json()
    original = first["resume"]["version_id"]
    saved_version = remote["resume_version"]
    remote["resume_version"] = None
    remote["base_resume"] = {"text": "Current HubRuby base résumé", "updated_at": "2026-10-16"}
    refreshed = (await api.client.post(route, headers=h, json=owner)).json()
    assert refreshed["resume"]["kind"] == "base"
    assert refreshed["resume"]["version_id"] != original
    remote["base_resume"] = None
    withdrawn = (await api.client.post(route, headers=h, json=owner)).json()
    assert withdrawn["resume"] is None
    history = (await api.client.get(f"/v1/resumes/{original}/revisions", headers=h)).json()
    assert history["revisions"]
    restored = await api.client.patch(
        f"/v1/applications/{first['id']}", headers=h, json={"resume_version_id": original}
    )
    assert restored.json()["resume"]["manual"]
    remote["application"]["stage"] = "offer"
    manual = (await api.client.post(route, headers=h, json=owner)).json()
    assert manual["resume"]["version_id"] == original
    remote["resume_version"] = saved_version
    await api.client.patch(
        f"/v1/applications/{first['id']}", headers=h, json={"resume_version_id": "auto"}
    )
    again = (await api.client.post(route, headers=h, json=owner)).json()
    assert again["resume"]["version_id"] == original
    assert not again["resume"]["manual"]


@pytest.mark.parametrize("use_base", [False, True])
async def test_tracker_open_keeps_local_edits_to_the_previously_imported_resume(
    api: Api,
    fake: FakeCareerOs,
    use_base: bool,
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    remote = fake.apps["u1"]["app_acme_1"]
    if use_base:
        remote["resume_version"] = None
        remote["base_resume"] = {"text": "Original base", "updated_at": "2026-10-01"}
    route = "/v1/career-os/applications/app_acme_1/open"
    owner = {"user_id": "u1"}
    first = (await api.client.post(route, headers=h, json=owner)).json()
    version = first["resume"]["version_id"]
    resume_route = f"/v1/resumes/{version}"
    edit = await api.client.patch(resume_route, headers=h, json={"text": "My edited résumé"})
    assert edit.status_code == 200
    if use_base:
        remote["base_resume"]["text"] = "Replacement base from the source"
    else:
        tailored = remote["resume_version"]
        assert tailored is not None
        tailored["text"] = "Replacement tailored résumé from the source"
    again = (await api.client.post(route, headers=h, json=owner)).json()
    assert again["resume"]["version_id"] == version
    assert again["resume"]["source"] == "text"
    assert (await api.client.get(resume_route, headers=h)).json()["text"] == "My edited résumé"


@pytest.mark.parametrize("locally_edited", [False, True])
async def test_tracker_open_respects_legacy_copies_without_field_fingerprints(
    api: Api,
    fake: FakeCareerOs,
    locally_edited: bool,
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    old = await pull(api, h)
    app_id = uuid.UUID(old["id"])
    await api.admin.execute(
        "update app.applications set career_os_baseline=null where id=$1", app_id
    )
    if locally_edited:
        changed = await api.client.patch(
            f"/v1/applications/{app_id}", headers=h, json={"role": "My interview title"}
        )
        assert changed.status_code == 200
    remote = fake.apps["u1"]["app_acme_1"]["application"]
    remote.update(company="New source company", role="New source role")
    result = await api.client.post(
        "/v1/career-os/applications/app_acme_1/open", headers=h, json={"user_id": "u1"}
    )
    assert result.status_code == 200, result.text
    updated = result.json()
    assert updated["id"] == old["id"]
    if locally_edited:
        assert (updated["company"], updated["role"]) == (old["company"], "My interview title")
    else:
        assert (updated["company"], updated["role"]) == ("New source company", "New source role")
    assert (
        await api.admin.fetchval(
            "select jsonb_typeof(career_os_baseline) from app.applications where id=$1", app_id
        )
        == "object"
    )


async def test_live_tracker_accepts_the_upstream_opaque_owner_identifier(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    owner = "imported+alex@example.test"
    fake.admin_users["a1"].append(owner)
    fake.users[owner] = "Alex"
    source = fake.apps["u3"].pop("app_hooli_1")
    source["user"] = {"id": owner, "name": "Alex"}
    fake.apps[owner] = {"app_hooli_1": source}
    catalog = "/v1/career-os/applications"
    [row] = (await api.client.get(catalog, headers=h, params={"user_id": owner})).json()["items"]
    assert row["user"]["id"] == owner
    opened = await api.client.post(
        f"{catalog}/{row['id']}/open", headers=h, json={"user_id": owner}
    )
    assert opened.status_code == 200, opened.text


async def test_live_tracker_unmapped_delegate_cannot_browse_admins_other_owners(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    opened = await pull(api, h, "app_other_1")
    delegated = {**h, "x-copilot-profile": opened["profile_id"]}
    # A local membership and its records survive disconnection of the upstream owner.
    await api.admin.execute(
        "delete from app.external_workspace_links where provider='career_os' and external_id='u2'"
    )
    assert (await api.client.get("/v1/applications", headers=delegated)).status_code == 200
    before = len(fake.calls)
    catalog = "/v1/career-os/applications"
    assert (await api.client.get(catalog, headers=delegated)).status_code == 404
    denied = await api.client.post(
        catalog + "/app_acme_1/open", headers=delegated, json={"user_id": "u1"}
    )
    assert denied.status_code == 404
    assert len(fake.calls) == before


@pytest.mark.parametrize("refused", [False, True])
async def test_live_tracker_drops_late_results_for_a_replaced_link(
    api: Api,
    fake: FakeCareerOs,
    monkeypatch: pytest.MonkeyPatch,
    refused: bool,
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    client = api.svc.career_os
    assert client is not None
    started, release = asyncio.Event(), asyncio.Event()
    search = client.search

    async def delayed(token: str, params: dict[str, str]) -> dict[str, Any]:
        result = await search(token, params)
        started.set()
        await asyncio.wait_for(release.wait(), 10)
        if refused:
            raise CareerOsError(401, "Old token revoked")
        return result

    monkeypatch.setattr(client, "search", delayed)
    catalog = "/v1/career-os/applications"
    pending = asyncio.create_task(api.client.get(catalog, headers=h))
    try:
        await asyncio.wait_for(started.wait(), 10)
        assert (await api.client.delete("/v1/career-os/connection", headers=h)).status_code == 204
        await connect(api, fake, h, "u1")
    finally:
        release.set()
    assert (await pending).status_code == 409
    connection = (await api.client.get("/v1/career-os/connection", headers=h)).json()
    assert connection["connected"]
    assert connection["user"]["id"] == "u1"


async def test_simultaneous_tracker_opens_share_one_local_application_and_one_set_of_work(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    uid, h = api.user()
    await connect(api, fake, h)
    api.process_accepted_work = False
    route = "/v1/career-os/applications/app_acme_1/open"
    results = await asyncio.gather(
        *(api.client.post(route, headers=h, json={"user_id": "u1"}) for _ in range(2))
    )
    assert [r.status_code for r in results] == [200, 200]
    assert results[0].json()["id"] == results[1].json()["id"]
    assert (
        await api.admin.fetchval("select count(*) from app.applications where user_id=$1", uid) == 1
    )
    assert (
        await api.admin.fetchval("select count(*) from app.resume_versions where user_id=$1", uid)
        == 1
    )
    assert not await api.admin.fetchval("select count(*) from app.operations where user_id=$1", uid)
    assert not any(call.endswith("/resume-file") for call in fake.calls)
    local = "/v1/applications/" + results[0].json()["id"]
    selections = await asyncio.gather(
        *(api.client.patch(local, headers=h, json={"prepare_for_session": True}) for _ in range(4))
    )
    assert [r.status_code for r in selections] == [200] * 4
    assert selections[0].json()["resume"]["status"] == "extracting"
    assert sum(call.endswith("/resume-file") for call in fake.calls) == 1
    jobs = await api.admin.fetch(
        "select job_type from app.operations where user_id=$1 order by job_type", uid
    )
    assert [row["job_type"] for row in jobs] == ["resume.extract"]


def board_for(fake: FakeCareerOs, actor: str) -> dict[str, Any]:
    board = copy.deepcopy(fake.contract["search_board"]["response"]["board"])
    board["id"] = "board_" + actor
    fake.boards[actor] = board
    return board


async def board_page(api: Api, headers: dict[str, str], **params: Any) -> dict[str, Any]:
    response = await api.client.get(
        "/v1/career-os/applications", headers=headers, params={"include_board": "true", **params}
    )
    assert response.status_code == 200, response.text
    return response.json()


async def test_tracker_board_exposes_ordered_empty_lists_and_safe_live_placement(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    # Old deployments omit the optional board; previous CoRuby clients see the original shape.
    legacy = (await api.client.get("/v1/career-os/applications", headers=h)).json()
    assert "board" not in legacy
    assert "board_list_id" not in legacy["items"][0]
    old_provider = await board_page(api, h)
    assert old_provider["board"] is None
    assert old_provider["items"][0]["board_list_id"] is None
    board = board_for(fake, "u1")
    board["lists"].reverse()
    fake.board_lists["u1", "app_acme_1"] = "list_screen"
    ordered = sorted(board["lists"], key=lambda entry: entry["position"])
    page = await board_page(api, h)
    assert page["board"] == {**board, "lists": ordered}
    assert page["items"][0]["board_list_id"] == "list_screen"
    empty = await board_page(api, h, q="unrelated role")
    assert empty["board"] == page["board"]
    assert empty["items"] == []
    fake.board_lists["u1", "app_acme_1"] = "list_from_another_board"
    assert (await board_page(api, h))["items"][0]["board_list_id"] is None
    assert not any("/applications/" in call for call in fake.calls)
    assert api.jobs.sent == []


async def test_local_placement_survives_open_preserves_stage_and_falls_back_when_list_deleted(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    board = board_for(fake, "u1")
    board["lists"].append(
        {
            **board["lists"][2],
            "id": "list_onsite",
            "title": "On-site interview",
            "locked": False,
            "position": 6,
            "default_for_stages": [],
        }
    )
    remote = fake.apps["u1"]["app_acme_1"]["application"]
    fake.board_lists["u1", remote["id"]] = "list_screen"
    open_route = "/v1/career-os/applications/app_acme_1/open"
    opened = await api.client.post(open_route, headers=h, json={"user_id": "u1"})
    assert opened.status_code == 200, opened.text
    local = "/v1/applications/" + opened.json()["id"]
    assert opened.json()["tracker_placement"] is None

    # A prepared, untouched role follows the source's actual panel even between same-stage lists.
    fake.board_lists["u1", remote["id"]] = "list_interview"
    source = (await board_page(api, h))["items"][0]
    assert source["board_list_id"] == "list_interview"
    assert source["pulled"]["tracker"]["tracker_placement"] is None
    marker = {"board_id": board["id"], "list_id": "list_onsite"}
    edits = await api.client.patch(local, headers=h, json={"tracker_placement": marker})
    assert edits.status_code == 200, edits.text
    assert (edits.json()["tracker_placement"], edits.json()["stage"]) == (marker, "interview")
    assert remote["stage"] == "interview"
    remote["stage"] = "offer"
    fake.board_lists["u1", remote["id"]] = "list_offer"
    projected = (await board_page(api, h))["items"][0]
    assert projected["board_list_id"] == "list_offer"
    assert projected["pulled"]["tracker"]["tracker_placement"] == marker
    assert projected["pulled"]["tracker"]["stage"] == "interview"
    reopened = (await api.client.post(open_route, headers=h, json={"user_id": "u1"})).json()
    assert (reopened["stage"], reopened["tracker_placement"]) == ("interview", marker)
    keep = {"board_id": board["id"], "list_id": "list_screen"}
    kept = (await api.client.patch(local, headers=h, json={"tracker_placement": keep})).json()
    assert (kept["stage"], kept["tracker_placement"]) == ("interview", keep)
    bad = await api.client.patch(
        local, headers=h, json={"stage": "offer", "tracker_placement": keep}
    )
    assert bad.status_code == 422
    assert remote["stage"] == "offer"
    assert fake.board_lists["u1", remote["id"]] == "list_offer"

    board["lists"] = [entry for entry in board["lists"] if entry["id"] != "list_screen"]
    stale = await api.client.patch(local, headers=h, json={"tracker_placement": keep})
    assert stale.status_code == 409
    fallback = (await board_page(api, h))["items"][0]
    assert fallback["board_list_id"] == "list_offer"
    assert fallback["pulled"]["tracker"]["tracker_placement"] is None
    fake.down = True
    assert (await api.client.get(local, headers=h)).json()["tracker_placement"] == keep
    manual = await api.client.patch(local, headers=h, json={"stage": "rejected"})
    assert manual.status_code == 200
    assert manual.json()["tracker_placement"] is None
    assert manual.json()["stage"] == "rejected"
    assert all(call.startswith("GET ") or call == "POST /link" for call in fake.calls)


async def test_board_moves_are_scoped_to_the_actor_workspace_and_live_owner_grant(
    api: Api, fake: FakeCareerOs
) -> None:
    _, admin = api.user()
    await connect(api, fake, admin, "a1")
    admin_board = board_for(fake, "a1")
    member_board = board_for(fake, "u2")
    app = await pull(api, admin, "app_other_1")
    delegated = {**admin, "x-copilot-profile": app["profile_id"]}
    _, member = api.user()
    await connect(api, fake, member, "u2")
    assert (await api.client.get("/v1/profiles", headers=member)).status_code == 200
    path = "/v1/applications/" + app["id"]
    admin_marker = {"board_id": admin_board["id"], "list_id": "list_screen"}
    member_marker = {"board_id": member_board["id"], "list_id": "list_screen"}

    assert (await board_page(api, delegated))["board"]["id"] == admin_board["id"]
    assert (await board_page(api, member))["board"]["id"] == member_board["id"]
    wrong_workspace = await api.client.patch(
        path, headers=admin, json={"tracker_placement": admin_marker}
    )
    assert wrong_workspace.status_code == 404
    wrong_board = await api.client.patch(
        path, headers=member, json={"tracker_placement": admin_marker}
    )
    assert wrong_board.status_code == 409
    allowed = await api.client.patch(
        path, headers=delegated, json={"tracker_placement": admin_marker}
    )
    assert allowed.status_code == 200, allowed.text
    assert (await api.client.get(path, headers=member)).json()["tracker_placement"] is None
    personal = await api.client.patch(
        path, headers=member, json={"tracker_placement": member_marker}
    )
    assert personal.status_code == 200, personal.text
    assert (await api.client.get(path, headers=delegated)).json()[
        "tracker_placement"
    ] == admin_marker
    for header, expected in (
        (admin, admin_marker),
        (delegated, admin_marker),
        (member, member_marker),
    ):
        page = await board_page(api, header)
        row = next(item for item in page["items"] if item["id"] == "app_other_1")
        assert row["pulled"]["tracker"]["tracker_placement"] == expected

    fake.admin_users["a1"] = ["u1"]
    denied = await api.client.patch(
        path, headers=delegated, json={"tracker_placement": admin_marker}
    )
    assert denied.status_code == 404
    reset = await api.client.patch(path, headers=member, json={"tracker_placement": None})
    assert reset.status_code == 200
    assert reset.json()["tracker_placement"] is None
    assert (await api.client.get(path, headers=delegated)).json()[
        "tracker_placement"
    ] == admin_marker


async def test_create_directly_in_authorized_panel_sets_stage_and_preserves_unmapped_stage(
    api: Api, fake: FakeCareerOs
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    board = board_for(fake, "u1")
    base = {"company": "Local", "role": "Engineer", "jd_text": "Local description"}
    for panel, supplied, expected in (
        ("list_offer", {}, "offer"),
        ("list_offer", {"stage": "offer"}, "offer"),
        ("list_screen", {}, "applied"),
        ("list_screen", {"stage": "rejected"}, "rejected"),
    ):
        placement = {"board_id": board["id"], "list_id": panel}
        result = await api.client.post(
            "/v1/applications",
            headers=headers,
            json={**base, **supplied, "tracker_placement": placement},
        )
        assert result.status_code == 201, result.text
        row = result.json()
        assert (row["tracker_placement"], row["stage"], row["career_os"]) == (
            placement,
            expected,
            None,
        )
        saved = (await api.client.get("/v1/applications/" + row["id"], headers=headers)).json()
        assert (saved["tracker_placement"], saved["stage"]) == (placement, expected)
    assert all(call == "POST /link" or call.startswith("GET ") for call in fake.calls)


async def test_create_in_delegated_panel_checks_local_write_access_and_current_upstream_owner(
    api: Api, fake: FakeCareerOs
) -> None:
    actor, admin = api.user()
    await connect(api, fake, admin, "a1")
    board = board_for(fake, "a1")
    imported = await pull(api, admin, "app_other_1")
    workspace = uuid.UUID(imported["profile_id"])
    delegated = {**admin, "x-copilot-profile": str(workspace)}
    member_id, member = api.user()
    await connect(api, fake, member, "u2")
    assert (await api.client.get("/v1/profiles", headers=member)).status_code == 200
    placement = {"board_id": board["id"], "list_id": "list_screen"}
    body = {
        "company": "Local",
        "role": "Engineer",
        "jd_text": "Example",
        "tracker_placement": placement,
    }
    saved = await api.client.post("/v1/applications", headers=delegated, json=body)
    assert saved.status_code == 201, saved.text
    assert saved.json()["tracker_placement"] == placement
    path = "/v1/applications/" + saved.json()["id"]
    assert (await api.client.get(path, headers=member)).json()["tracker_placement"] is None

    # Keep the workspace owned while changing the linked admin to a viewer.
    await api.admin.execute(
        "update app.workspace_memberships set role='owner' where workspace_id=$1 and account_id=$2",
        workspace,
        member_id,
    )
    await api.admin.execute(
        "update app.workspace_memberships set role='viewer'"
        " where workspace_id=$1 and account_id=$2",
        workspace,
        actor,
    )
    denied = await api.client.post("/v1/applications", headers=delegated, json=body)
    assert denied.status_code == 403, denied.text
    await api.admin.execute(
        "update app.workspace_memberships set role='editor'"
        " where workspace_id=$1 and account_id=$2",
        workspace,
        actor,
    )
    fake.admin_users["a1"] = ["u1"]
    revoked = await api.client.post("/v1/applications", headers=delegated, json=body)
    assert revoked.status_code == 404, revoked.text
    assert (
        await api.admin.fetchval(
            "select count(*) from app.applications where user_id=$1 and company='Local'", workspace
        )
        == 1
    )


async def test_create_rejects_stale_or_revoked_panel_before_creating_application_or_jobs(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    from copilot_api.routes import career_os

    uid, headers = api.user()
    await connect(api, fake, headers)
    board = board_for(fake, "u1")
    placement = {"board_id": board["id"], "list_id": "list_offer"}
    base = {
        "company": "Local",
        "role": "Engineer",
        "jd_text": "Local description",
        "resume_text": "Synthetic resume",
        "tracker_placement": placement,
    }
    for changes, status in (
        ({"stage": "rejected"}, 422),
        ({"tracker_placement": {**placement, "list_id": "archived-panel"}}, 409),
        ({"tracker_placement": {**placement, "board_id": "another-board"}}, 409),
    ):
        result = await api.client.post(
            "/v1/applications", headers=headers, json={**base, **changes}
        )
        assert result.status_code == status, result.text

    # A concurrent disconnect may occur between the provider read and the local write.
    authorize = career_os.authorize_tracker_destination

    async def disconnect_after_validation(*args: Any, **kwargs: Any) -> Any:
        result = await authorize(*args, **kwargs)
        await api.admin.execute(
            "delete from app.integrations where user_id=$1 and provider='career_os'", uid
        )
        return result

    with monkeypatch.context() as m:
        m.setattr(career_os, "authorize_tracker_destination", disconnect_after_validation)
        result = await api.client.post("/v1/applications", headers=headers, json=base)
        assert result.status_code == 409, result.text
    await connect(api, fake, headers)
    fake.revoked.update(fake.tokens)
    rejected = await api.client.post("/v1/applications", headers=headers, json=base)
    assert rejected.status_code == 409, rejected.text
    assert not (await api.client.get("/v1/applications", headers=headers)).json()["applications"]
    assert not await api.admin.fetchval(
        "select count(*) from app.tracker_placements where account_id=$1", uid
    )
    assert not await api.admin.fetchval(
        "select count(*) from app.resume_versions where user_id=$1", uid
    )
    assert not await api.admin.fetchval("select count(*) from app.operations where user_id=$1", uid)
    assert api.jobs.sent == []


async def test_local_only_roles_follow_local_moves_and_need_no_link_for_stage_edits(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    board = board_for(fake, "u1")
    created = await api.client.post(
        "/v1/applications",
        headers=h,
        json={"company": "Local", "role": "Engineer", "jd_text": "My local role"},
    )
    assert created.status_code == 201
    path = "/v1/applications/" + created.json()["id"]
    marker = {"board_id": board["id"], "list_id": "list_offer"}
    moved = await api.client.patch(
        path, headers=h, json={"tracker_placement": marker, "stage": "offer"}
    )
    assert moved.status_code == 200
    assert moved.json()["career_os"] is None
    assert (moved.json()["tracker_placement"], moved.json()["stage"]) == (marker, "offer")
    fake.revoked.update(fake.tokens)
    denied = await api.client.patch(path, headers=h, json={"tracker_placement": marker})
    assert denied.status_code == 409
    manual = await api.client.patch(path, headers=h, json={"stage": "interview"})
    assert manual.status_code == 200
    assert manual.json()["tracker_placement"] is None
    assert manual.json()["stage"] == "interview"


async def test_panel_pages_load_independently_and_report_exact_totals(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    for index in range(9):
        entry = copy.deepcopy(fake.apps["u1"]["app_acme_1"])
        ext = f"app_{index}"
        entry["application"].update(id=ext, stage="offer" if index < 2 else "applied")
        fake.apps["u1"][ext] = entry
    page = await board_page(api, h, view="board", limit=2)
    panels = page["panels"]
    assert page["board"] is None
    assert page["linked_local_ids"] == []
    assert {p: v["total"] for p, v in panels.items()} == {
        "applied": 7,
        "interview": 1,
        "offer": 2,
        "rejected": 0,
    }
    assert [len(p["items"]) for p in panels.values()] == [2, 1, 2, 0]
    assert await board_page(api, h, view="board", limit=2, progressive=True) == page
    cursor = panels["applied"]["next_cursor"]
    wrong_lane = await api.client.get(
        "/v1/career-os/applications",
        headers=h,
        params={"view": "board", "limit": 2, "list_id": "offer", "cursor": cursor},
    )
    assert wrong_lane.status_code == 409
    seen = [r["id"] for r in panels["applied"]["items"]]
    while cursor:
        more = await board_page(api, h, view="board", limit=2, list_id="applied", cursor=cursor)
        assert set(more["panels"]) == {"applied"}
        lane = more["panels"]["applied"]
        assert lane["total"] == 7
        seen += [r["id"] for r in lane["items"]]
        cursor = lane["next_cursor"]
    assert len(set(seen)) == len(seen) == 7
    assert not any("/applications/" in call for call in fake.calls)
    fake.supports_board_pages = False
    old_source = await board_page(api, h, view="board")
    assert {k: v["total"] for k, v in old_source["panels"].items()} == {
        k: v["total"] for k, v in panels.items()
    }
    assert "items" in await board_page(api, h)


async def test_card_board_loads_every_row_through_250_then_negotiates_larger_continuations(
    api: Api, fake: FakeCareerOs
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    entries = fake.apps["u1"]
    original = entries["app_acme_1"]
    for index in range(249):
        entry = copy.deepcopy(original)
        ext = f"role_{index:03}"
        entry["application"].update(id=ext, stage="applied")
        entries[ext] = entry
    params = {"view": "board", "limit": 25, "card_view": True, "complete_if_small": True}
    fake.calls.clear()
    small = await board_page(api, headers, **params)
    assert small["complete_board"] is True
    assert all(
        p["next_cursor"] is None and p["total"] == len(p["items"]) for p in small["panels"].values()
    )
    assert {row["id"] for p in small["panels"].values() for row in p["items"]} == set(entries)
    assert fake.calls == ["GET /applications"]

    for override in (
        {"q": original["application"]["company"]},
        {"list_id": "applied"},
        {"card_view": False},
    ):
        page = await board_page(api, headers, **(params | override))
        assert "complete_board" not in page
        assert len(page["panels"]["applied"]["items"]) == 25
        assert "next_page_limit" not in page["panels"]["applied"]

    extra = copy.deepcopy(original)
    extra["application"].update(id="another", stage="applied")
    entries["another"] = extra
    large = await board_page(api, headers, **params)
    assert "complete_board" not in large
    expanded = await board_page(api, headers, **params, complete_board_limit=500)
    assert expanded["complete_board"] is True
    assert {row["id"] for panel in expanded["panels"].values() for row in panel["items"]} == set(
        entries
    )
    lane = large["panels"]["applied"]
    assert lane["total"] == 250
    assert len(lane["items"]) == 25
    assert lane["next_page_limit"] == 50
    seen = [row["id"] for row in lane["items"]]
    while cursor := lane["next_cursor"]:
        following = await board_page(
            api, headers, **(params | {"list_id": "applied", "limit": 50, "cursor": cursor})
        )
        lane = following["panels"]["applied"]
        assert len(lane["items"]) == min(50, 250 - len(seen))
        seen.extend(row["id"] for row in lane["items"])
    assert seen == sorted(set(entries) - {"app_acme_1"}, reverse=True)

    # Moving a saved role into Applied fills one slot on its first page. Its cursor must
    # replay the original 25-row provider page to deliver the displaced last card.
    saved = await pull(api, headers)
    move = await api.client.patch(
        "/v1/applications/" + saved["id"], headers=headers, json={"stage": "applied"}
    )
    assert move.status_code == 200
    moved = (await board_page(api, headers, **params))["panels"]["applied"]
    assert moved["total"] == 251
    assert moved["items"][0]["id"] == "app_acme_1"
    assert "next_page_limit" not in moved
    resumed = await board_page(
        api, headers, **(params | {"list_id": "applied", "cursor": moved["next_cursor"]})
    )
    assert [row["id"] for row in resumed["panels"]["applied"]["items"]] == seen[24:49]


@pytest.mark.parametrize("malformed", ["total", "cursor", "duplicate", "oversized"])
async def test_incomplete_or_oversized_snapshot_is_rejected(
    api: Api,
    fake: FakeCareerOs,
    monkeypatch: pytest.MonkeyPatch,
    malformed: str,
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    client = api.svc.career_os
    assert client is not None
    board = client.board

    async def corrupt(token: str, params: dict[str, str]) -> dict[str, Any]:
        page = await board(token, params)
        lane = page["panels"]["interview"]
        if malformed == "total":
            lane["total"] += 1
        elif malformed == "cursor":
            lane["next_cursor"] = "next"
        elif malformed == "duplicate":
            lane["items"] *= 2
            lane["total"] = 2
        else:
            sample = lane["items"][0]
            for stage in ("offer", "applied"):
                items = [dict(sample, id=f"{stage}_{i}", board_list_id=stage) for i in range(125)]
                page["panels"][stage] = {"total": 125, "items": items, "next_cursor": None}
        return page

    monkeypatch.setattr(client, "board", corrupt)
    response = await api.client.get(
        "/v1/career-os/applications",
        headers=headers,
        params={"view": "board", "card_view": "true", "complete_if_small": "true"},
    )
    assert response.status_code == 502


async def test_expanded_board_accepts_a_paged_response_from_an_older_provider(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    client = api.svc.career_os
    assert client is not None
    board = client.board

    async def earlier_provider(token: str, params: dict[str, str]) -> dict[str, Any]:
        assert params["complete_board_limit"] == "500"
        return await board(
            token,
            {
                k: v
                for k, v in params.items()
                if k not in ("complete_board_limit", "complete_if_small")
            },
        )

    monkeypatch.setattr(client, "board", earlier_provider)
    page = await board_page(
        api, headers, view="board", card_view=True, complete_if_small=True, complete_board_limit=500
    )
    assert "complete_board" not in page
    assert page["panels"]["interview"]["items"][0]["id"] == "app_acme_1"
    over_limit = await api.client.get(
        "/v1/career-os/applications",
        headers=headers,
        params={"view": "board", "complete_board_limit": 501},
    )
    assert over_limit.status_code == 422


async def test_account_board_resolves_owner_grants_while_cards_are_loading(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, admin = api.user()
    await connect(api, fake, admin, "a1")
    saved = await pull(api, admin)
    client = api.svc.career_os
    assert client is not None
    board, users = client.board, client.users
    granted = asyncio.Event()

    async def read_grants(token: str) -> dict[str, Any]:
        result = await users(token)
        granted.set()
        return result

    async def read_board(token: str, params: dict[str, str]) -> dict[str, Any]:
        await granted.wait()
        return await board(token, params)

    monkeypatch.setattr(client, "users", read_grants)
    monkeypatch.setattr(client, "board", read_board)
    async with asyncio.timeout(3):
        page = await board_page(api, admin, view="board", card_view=True, complete_if_small=True)
    cards = [card for panel in page["panels"].values() for card in panel["items"]]
    assert (
        next(card for card in cards if card["id"] == "app_acme_1")["pulled"]["application_id"]
        == saved["id"]
    )


async def test_flat_seed_cancels_its_speculative_catalog_read(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    fake.supports_board_pages = False
    client = api.svc.career_os
    assert client is not None
    board = client.board
    catalog_inputs = tracker_pages.catalog_inputs
    started, stopped = asyncio.Event(), asyncio.Event()

    async def delayed_catalog(*_args: Any) -> None:
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    async def after_catalog_started(token: str, params: dict[str, str]) -> dict[str, Any]:
        await started.wait()
        return await board(token, params)

    monkeypatch.setattr(tracker_pages, "catalog_inputs", delayed_catalog)
    monkeypatch.setattr(client, "board", after_catalog_started)
    async with asyncio.timeout(3):
        seed = await board_page(api, headers, view="board", card_view=True, progressive=True)
    assert seed["items"][0]["id"] == "app_acme_1"
    assert stopped.is_set()

    # Older clients that need exact counts can use the concurrent catalog read.
    counted_catalog = AsyncMock(wraps=catalog_inputs)
    monkeypatch.setattr(tracker_pages, "catalog_inputs", counted_catalog)
    panels = await board_page(api, headers, view="board", card_view=True)
    assert panels["panels"]["interview"]["total"] == 1
    counted_catalog.assert_awaited_once()


async def test_board_uses_returned_sources_and_verifies_content_when_opened(
    api: Api, fake: FakeCareerOs
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    app = await pull(api, headers)
    source = "app_acme_1"
    fake.calls.clear()
    page = await board_page(api, headers, view="board", card_view=True)
    [row] = [
        row for lane in page["panels"].values() for row in lane["items"] if row["id"] == source
    ]
    assert page["linked_local_ids"] == [app["id"]]
    assert row["pulled"]["changed"] is None
    assert row["resume"] == "tailored"
    assert fake.calls == ["GET /applications"]

    # The traditional board and explicit material status still compare full hashes.
    full = await board_page(api, headers, view="board")
    [saved] = [
        row for lane in full["panels"].values() for row in lane["items"] if row["id"] == source
    ]
    assert saved["pulled"]["changed"] is False
    fake.apps["u1"][source]["job_description"]["text"] = "Updated role responsibilities"
    status = await api.client.get(f"/v1/career-os/applications/{source}/status", headers=headers)
    assert status.status_code == 200
    assert status.json()["changed"] is True


async def test_board_reconciles_old_managed_moves_native_roles_and_search(
    api: Api, fake: FakeCareerOs
) -> None:
    _, admin = api.user()
    await connect(api, fake, admin, "a1")
    board = board_for(fake, "a1")
    for original in ("app_acme_1", "app_other_1"):
        fake.board_lists["a1", original] = "list_interview"
    for index in range(5):
        entry = copy.deepcopy(fake.apps["u2"]["app_other_1"])
        ext = f"new_{index}"
        entry["application"].update(id=ext, created_at="2026-11-11T10:00:00Z")
        fake.apps["u2"][ext] = entry
        fake.board_lists["a1", ext] = "list_interview"
    app = await pull(api, admin, "app_other_1")
    selected = {**admin, "x-copilot-profile": app["profile_id"]}
    moved = await api.client.patch(
        "/v1/applications/" + app["id"],
        headers=selected,
        json={
            "company": "Renamed locally",
            "tracker_placement": {"board_id": board["id"], "list_id": "list_screen"},
        },
    )
    assert moved.status_code == 200, moved.text
    local = await api.client.post(
        "/v1/applications",
        headers=selected,
        json={"company": "Independent", "role": "Analyst", "jd_text": "Local job"},
    )
    assert local.status_code == 201, local.text
    first = await board_page(api, admin, view="board", limit=1)
    assert first["panels"]["list_interview"]["total"] == 6
    [older] = first["panels"]["list_screen"]["items"]
    assert older["id"] == "app_other_1"
    assert older["pulled"]["tracker"]["company"] == "Renamed locally"
    assert first["panels"]["list_screen"]["total"] == 1
    assert first["panels"]["list_applied"]["total"] == 0
    assert first["linked_local_ids"] == []
    delegated = await board_page(api, selected, view="board", limit=1)
    assert delegated["linked_local_ids"] == [app["id"]]
    assert delegated["panels"]["list_applied"]["total"] == 1
    assert delegated["panels"]["list_interview"]["total"] == 5
    complete = await board_page(
        api, selected, view="board", card_view=True, complete_if_small=True, limit=1
    )
    assert complete["complete_board"]
    assert complete["linked_local_ids"] == [app["id"]]
    assert complete["panels"]["list_screen"]["items"][0]["id"] == "app_other_1"
    assert complete["panels"]["list_applied"] == {"items": [], "total": 1, "next_cursor": None}
    assert len(complete["panels"]["list_interview"]["items"]) == 5
    renamed = await board_page(api, selected, view="board", q="Renamed")
    assert renamed["panels"]["list_screen"]["total"] == 1
    assert sum(p["total"] for p in renamed["panels"].values()) == 1
    original_query = await board_page(api, selected, view="board", q="Initech")
    assert original_query["panels"]["list_screen"]["total"] == 0
    assert original_query["panels"]["list_interview"]["total"] == 5
    del fake.apps["u2"]["app_other_1"]
    orphan = await board_page(api, selected, view="board")
    assert orphan["linked_local_ids"] == []
    assert orphan["panels"]["list_screen"] == {"total": 1, "items": [], "next_cursor": None}
    fake.calls.clear()
    complete_orphan = await board_page(
        api, selected, view="board", card_view=True, complete_if_small=True
    )
    assert complete_orphan["linked_local_ids"] == []
    assert complete_orphan["panels"]["list_screen"] == orphan["panels"]["list_screen"]
    assert fake.calls == ["GET /applications"]
    assert (await board_page(api, admin, view="board", card_view=True))["panels"]["list_screen"][
        "total"
    ] == 0
    fake.admin_users["a1"] = ["u1"]
    denied = await api.client.get(
        "/v1/career-os/applications", headers=selected, params={"view": "board"}
    )
    assert denied.status_code == 404


async def test_open_saves_role_and_retries_optional_file_after_stage_edit(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    app = fake.apps["u1"]["app_acme_1"]
    app["application"].update(role="Long role " * 50, url="https://example.org/" + "a" * 2100)
    app["resume_version"]["text"] = ""
    app["job_description"] = None
    client = api.svc.career_os
    assert client is not None
    original = client.resume_file

    async def failing_file(_token: str, _app: str) -> None:
        raise CareerOsError(502, "the original attachment is unavailable")

    monkeypatch.setattr(client, "resume_file", failing_file)
    path = "/v1/career-os/applications/app_acme_1/open"
    first = await api.client.post(path, headers=h, json={"user_id": "u1"})
    assert first.status_code == 200, first.text
    role = first.json()
    assert len(role["role"]) == 200
    assert role["url"] is None
    assert role["jd_text"] == ""
    assert role["resume"] is None
    local = "/v1/applications/" + role["id"]
    assert (await api.client.patch(local, headers=h, json={"stage": "offer"})).status_code == 200
    assert role["source_resume"]["filename"] == "resume.pdf"
    unsuccessful = await api.client.patch(local, headers=h, json={"prepare_for_session": True})
    assert unsuccessful.status_code == 200
    assert unsuccessful.json()["resume"] is None
    assert (await board_page(api, h))["items"][0]["pulled"]["changed"] is True
    monkeypatch.setattr(client, "resume_file", original)
    retried = await api.client.patch(local, headers=h, json={"prepare_for_session": True})
    assert retried.status_code == 200, retried.text
    assert retried.json()["id"] == role["id"]
    assert retried.json()["stage"] == "offer"
    assert retried.json()["resume"]["version_id"]
    assert (await board_page(api, h))["items"][0]["pulled"]["changed"] is False
    app["application"]["note"] = "new revision"
    monkeypatch.setattr(client, "resume_file", failing_file)
    deferred = await api.client.post(path, headers=h, json={"user_id": "u1"})
    assert deferred.status_code == 200
    assert deferred.json()["resume"]["version_id"] == retried.json()["resume"]["version_id"]
    stored = await api.client.get(
        "/v1/resumes/" + retried.json()["resume"]["version_id"] + "/file", headers=h
    )
    assert stored.content == fake.pdf


@pytest.mark.parametrize(("upstream", "expected"), [(401, 409), (403, 403)])
async def test_open_enforces_authority_even_on_optional_file_failure(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch, upstream: int, expected: int
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    client = api.svc.career_os
    assert client is not None

    async def revoked(_token: str, _app: str) -> None:
        raise CareerOsError(upstream, "link or owner refused")

    monkeypatch.setattr(client, "resume_file", revoked)
    response = await api.client.post(
        "/v1/career-os/applications/app_acme_1/open", headers=h, json={"user_id": "u1"}
    )
    assert response.status_code == 200
    saved = response.json()
    response = await api.client.patch(
        "/v1/applications/" + saved["id"], headers=h, json={"prepare_for_session": True}
    )
    assert response.status_code == expected
    assert api.jobs.sent == []


async def test_metadata_only_open_moves_without_receiving_materials_until_detail(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    api.process_accepted_work = False
    path = "/v1/career-os/applications/app_acme_1/open"
    spoof = await api.client.post(
        path, headers=h, json={"user_id": "u2", "include_materials": False}
    )
    assert spoof.status_code == 404
    prepared = await api.client.post(
        path, headers=h, json={"user_id": "u1", "include_materials": False}
    )
    assert prepared.status_code == 200, prepared.text
    role = prepared.json()
    assert role["resume"] is None
    assert not any(call.endswith("/resume-file") for call in fake.calls)
    assert not await api.admin.fetchval(
        "select count(*) from app.operations where user_id=$1", uuid.UUID(role["profile_id"])
    )
    selected = {**h, "x-copilot-profile": role["profile_id"]}
    local = "/v1/applications/" + role["id"]
    assert (
        await api.client.patch(local, headers=selected, json={"stage": "offer"})
    ).status_code == 200
    opened = await api.client.post(path, headers=selected, json={"user_id": "u1"})
    assert opened.status_code == 200
    assert opened.json()["id"] == role["id"]
    assert opened.json()["stage"] == "offer"
    assert opened.json()["resume"]["version_id"]
    assert not any(call.endswith("/resume-file") for call in fake.calls)
    selected_app = await api.client.patch(
        local, headers=selected, json={"prepare_for_session": True}
    )
    assert selected_app.status_code == 200, selected_app.text
    assert sum(call.endswith("/resume-file") for call in fake.calls) == 1


async def test_temporarily_unavailable_store_preserves_the_role(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    fake.apps["u1"]["app_acme_1"]["resume_version"]["text"] = ""
    put = api.svc.store.put

    async def unavailable(_key: str, _body: bytes, _content_type: str) -> None:
        raise OSError("object store unavailable")

    monkeypatch.setattr(api.svc.store, "put", unavailable)
    path = "/v1/career-os/applications/app_acme_1/open"
    opened = await api.client.post(path, headers=h, json={"user_id": "u1"})
    assert opened.status_code == 200, opened.text
    assert opened.json()["resume"] is None
    local = "/v1/applications/" + opened.json()["id"]
    selected = await api.client.patch(local, headers=h, json={"prepare_for_session": True})
    assert selected.status_code == 200
    assert selected.json()["resume"] is None
    monkeypatch.setattr(api.svc.store, "put", put)
    repaired = await api.client.patch(local, headers=h, json={"prepare_for_session": True})
    assert repaired.status_code == 200
    assert repaired.json()["resume"]["version_id"]


async def test_open_authorized_candidate_without_any_interview_materials(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    app = fake.apps["u2"]["app_other_1"]
    app.update(job_description=None, resume_version=None, base_resume=None)
    path = "/v1/career-os/applications/app_other_1/open"
    prepared = await api.client.post(path, headers=h, json={"user_id": "u2"})
    assert prepared.status_code == 200, prepared.text
    selected = {**h, "x-copilot-profile": prepared.json()["profile_id"]}
    fresh = await api.client.post(path, headers=selected, json={"user_id": "u2"})
    assert fresh.status_code == 200
    assert fresh.json()["jd_text"] == ""
    assert fresh.json()["resume"] is None
    assert fresh.json()["versions"] == []
    assert not any(call.endswith("/resume-file") for call in fake.calls)
    saved = await api.client.patch(
        "/v1/applications/" + fresh.json()["id"], headers=selected, json={"stage": "offer"}
    )
    assert saved.status_code == 200
    fake.admin_users["a1"] = ["u1"]
    denied = await api.client.post(path, headers=selected, json={"user_id": "u2"})
    assert denied.status_code == 404


async def test_moved_in_and_native_source_pages_resume_without_duplicates(
    api: Api, fake: FakeCareerOs
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    for name in ("moved_1", "moved_2", "moved_3", "offer_1", "offer_2", "offer_3"):
        entry = copy.deepcopy(fake.apps["u1"]["app_acme_1"])
        entry["application"].update(
            id=name, stage="offer" if name.startswith("offer") else "applied"
        )
        fake.apps["u1"][name] = entry
        if name.startswith("moved"):
            saved = await api.client.post(
                "/v1/career-os/applications/" + name + "/open",
                headers=h,
                json={"user_id": "u1", "include_materials": False},
            )
            assert saved.status_code == 200
            moved = await api.client.patch(
                "/v1/applications/" + saved.json()["id"], headers=h, json={"stage": "offer"}
            )
            assert moved.status_code == 200
    first = await board_page(api, h, view="board", limit=2)
    assert first["panels"]["applied"]["total"] == 0
    lane = first["panels"]["offer"]
    assert all(row["id"].startswith("moved") for row in lane["items"])
    seen = [r["id"] for r in lane["items"]]
    pages = 1
    while lane["next_cursor"]:
        result = await board_page(
            api, h, view="board", list_id="offer", limit=2, cursor=lane["next_cursor"]
        )
        lane = result["panels"]["offer"]
        assert lane["total"] == 6
        assert len(lane["items"]) == 2
        seen.extend(r["id"] for r in lane["items"])
        pages += 1
    assert pages == 3
    assert len(set(seen)) == 6
    assert set(seen) == {"moved_1", "moved_2", "moved_3", "offer_1", "offer_2", "offer_3"}


@pytest.mark.parametrize("revoke", [False, True])
async def test_advertised_file_disappearing_rechecks_the_candidate_grant(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch, revoke: bool
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    client = api.svc.career_os
    assert client is not None

    async def missing(_token: str, _app: str) -> None:
        if revoke:
            fake.admin_users["a1"] = ["u2"]

    monkeypatch.setattr(client, "resume_file", missing)
    count_sql = "select count(*) from app.applications where career_os_application_id=$1"
    before = await api.admin.fetchval(count_sql, "app_acme_1")
    response = await api.client.post(
        "/v1/career-os/applications/app_acme_1/open", headers=h, json={"user_id": "u1"}
    )
    assert response.status_code == 200
    selected = {**h, "x-copilot-profile": response.json()["profile_id"]}
    response = await api.client.patch(
        "/v1/applications/" + response.json()["id"],
        headers=selected,
        json={"prepare_for_session": True},
    )
    if revoke:
        assert response.status_code == 404
        assert await api.admin.fetchval(count_sql, "app_acme_1") == before + 1
    else:
        assert response.status_code == 200, response.text
        assert response.json()["company"] == "Acme Payments"


async def test_original_numeric_provider_finds_exact_counts_without_scanning_rows(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    client = api.svc.career_os
    assert client is not None
    totals = {"applied": 100_011, "interview": 73, "offer": 3, "rejected": 0}
    received: list[int] = []

    async def numeric_page(_token: str, params: dict[str, str]) -> dict[str, Any]:
        assert params["user_id"] == "u1"
        start, limit = int(params.get("cursor") or "0"), int(params["limit"])
        stage = params.get("stage")
        groups = {stage: totals[stage]} if stage else totals
        total = sum(groups.values())
        rows: list[dict[str, Any]] = []
        for index in range(start, min(total, start + limit)):
            local = index
            for name, size in groups.items():
                if local < size:
                    rows.append(
                        {
                            "id": f"{name}_{local}",
                            "stage": name,
                            "company": "Sample",
                            "role": "Engineer",
                            "user": {"id": "u1", "name": "Alex"},
                        }
                    )
                    break
                local -= size
        received.append(len(rows))
        return {"items": rows, "next_cursor": str(start + limit) if start + limit < total else None}

    monkeypatch.setattr(client, "search", numeric_page)
    new_role = await api.client.post(
        "/v1/applications",
        headers=h,
        json={"company": "Local", "role": "Staff", "stage": "applied", "jd_text": "Example"},
    )
    assert new_role.status_code == 201, new_role.text
    seed = await board_page(api, h, view="board", limit=12, progressive=True)
    assert [item["id"] for item in seed["items"]] == [f"applied_{i}" for i in range(12)]
    assert seed["next_cursor"] == "12"
    assert seed["board"] is None
    assert received == [12]
    received.clear()
    first = await board_page(api, h, view="board", limit=12)
    assert {key: lane["total"] for key, lane in first["panels"].items()} == {
        **totals,
        "applied": 100_012,
    }
    assert len(first["panels"]["applied"]["items"]) == 12
    assert sum(received) < 120
    assert len(received) < 40
    before = len(received)
    cursor = first["panels"]["applied"]["next_cursor"]
    second = await board_page(api, h, view="board", list_id="applied", limit=12, cursor=cursor)
    assert len(received) - before == 2
    assert second["panels"]["applied"]["items"][0]["id"] == "applied_12"
    totals["applied"] += 1
    stale = await api.client.get(
        "/v1/career-os/applications",
        headers=h,
        params={"view": "board", "limit": 12, "list_id": "applied", "cursor": cursor},
    )
    assert stale.status_code == 409
    totals.update(applied=100_000, interview=100_000, offer=100_000, rejected=100_000)
    before = len(received)
    expensive = await api.client.get(
        "/v1/career-os/applications", headers=h, params={"view": "board", "limit": 12}
    )
    assert expensive.status_code == 501
    assert (
        expensive.json()["detail"]
        == "HubRuby count budget reached. Retry background counts in 60 seconds."
    )
    assert len(received) - before <= 36


async def test_progressive_flat_board_preserves_workspace_edits_and_live_grants(
    api: Api, fake: FakeCareerOs
) -> None:
    _, admin = api.user()
    await connect(api, fake, admin, "a1")
    board = board_for(fake, "a1")
    fake.board_lists["a1", "app_other_1"] = "list_screen"
    local = await pull(api, admin, "app_other_1")
    selected = {**admin, "x-copilot-profile": local["profile_id"]}
    updated = await api.client.patch(
        "/v1/applications/" + local["id"], headers=selected, json={"company": "Local edit"}
    )
    assert updated.status_code == 200, updated.text
    fake.supports_board_pages = False
    fake.calls.clear()
    params = {"view": "board", "progressive": "true"}
    seed = await board_page(api, selected, **params)
    assert fake.calls == ["GET /applications"]
    assert seed["board"] == board
    assert [item["id"] for item in seed["items"]] == ["app_other_1"]
    row = seed["items"][0]
    assert row["user"]["id"] == "u2"
    assert row["board_list_id"] == "list_screen"
    assert row["pulled"]["application_id"] == local["id"]
    assert row["pulled"]["tracker"]["company"] == "Local edit"
    fake.admin_users["a1"] = ["u1"]
    denied = await api.client.get("/v1/career-os/applications", headers=selected, params=params)
    assert denied.status_code == 404


async def test_legacy_offsets_decline_ambiguous_or_custom_source_counts(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    fake.supports_board_pages = False
    path = "/v1/career-os/applications"
    params = {"view": "board"}
    board_for(fake, "u1")
    assert (await api.client.get(path, headers=h, params=params)).status_code == 501
    fake.boards.clear()
    client = api.svc.career_os
    assert client is not None
    original = client.search

    async def opaque(token: str, params: dict[str, str]) -> dict[str, Any]:
        data = await original(token, params)
        return {**data, "next_cursor": "opaque-token"}

    monkeypatch.setattr(client, "search", opaque)
    assert (await api.client.get(path, headers=h, params=params)).status_code == 501
    monkeypatch.setattr(client, "search", original)
    copied = await pull(api, h)
    await api.client.patch("/v1/applications/" + copied["id"], headers=h, json={"stage": "offer"})
    eligible = (await api.client.get(path, headers=h, params=params)).json()
    assert eligible["linked_local_ids"] == [copied["id"]]
    assert eligible["panels"]["interview"]["total"] == 0
    assert eligible["panels"]["offer"]["total"] == 1
    assert eligible["panels"]["offer"]["items"][0]["pulled"]["application_id"] == copied["id"]
    narrowed = await api.client.get(path, headers=h, params={**params, "q": "Acme"})
    assert narrowed.status_code == 200, narrowed.text
    assert narrowed.json()["panels"]["offer"]["total"] == 1
    assert (
        narrowed.json()["panels"]["offer"]["items"][0]["pulled"]["application_id"] == copied["id"]
    )


async def test_slow_detail_keeps_verified_role_and_preserves_richer_saved_material(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    client = api.svc.career_os
    assert client is not None
    original = client.application
    path = "/v1/career-os/applications/app_acme_1/open"
    body = {"user_id": "u1", "company_hint": "Acme"}
    first = await api.client.post(path, headers=h, json=body)
    assert first.status_code == 200
    role = first.json()
    delegated = {**h, "x-copilot-profile": role["profile_id"]}
    local = "/v1/applications/" + role["id"]
    saved = await api.client.patch(local, headers=delegated, json={"note": "My private prep"})
    assert saved.status_code == 200
    remote = fake.apps["u1"]["app_acme_1"]
    remote["job_description"]["text"] = "Fresh responsibilities"
    remote["application"]["company"] = "Acme New"

    async def timeout(_token: str, _id: str) -> dict[str, Any]:
        raise CareerOsError(502, "detail upstream timed out")

    monkeypatch.setattr(client, "application", timeout)
    partial = await api.client.post(path, headers=delegated, json=body)
    assert partial.status_code == 200, partial.text
    peek = partial.json()
    assert peek["source_detail_pending"] is True
    assert peek["id"] == role["id"]
    assert peek["company"] == "Acme New"
    assert peek["note"] == "My private prep"
    assert peek["jd_text"] == role["jd_text"]
    assert peek["resume"]["version_id"] == role["resume"]["version_id"]
    assert (await api.client.get(local, headers=delegated)).json()["source_detail_pending"] is True
    monkeypatch.setattr(client, "application", original)
    fresh = (await api.client.post(path, headers=delegated, json=body)).json()
    assert not fresh.get("source_detail_pending")
    assert fresh["jd_text"] == "Fresh responsibilities"
    assert fresh["note"] == "My private prep"
    assert fresh["resume"]["version_id"] == role["resume"]["version_id"]


async def test_summary_open_needs_current_owner_access_and_never_lists_further_pages(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, h = api.user()
    await connect(api, fake, h, "a1")
    client = api.svc.career_os
    assert client is not None
    fake.supports_board_pages = False
    path = "/v1/career-os/applications/app_acme_1/open"
    prepared = await api.client.post(
        path, headers=h, json={"user_id": "u1", "company_hint": "Acme", "include_materials": False}
    )
    assert prepared.status_code == 200, prepared.text
    assert prepared.json()["source_detail_pending"] is True
    assert not any(call.startswith("GET /applications/") for call in fake.calls)
    assert fake.calls.count("GET /applications") == 1

    async def denied(_token: str, _id: str) -> dict[str, Any]:
        raise CareerOsError(403, "not authorized for this candidate")

    monkeypatch.setattr(client, "application", denied)
    fake.calls.clear()
    result = await api.client.post(path, headers=h, json={"user_id": "u1", "company_hint": "Acme"})
    assert result.status_code == 200, result.text
    assert result.json()["source_detail_pending"] is True
    assert fake.calls == ["GET /applications"]
    assert api.jobs.sent == []
    fake.supports_board_pages = True
    result = await api.client.post(path, headers=h, json={"user_id": "u1", "company_hint": "Acme"})
    assert result.status_code == 403

    async def failing(_token: str, _id: str) -> dict[str, Any]:
        raise CareerOsError(502, "document read timed out")

    monkeypatch.setattr(client, "application", failing)
    fake.admin_users["a1"] = ["u2"]
    revoked = await api.client.post(path, headers=h, json={"user_id": "u1", "company_hint": "Acme"})
    assert revoked.status_code == 404


async def test_lookup_batches_share_latency_and_remain_within_encoded_url_limit(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = api.svc.career_os
    assert client is not None
    active = peak = 0
    batches: list[list[str]] = []

    async def lookup(
        _token: str, ids: list[str], owner: str | None, q: str | None, *, card_view: bool = False
    ) -> dict[str, Any]:
        nonlocal active, peak
        assert (owner, q) == ("owner", "role")
        batches.append(ids)
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0)
        active -= 1
        return {"items": []}

    monkeypatch.setattr(client, "board_lookup", lookup)
    ids = [f"job_{n}" for n in range(350)] + [f"job_{n}" + ":" * 110 for n in range(100)]
    returned = [i async for i in lookup_batches(client, "token", ids, "owner", "role")]
    assert [v for b, _ in returned for v in b] == ids
    assert len(batches[0]) == 100
    assert peak == 3
    for batch in batches:
        assert len(batch) <= 100
        assert sum(len(v.replace(":", "%3A")) + len("&source_id=") for v in batch) <= 5_000


async def test_legacy_count_hints_revalidate_each_stage_and_are_scoped_to_live_authority(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, first = api.user()
    await connect(api, fake, first)
    _, other = api.user()
    await connect(api, fake, other, "u2")
    client = api.svc.career_os
    assert client is not None
    totals = {"applied": 6596, "interview": 4, "offer": 2, "rejected": 1}
    reads: list[tuple[str | None, int]] = []
    active = peak = 0
    granted = True

    async def provider(token: str, params: dict[str, str]) -> dict[str, Any]:
        nonlocal active, peak
        actual_owner = fake.tokens[token]
        assert params["user_id"] == actual_owner
        if not granted:
            raise CareerOsError(401, "link revoked")
        active += 1
        peak = max(active, peak)
        await asyncio.sleep(0)
        active -= 1
        stage = params.get("stage")
        offset, size = int(params.get("cursor") or 0), int(params["limit"])
        reads.append((stage, offset))
        lanes = {stage: totals[stage]} if stage else totals
        total = sum(lanes.values())
        entries: list[dict[str, Any]] = []
        for i in range(offset, min(offset + size, total)):
            left = i
            for lane, n in lanes.items():
                if left < n:
                    entries.append(
                        {
                            "id": f"{lane}_{left}",
                            "company": "Sample",
                            "role": "Engineer",
                            "stage": lane,
                            "user": {"id": actual_owner, "name": "Sample"},
                        }
                    )
                    break
                left -= n
        return {
            "items": entries,
            "next_cursor": str(offset + size) if offset + size < total else None,
        }

    monkeypatch.setattr(client, "search", provider)

    async def load(headers: dict[str, str], **extra: Any) -> int:
        reads.clear()
        reply = await board_page(api, headers, view="board", limit=12, **extra)
        assert {stage: p["total"] for stage, p in reply["panels"].items()} == totals
        return len(reads)

    cold = await load(first)
    assert 10 < cold <= 25
    assert 2 <= peak <= 3
    assert await load(first) == 7
    assert ("applied", 6595) in reads
    totals["applied"] -= 2
    totals["interview"] += 2
    assert await load(first) == 8  # Both changed lanes are verified despite unchanged global total.
    assert await load(first) == 7
    assert await load(first, q="other-term") > 10
    assert await load(other) > 10
    granted = False
    refused = await api.client.get(
        "/v1/career-os/applications", headers=first, params={"view": "board", "limit": 12}
    )
    assert refused.status_code == 409
    assert "panels" not in refused.json()


async def test_legacy_preview_stays_passive_until_direct_mock_start(
    api: Api, fake: FakeCareerOs, monkeypatch: pytest.MonkeyPatch
) -> None:
    uid, h = api.user()
    await connect(api, fake, h)
    fake.supports_board_pages = False
    api.process_accepted_work = False
    monkeypatch.setattr(practice, "practice_sources", AsyncMock(return_value=[]))
    path = "/v1/career-os/applications/app_acme_1/open"
    peek = await api.client.post(path, headers=h, json={"user_id": "u1", "preview_only": True})
    assert peek.status_code == 200, peek.text
    role = peek.json()
    assert role["source_detail_pending"]
    assert role["source_resume"]["kind"] == "tailored"
    assert role["jd_text"] == ""
    assert role["resume"] is None
    local = "/v1/applications/" + role["id"]
    assert (await api.client.get(local, headers=h)).status_code == 200
    assert (
        await api.client.get(
            "/v1/practice/context", headers=h, params={"application_id": role["id"]}
        )
    ).status_code == 200
    assert not any(c.startswith("GET /applications/") for c in fake.calls)
    assert not await api.admin.fetchval("select count(*) from app.operations where user_id=$1", uid)
    bad = await api.client.post(
        "/v1/practice/sessions",
        headers=h,
        json={
            "request_id": str(uuid.uuid4()),
            "application_id": role["id"],
            "spoken_language": "no-such-language",
        },
    )
    assert bad.status_code == 422
    assert not any(c.startswith("GET /applications/") for c in fake.calls)
    body = {"request_id": str(uuid.uuid4()), "application_id": role["id"]}
    for _ in range(2):
        mock = await api.client.post("/v1/practice/sessions", headers=h, json=body)
        assert mock.status_code == 202, mock.text
    hydrated = (await api.client.get(local, headers=h)).json()
    assert hydrated["session_setup_eligible"] is False
    assert hydrated["jd_text"] == fake.apps["u1"]["app_acme_1"]["job_description"]["text"]
    assert hydrated["resume"]["status"] == "extracting"
    assert sum(c.endswith("/resume-file") for c in fake.calls) == 1
    assert (
        await api.admin.fetchval(
            "select count(*) from app.operations where user_id=$1 and job_type='resume.extract'",
            uid,
        )
        == 1
    )


async def test_deferred_role_pairing_and_scheduling_only_build_on_selection(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    uid, h = api.user()
    await connect(api, fake, h)
    api.process_accepted_work = False
    route = "/v1/career-os/applications/app_acme_1/open"
    role = (
        await api.client.post(route, headers=h, json={"user_id": "u1", "preview_only": True})
    ).json()
    local = "/v1/applications/" + role["id"]
    version = role["resume"]["version_id"]
    for choice in (version, "auto", version):
        assert (
            await api.client.patch(local, headers=h, json={"resume_version_id": choice})
        ).status_code == 200
        assert (await api.client.get(local, headers=h)).json()["id"] == role["id"]
    interview = await api.client.post(
        "/v1/interviews",
        headers=h,
        json={
            "job_id": role["id"],
            "starts_at": (datetime.now(UTC) + timedelta(days=1)).isoformat(),
            "round": "technical",
        },
    )
    assert interview.status_code == 201
    assert not await api.admin.fetchval("select count(*) from app.operations where user_id=$1", uid)
    selected = await api.client.patch(local, headers=h, json={"prepare_for_session": True})
    assert selected.status_code == 200
    assert selected.json()["resume"]["status"] == "extracting"
    assert sum(c.endswith("/resume-file") for c in fake.calls) == 0
    # Once extraction has finished, the selected digest fans out to the role and its interview.
    await api.admin.execute(
        "update app.resume_versions set status='extracted' where id=$1", uuid.UUID(version)
    )
    await asyncio.gather(
        *(api.client.patch(local, headers=h, json={"prepare_for_session": True}) for _ in range(3))
    )
    packs = await api.admin.fetch(
        "select envelope->'payload'->>'context' as context from app.operations"
        " where user_id=$1 and job_type='pack.build'",
        uid,
    )
    assert {p["context"] for p in packs} == {
        "job:" + role["id"],
        "interview:" + interview.json()["id"],
    }


async def test_incomplete_old_provider_lookup_preserves_the_known_card(
    api: Api,
    fake: FakeCareerOs,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    fake.supports_board_pages = False
    client = api.svc.career_os
    assert client is not None
    monkeypatch.setattr(
        client, "board_lookup", AsyncMock(return_value={"items": [], "next_cursor": "25"})
    )
    query = await api.client.post(
        "/v1/career-os/applications/app_acme_1/open",
        headers=h,
        json={"user_id": "u1", "company_hint": "Acme", "preview_only": True},
    )
    assert query.status_code == 502
    assert not any(c.startswith("GET /applications/") for c in fake.calls)
    assert api.jobs.sent == []


async def test_automatic_local_tailored_resume_wins_over_pending_remote_file(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    fake.apps["u1"]["app_acme_1"]["resume_version"]["text"] = ""
    route = "/v1/career-os/applications/app_acme_1/open"
    role = (await api.client.post(route, headers=h, json={"user_id": "u1"})).json()
    saved = await api.client.post(
        "/v1/resumes",
        headers=h,
        json={
            "text": "My selected application-specific résumé.",
            "label": "My edited copy",
            "application_id": role["id"],
            "kind": "tailored",
        },
    )
    assert saved.status_code == 201, saved.text
    selected = await api.client.patch(
        "/v1/applications/" + role["id"], headers=h, json={"prepare_for_session": True}
    )
    assert selected.status_code == 200, selected.text
    assert selected.json()["resume"]["label"] == "My edited copy"
    assert not any(c.endswith("/resume-file") for c in fake.calls)


async def test_sparse_legacy_search_for_a_managed_owner_reconciles_matches_without_scanning(
    api: Api,
    fake: FakeCareerOs,
) -> None:
    _, admin = api.user()
    await connect(api, fake, admin, "a1")
    fake.supports_board_pages = False
    source = fake.apps["u2"]["app_other_1"]
    source["application"]["company"] = "Turn Signal"
    fake.apps["u1"]["app_acme_1"]["application"]["company"] = "Turn Private"
    opened = await api.client.post(
        "/v1/career-os/applications/app_other_1/open",
        headers=admin,
        json={"user_id": "u2", "company_hint": "Turn Signal"},
    )
    assert opened.status_code == 200, opened.text
    role = opened.json()
    selected = {**admin, "x-copilot-profile": role["profile_id"]}
    local = "/v1/applications/" + role["id"]
    assert (
        await api.client.patch(local, headers=selected, json={"stage": "offer"})
    ).status_code == 200

    async def search(query):
        fake.calls.clear()
        return await api.client.get(
            "/v1/career-os/applications",
            headers=selected,
            params={
                "view": "board",
                "include_board": "true",
                "q": query,
                "limit": 12,
            },
        )

    for query, total in [("turn", 1), ("no-match", 0)]:
        result = await search(query)
        assert result.status_code == 200, result.text
        assert fake.calls.count("GET /applications") == 1
        panels = result.json()["panels"]
        assert sum(p["total"] for p in panels.values()) == total
        assert [row["user"]["id"] for p in panels.values() for row in p["items"]] == ["u2"] * total
        assert panels["offer"]["total"] == total
    assert (
        await api.client.patch(local, headers=selected, json={"company": "Local Name"})
    ).status_code == 200
    renamed = await search("turn")
    assert renamed.status_code == 200
    assert sum(p["total"] for p in renamed.json()["panels"].values()) == 0
    # An absent remote row could be a renamed match or a withdrawn role. Defer
    # to full compatibility reconciliation instead of assuming a membership.
    assert (await search("Local")).status_code == 501


async def test_preview_dates_and_real_selection(api: Api, fake: FakeCareerOs) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    remote = fake.apps["u1"]["app_acme_1"]["application"]
    remote.update(created_at="2020-02-03T10:00:00Z", updated_at="2021-03-04T12:00:00Z")
    url = "/v1/career-os/applications/app_acme_1/open"

    async def browse(**options: Any) -> dict[str, Any]:
        response = await api.client.post(url, headers=h, json={"user_id": "u1", **options})
        assert response.status_code == 200, response.text
        return response.json()

    role = await browse(preview_only=True)
    assert role["session_setup_eligible"] is False
    assert (role["created_at"], role["updated_at"]) == (
        "2020-02-03T10:00:00+00:00",
        "2021-03-04T12:00:00+00:00",
    )
    assert (await browse())["updated_at"] == role["updated_at"]
    assert (await browse())["career_os"]["pulled_at"] == (await browse())["career_os"]["pulled_at"]
    remote.update(role="Updated upstream", updated_at=None)
    refreshed = await browse()
    assert refreshed["role"] == "Updated upstream"
    assert refreshed["updated_at"] == role["created_at"]
    native = "/v1/applications/" + role["id"]
    edited = (
        await api.client.patch(native, headers=h, json={"stage": "offer", "note": "Saved locally"})
    ).json()
    assert edited["updated_at"] > role["updated_at"]
    assert (
        await api.client.patch(native, headers=h, json={"stage": "offer", "note": "Saved locally"})
    ).json()["updated_at"] == edited["updated_at"]
    assert (await browse())["updated_at"] == edited["updated_at"]
    assert (await browse())["stage"] == "offer"
    assert (await browse())["session_setup_eligible"] is False
    listed = (await api.client.get("/v1/career-os/applications", headers=h)).json()["items"][0]
    assert listed["updated_at"] == edited["updated_at"]
    for warm in ({}, {"preparation_context": "mock"}):
        response = await api.client.patch(
            native, headers=h, json={"prepare_for_session": True, **warm}
        )
        assert response.status_code == 200, response.text
        assert response.json()["session_setup_eligible"] is False
    assert (
        await api.client.patch(
            native, headers=h, json={"prepare_for_session": True, "preparation_context": "real"}
        )
    ).json()["session_setup_eligible"] is True
    assert (await browse())["updated_at"] == edited["updated_at"]
    assert (await browse())["session_setup_eligible"] is True


async def test_repair_keeps_historic_explicit_import(api: Api, fake: FakeCareerOs) -> None:
    _, h = api.user()
    await connect(api, fake, h)
    url = "/v1/career-os/applications/app_acme_1/open"
    initial = (await api.client.post(url, headers=h, json={"user_id": "u1"})).json()
    key = uuid.UUID(initial["id"])
    await api.admin.execute(
        "update app.applications set requires_setup_selection=false,career_os_baseline=null,"
        "source_clock_verified=false,pulled_at=now(),updated_at=now(),created_at=now() where id=$1",
        key,
    )
    for _ in range(2):
        result = await api.client.post(url, headers=h, json={"user_id": "u1"})
        assert result.status_code == 200, result.text
        assert result.json()["session_setup_eligible"] is True
        assert result.json()["created_at"] == initial["created_at"]
    fake.apps["u1"]["app_acme_1"]["application"]["role"] = "Edited upstream"
    assert (await api.client.post(url, headers=h, json={"user_id": "u1"})).json()[
        "session_setup_eligible"
    ] is True


@pytest.mark.parametrize("updated", [None, "2020-03-04T12:00:00Z"])
async def test_unknown_source_creation_never_displays_import_time(
    api: Api, fake: FakeCareerOs, updated: str | None
) -> None:
    _, headers = api.user()
    await connect(api, fake, headers)
    fake.apps["u1"]["app_acme_1"]["application"].update(created_at=None, updated_at=updated)
    response = await api.client.post(
        "/v1/career-os/applications/app_acme_1/open", headers=headers, json={"user_id": "u1"}
    )
    assert response.status_code == 200, response.text
    role = response.json()
    assert role["created_at"] is None
    assert role["updated_at"] == ("2020-03-04T12:00:00+00:00" if updated else None)
    roles = (await api.client.get("/v1/applications", headers=headers)).json()["applications"]
    assert [(a["created_at"], a["updated_at"]) for a in roles] == [(None, role["updated_at"])]
    changed = await api.client.patch(
        "/v1/applications/" + role["id"], headers=headers, json={"note": "Deliberate edit"}
    )
    assert changed.json()["created_at"] is None
    assert changed.json()["updated_at"]
