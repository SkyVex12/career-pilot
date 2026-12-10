"""Guest seats (ARCHITECTURE.md, "Guest seats"): invite by email, accept, admit, change,
remove, and the limits, against the docker compose stack. A live call is the gateway's state
in Valkey, written here as the gateway writes it."""

import asyncio
import json
import uuid
from collections.abc import Iterator
from typing import Any

import jwt as pyjwt
import pytest
from pydantic import SecretStr

from copilot_api.routes import screen_returns
from copilot_api.testing import Api
from copilot_core import keys, seats
from copilot_core.livekit import LiveKit, LiveKitError, host_proof_hash

pytestmark = [pytest.mark.stack, pytest.mark.asyncio(loop_scope="session")]


async def live_call(api: Api, uid: uuid.UUID, status: str = "active") -> uuid.UUID:
    sid = uuid.uuid4()
    await api.admin.execute(
        "insert into app.sessions(id,user_id,mode,started_at,store_transcript)"
        " values($1,$2,'interview',now(),true)",
        sid,
        uid,
    )
    await api.svc.valkey.hset(
        keys.sess_state(sid),
        mapping={"user_id": str(uid), "status": status, "mode": "interview", "title": "Acme"},
    )
    return sid


async def account(api: Api, name: str) -> tuple[uuid.UUID, dict[str, str], str]:
    uid, h = api.user(name)
    r = await api.client.get("/v1/me", headers=h)  # the first request makes the account
    assert r.status_code == 200, r.text
    return uid, h, r.json()["email"]


async def mirror(api: Api, sid: uuid.UUID, seat_id: str) -> seats.SeatRecord | None:
    return await seats.read_one(api.svc.valkey, sid, seat_id)


async def invite(api: Api, h: dict[str, str], sid: uuid.UUID, email: str, **body: Any) -> Any:
    return await api.client.post(
        f"/v1/sessions/{sid}/seats", headers=h, json={"email": email, **body}
    )


async def test_an_invite_lets_the_guest_in_at_once(api: Api) -> None:
    """The host's invite is the permission: the seat is admitted, and the guest can join with
    nothing to accept and no one to wait for. The host can still narrow or remove it."""
    host, hh, _ = await account(api, "Alex")
    guest, gh, guest_email = await account(api, "Blair")
    sid = await live_call(api, host)

    r = await invite(api, hh, sid, f"  {guest_email.upper()} ")
    assert (r.status_code, r.json()) == (202, {"status": "sent"})
    listed = (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()["seats"]
    assert [(s["name"], s["status"], s["capabilities"]) for s in listed] == [
        ("Blair", "admitted", ["view", "note"])
    ]
    assert listed[0]["admitted_at"] is not None
    seat_id = listed[0]["seat_id"]
    rec = await mirror(api, sid, seat_id)
    assert rec is not None
    assert rec.admitted
    assert rec.host_name == "Alex"
    assert rec.guest_id == str(guest)
    ctl = await api.svc.valkey.xrange(keys.sess_ctl(sid))
    assert ctl
    assert ctl[-1][1] == {b"k": b"seats"}

    mine = (await api.client.get("/v1/seats", headers=gh)).json()["seats"]
    assert [(s["seat_id"], s["status"], s["host_name"], s["title"]) for s in mine] == [
        (seat_id, "admitted", "Alex", "Acme")
    ]
    # Narrower: notes off. The mirror carries it at once, with a new rev.
    r = await api.client.patch(
        f"/v1/sessions/{sid}/seats/{seat_id}", headers=hh, json={"capabilities": []}
    )
    assert r.json()["capabilities"] == ["view"]
    rec = await mirror(api, sid, seat_id)
    assert rec is not None
    assert rec.capabilities == ["view"]
    assert rec.rev == 2
    r = await api.client.delete(f"/v1/sessions/{sid}/seats/{seat_id}", headers=hh)
    assert r.status_code == 204
    assert (await mirror(api, sid, seat_id)).status == "removed"  # type: ignore[union-attr]
    assert (await api.client.get("/v1/seats", headers=gh)).json()["seats"] == []
    # Removing again is a retry: it writes the mirror again. An unknown seat is 404.
    r = await api.client.delete(f"/v1/sessions/{sid}/seats/{seat_id}", headers=hh)
    assert r.status_code == 204
    r = await api.client.delete(f"/v1/sessions/{sid}/seats/{uuid.uuid4()}", headers=hh)
    assert r.status_code == 404
    # Removed, the guest may be invited again.
    assert (await invite(api, hh, sid, guest_email)).status_code == 202


async def test_an_invite_says_nothing_about_who_has_an_account(api: Api) -> None:
    host, hh, host_email = await account(api, "Alex")
    sid = await live_call(api, host)
    for email in ("nobody-here@example.com", host_email):
        r = await invite(api, hh, sid, email)
        assert (r.status_code, r.json()) == (202, {"status": "sent"})
    assert (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()["seats"] == []
    assert await api.svc.valkey.exists(keys.sess_seats(sid)) == 0


async def test_only_the_host_of_a_live_call_invites(api: Api) -> None:
    host, hh, _ = await account(api, "Alex")
    _, oh, _ = await account(api, "Other")
    _, _, guest_email = await account(api, "Blair")
    sid = await live_call(api, host)
    assert (await invite(api, oh, sid, guest_email)).status_code == 404
    ended = await live_call(api, host, status="ended")
    assert (await invite(api, hh, ended, guest_email)).status_code == 409
    assert (await invite(api, hh, sid, guest_email, capabilities=["voice"])).status_code == 422
    assert (await invite(api, hh, uuid.uuid4(), guest_email)).status_code == 404


async def test_a_guest_sees_only_their_own_seats_and_only_while_live(api: Api) -> None:
    host, hh, _ = await account(api, "Alex")
    _, gh, guest_email = await account(api, "Blair")
    _, oh, _ = await account(api, "Other")
    sid = await live_call(api, host)
    await invite(api, hh, sid, guest_email)
    assert len((await api.client.get("/v1/seats", headers=gh)).json()["seats"]) == 1
    assert (await api.client.get("/v1/seats", headers=oh)).json()["seats"] == []
    await api.svc.valkey.hset(keys.sess_state(sid), "status", "ended")
    assert (await api.client.get("/v1/seats", headers=gh)).json()["seats"] == []
    # After the call the guest has nothing of it, as the host's History does.
    assert (await api.client.get(f"/v1/sessions/{sid}", headers=gh)).status_code == 404


async def test_limits(api: Api) -> None:
    host, hh, _ = await account(api, "Alex")
    sid = await live_call(api, host)
    guests = [await account(api, f"Guest {i}") for i in range(seats.MAX_GUESTS + 1)]
    # Every invite admits: at most MAX_GUESTS of them per call.
    for _, _, email in guests[: seats.MAX_GUESTS]:
        assert (await invite(api, hh, sid, email)).status_code == 202
    assert (await invite(api, hh, sid, guests[-1][2])).status_code == 409
    # Invites per hour, per host account, across calls.
    other = await live_call(api, host)
    sent = seats.MAX_GUESTS + 1
    codes = []
    for _ in range(seats.INVITES_PER_HOUR - sent + 1):
        codes.append((await invite(api, hh, other, "nobody-here@example.com")).status_code)
    assert codes[-1] == 429
    assert set(codes[:-1]) == {202}


async def test_the_mirror_round_trips(api: Api) -> None:
    record = seats.SeatRecord("s", "g", "Blair", "admitted", ["view", "note"], 3, "Alex", 1.0)
    again = seats.SeatRecord.from_json(record.to_json())
    assert again == record
    assert again.effective_status == "expired"
    assert not again.may("note")  # expired in 1970
    assert json.loads(record.to_json())["host_name"] == "Alex"


async def test_host_changes_can_be_sent_again(api: Api) -> None:
    """A change recorded while Valkey could not take it is sent again: the mirror follows."""
    host, hh, _ = await account(api, "Alex")
    _, gh, guest_email = await account(api, "Blair")
    sid = await live_call(api, host)
    await invite(api, hh, sid, guest_email)
    seat_id = (await api.client.get("/v1/seats", headers=gh)).json()["seats"][0]["seat_id"]
    path = f"/v1/sessions/{sid}/seats/{seat_id}"
    await api.svc.valkey.delete(keys.sess_seats(sid))  # as if the mirror write was lost
    assert (await api.client.patch(path, headers=hh, json={"admit": True})).status_code == 200
    rec = await mirror(api, sid, seat_id)
    assert rec is not None
    assert rec.admitted
    assert (await api.client.delete(path, headers=hh)).status_code == 204
    await api.svc.valkey.delete(keys.sess_seats(sid))
    assert (await api.client.delete(path, headers=hh)).status_code == 204
    rec = await mirror(api, sid, seat_id)
    assert rec is not None
    assert rec.status == "removed"


@pytest.fixture
def voice_on(api: Api) -> Iterator[None]:
    """A LiveKit project for the API (a name that resolves nowhere: removals log and go on)."""
    s = api.svc.settings
    s.livekit_url, s.livekit_api_key = "wss://lk.invalid", "APItest"
    s.livekit_api_secret = SecretStr("t" * 40)
    try:
        yield
    finally:
        s.livekit_url = s.livekit_api_key = s.livekit_api_secret = None


def lk_claims(token: str) -> dict[str, Any]:
    return pyjwt.decode(token, "t" * 40, algorithms=["HS256"])


async def test_voice_is_granted_only_where_livekit_is_set_up(api: Api) -> None:
    host, hh, _ = await account(api, "Alex")
    _, _, guest_email = await account(api, "Blair")
    sid = await live_call(api, host)
    r = await invite(api, hh, sid, guest_email, capabilities=["view", "voice"])
    assert r.status_code == 422
    listed = (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()
    assert listed["voice"] is False  # the app offers no voice switch
    assert (await api.client.post(f"/v1/sessions/{sid}/voice", headers=hh)).status_code == 404


async def test_the_host_listens_and_a_guest_with_voice_speaks(api: Api, voice_on: None) -> None:
    host, hh, _ = await account(api, "Alex")
    _, gh, guest_email = await account(api, "Blair")
    _, oh, other_email = await account(api, "Other")
    sid = await live_call(api, host)
    assert (
        await invite(api, hh, sid, guest_email, capabilities=["view", "voice"])
    ).status_code == 202
    assert (await invite(api, hh, sid, other_email)).status_code == 202  # no voice
    mine = {
        s["name"]: s
        for s in (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()["seats"]
    }

    assert (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()["voice"] is True
    r = await api.client.post(f"/v1/sessions/{sid}/voice", headers=hh)
    assert r.status_code == 200, r.text
    host_token = r.json()
    assert (host_token["url"], host_token["room"], host_token["identity"]) == (
        "wss://lk.invalid",
        f"seat-{sid}",
        "host",
    )
    video = lk_claims(host_token["token"])["video"]
    assert (video["canSubscribe"], video["canPublish"]) == (True, False)

    seat = mine["Blair"]["seat_id"]
    r = await api.client.post(f"/v1/seats/{seat}/voice", headers=gh)
    assert r.status_code == 200, r.text
    c = lk_claims(r.json()["token"])
    assert c["sub"] == f"seat:{seat}"
    assert (c["video"]["canPublish"], c["video"]["canSubscribe"]) == (True, False)
    assert c["video"]["canPublishSources"] == ["microphone"]

    # No voice granted, someone else's seat, or voice taken away: no token.
    other = mine["Other"]["seat_id"]
    assert (await api.client.post(f"/v1/seats/{other}/voice", headers=oh)).status_code == 403
    assert (await api.client.post(f"/v1/seats/{seat}/voice", headers=oh)).status_code == 404
    r = await api.client.patch(
        f"/v1/sessions/{sid}/seats/{seat}", headers=hh, json={"capabilities": ["view"]}
    )
    assert r.status_code == 200  # LiveKit unreachable here: the removal is logged, not fatal
    assert (await api.client.post(f"/v1/seats/{seat}/voice", headers=gh)).status_code == 403
    await api.svc.valkey.hset(keys.sess_state(sid), "status", "ended")
    assert (await api.client.post(f"/v1/sessions/{sid}/voice", headers=hh)).status_code == 409


async def test_the_screen_is_granted_only_where_livekit_is_set_up(api: Api) -> None:
    host, hh, _ = await account(api, "Alex")
    _, _, guest_email = await account(api, "Blair")
    sid = await live_call(api, host)
    r = await invite(api, hh, sid, guest_email, capabilities=["view", "device.view"])
    assert r.status_code == 422
    listed = (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()
    assert listed["screen"] is False
    assert (await api.client.post(f"/v1/sessions/{sid}/screen", headers=hh)).status_code == 404


async def test_explicit_invited_control_is_scoped_to_a_live_admitted_seat(
    api: Api, voice_on: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    cutoffs: list[int] = []

    async def remove(_self: LiveKit, room: str, identity: str, *, revoke_token_ts: int) -> bool:
        assert (room, identity) == (f"screen-{sid}", f"seat:{seat['seat_id']}")
        cutoffs.append(revoke_token_ts)
        return True

    monkeypatch.setattr(LiveKit, "remove", remove)
    host, hh, _ = await account(api, "Alex")
    _, gh, email = await account(api, "Blair")
    sid = await live_call(api, host)
    caps = ["view", "device.view", "device.control"]
    assert (await invite(api, hh, sid, email, control_on_share=True)).status_code == 422
    assert (
        await invite(api, hh, sid, email, capabilities=caps, control_on_share=True)
    ).status_code == 202
    seat = (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()["seats"][0]
    assert seat["control_on_share"] is True
    url = f"/v1/sessions/{sid}/seats/{seat['seat_id']}"
    screen = f"/v1/seats/{seat['seat_id']}/screen"
    joined = (await api.client.post(screen, headers=gh)).json()
    assert joined["control_on_share"] is True
    original_nbf = lk_claims(joined["token"])["nbf"]
    check = await api.client.post(url + "/control-check", headers=hh)
    assert check.status_code == 200
    assert 0 < check.json()["valid_for_ms"] <= seats.SEAT_MAX_S * 1000
    assert "no-store" in check.headers["Cache-Control"]
    assert (await api.client.post(url + "/control-check", headers=gh)).status_code == 404
    other_session = await live_call(api, host)
    wrong = f"/v1/sessions/{other_session}/seats/{seat['seat_id']}/control-check"
    assert (await api.client.post(wrong, headers=hh)).status_code == 403
    assert (
        await api.client.patch(url, headers=hh, json={"capabilities": ["view", "device.view"]})
    ).status_code == 200
    # A legacy hand-approved capability change must not silently restore the invitation.
    assert (await api.client.patch(url, headers=hh, json={"capabilities": caps})).status_code == 200
    renewed = (await api.client.post(screen, headers=gh)).json()
    assert renewed["control_on_share"] is False
    (revoked,) = cutoffs
    assert original_nbf < revoked <= lk_claims(renewed["token"])["nbf"]
    assert (await api.client.post(url + "/control-check", headers=hh)).status_code == 403
    assert (
        await api.client.patch(
            url, headers=hh, json={"capabilities": caps, "control_on_share": True}
        )
    ).status_code == 200
    granted = (await api.client.post(screen, headers=gh)).json()
    assert granted["control_on_share"] is True
    assert len(cutoffs) == 2
    assert lk_claims(renewed["token"])["nbf"] < cutoffs[1] <= lk_claims(granted["token"])["nbf"]
    await api.admin.execute(
        "update app.session_seats set expires_at=now() where id=$1", uuid.UUID(seat["seat_id"])
    )
    assert (await api.client.post(url + "/control-check", headers=hh)).status_code == 403
    await api.svc.valkey.hset(keys.sess_state(sid), "status", "ended")
    assert (await api.client.post(url + "/control-check", headers=hh)).status_code == 409


async def test_control_needs_view(api: Api, voice_on: None) -> None:
    host, hh, _ = await account(api, "Alex")
    _, _, guest_email = await account(api, "Blair")
    sid = await live_call(api, host)
    r = await invite(api, hh, sid, guest_email, capabilities=["view", "device.control"])
    assert r.status_code == 422


async def test_the_host_shares_the_screen_and_a_guest_watches(
    api: Api, voice_on: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    dropped: list[uuid.UUID] = []

    async def drop_screen(_svc: object, _session: uuid.UUID, seat: uuid.UUID) -> None:
        dropped.append(seat)

    monkeypatch.setattr("copilot_api.routes.seats._drop_screen", drop_screen)
    host, hh, _ = await account(api, "Alex")
    _, gh, guest_email = await account(api, "Blair")
    _, oh, other_email = await account(api, "Other")
    sid = await live_call(api, host)
    r = await invite(api, hh, sid, guest_email, capabilities=["view", "device.view"])
    assert r.status_code == 202
    assert (await invite(api, hh, sid, other_email)).status_code == 202  # no screen
    listed = (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()
    assert listed["screen"] is True
    mine = {s["name"]: s for s in listed["seats"]}

    # The host: its own room, sharing the screen only.
    r = await api.client.post(f"/v1/sessions/{sid}/screen", headers=hh)
    assert r.status_code == 200, r.text
    assert (r.json()["room"], r.json()["identity"]) == (f"screen-{sid}", "host")
    video = lk_claims(r.json()["token"])["video"]
    assert video["canPublishSources"] == ["screen_share"]
    assert video["canPublishData"] is True

    # A viewer may send quality and consent requests, but has no input grant.
    seat = mine["Blair"]["seat_id"]
    r = await api.client.post(f"/v1/seats/{seat}/screen", headers=gh)
    assert r.status_code == 200, r.text
    assert r.json()["control"] is False
    assert r.json()["can_request_control"] is True
    video = lk_claims(r.json()["token"])["video"]
    assert (video["canPublish"], video["canSubscribe"], video["canPublishData"]) == (
        False,
        True,
        True,
    )

    # With control: data too, still nothing published.
    r = await api.client.patch(
        f"/v1/sessions/{sid}/seats/{seat}",
        headers=hh,
        json={"capabilities": ["view", "device.view", "device.control"]},
    )
    assert r.status_code == 200, r.text
    r = await api.client.post(f"/v1/seats/{seat}/screen", headers=gh)
    assert r.json()["control"] is True
    assert dropped == []  # Approval must preserve the viewer and pending consent request.
    r = await api.client.patch(
        f"/v1/sessions/{sid}/seats/{seat}",
        headers=hh,
        json={"capabilities": ["view", "device.view"]},
    )
    assert r.status_code == 200
    assert dropped == []  # Revocation is enforced by the host input gate without a room bounce.
    r = await api.client.post(f"/v1/seats/{seat}/screen", headers=gh)
    assert r.json()["control"] is False
    video = lk_claims(r.json()["token"])["video"]
    assert (video["canPublish"], video["canPublishData"]) == (False, True)

    # Without the grant, someone else's seat, the grant taken away, or the call over: none.
    other = mine["Other"]["seat_id"]
    assert (await api.client.post(f"/v1/seats/{other}/screen", headers=oh)).status_code == 403
    assert (await api.client.post(f"/v1/seats/{seat}/screen", headers=oh)).status_code == 404
    r = await api.client.patch(
        f"/v1/sessions/{sid}/seats/{seat}", headers=hh, json={"capabilities": ["view"]}
    )
    assert r.status_code == 200
    assert (await api.client.post(f"/v1/seats/{seat}/screen", headers=gh)).status_code == 403
    # An approval based on stale viewer permissions cannot restore revoked screen access.
    r = await api.client.patch(
        f"/v1/sessions/{sid}/seats/{seat}",
        headers=hh,
        json={
            "capabilities": ["view", "device.view", "device.control"],
            "expected_capabilities": ["view", "device.view"],
        },
    )
    assert r.status_code == 409
    assert "permissions changed" in r.json()["detail"]
    assert (await api.client.post(f"/v1/seats/{seat}/screen", headers=gh)).status_code == 403
    assert dropped == [uuid.UUID(seat)]
    await api.svc.valkey.hset(keys.sess_state(sid), "status", "ended")
    assert (await api.client.post(f"/v1/sessions/{sid}/screen", headers=hh)).status_code == 409


async def test_mobile_host_voice_does_not_replace_desktop_and_is_receive_only(
    api: Api, voice_on: None
) -> None:
    host, hh, _ = await account(api, "Mobile host")
    _, other, _ = await account(api, "Unrelated")
    sid = await live_call(api, host)
    device_id = uuid.uuid4()
    desktop = await api.client.post(f"/v1/sessions/{sid}/voice", headers=hh)
    mobile = await api.client.post(f"/v1/sessions/{sid}/voice?device_id={device_id}", headers=hh)
    assert desktop.status_code == mobile.status_code == 200
    assert desktop.json()["identity"] == "host"
    assert mobile.json()["identity"] == f"host:{device_id}"
    video = lk_claims(mobile.json()["token"])["video"]
    assert video["canSubscribe"] is True
    assert video["canPublish"] is False
    assert video["canPublishData"] is False
    assert (
        await api.client.post(f"/v1/sessions/{sid}/voice?device_id={device_id}", headers=other)
    ).status_code == 404
    assert (
        await api.client.post(f"/v1/sessions/{sid}/voice?device_id=invalid", headers=hh)
    ).status_code == 422


async def test_private_screen_return(
    api: Api, voice_on: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api.svc.settings, "screen_return_enabled", True)
    host, hh, _ = await account(api, "Host")
    _, ah, first_email = await account(api, "First helper")
    _, bh, second_email = await account(api, "Second helper")
    sid = await live_call(api, host)
    proof = "a2" * 32
    await api.svc.valkey.hset(
        keys.sess_state(sid),
        mapping={
            "account_id": str(host),
            "task_id": "test",
            "screen_host_hash": host_proof_hash(proof),
        },
    )
    await api.svc.valkey.set(keys.sess_lease(sid), "test", ex=120)
    assert (await invite(api, hh, sid, first_email)).status_code == 202
    assert (await invite(api, hh, sid, second_email)).status_code == 202
    first, second = [
        s["seat_id"]
        for s in (await api.client.get(f"/v1/sessions/{sid}/seats", headers=hh)).json()["seats"]
    ]
    host_url = f"/v1/sessions/{sid}/screen-return"
    a_url, b_url = (f"/v1/seats/{seat}/screen-return" for seat in (first, second))
    denied = await api.client.get(host_url, headers=hh)
    assert denied.status_code == 403
    assert denied.headers["Cache-Control"] == "private, no-store"
    assert (await api.client.get(host_url, headers=ah)).status_code == 404
    hh = hh | {"X-CoRuby-Host-Proof": proof}
    assert (await api.client.get(host_url, headers=hh)).json()["revision"] == 0
    # Concurrent host windows cannot both select a presenter at the same revision.
    choices = await asyncio.gather(
        *(
            api.client.put(host_url, headers=hh, json={"seat_id": seat, "expected_revision": 0})
            for seat in (first, second)
        )
    )
    assert sorted(r.status_code for r in choices) == [200, 409]
    selected = next(r.json() for r in choices if r.status_code == 200)
    if selected["seat_id"] != first:
        first, second, a_url, b_url, ah, bh = second, first, b_url, a_url, bh, ah
    gid = {"grant_id": selected["grant_id"]}
    discovery = await api.client.get(a_url, headers=ah)
    assert discovery.json() == selected
    assert discovery.headers["Cache-Control"] == "private, no-store"
    assert (await api.client.get(b_url, headers=bh)).json()["grant_id"] is None
    # The same isolation holds in Postgres if the endpoint's identity filter is removed.
    unselected = api.verifier.principals[bh["Authorization"].removeprefix("Bearer ")]
    async with api.svc.tx(unselected) as conn:
        assert not await conn.fetchval(
            "select exists(select 1 from app.screen_returns where session_id=$1)", sid
        )
    assert (await api.client.post(b_url + "/token", headers=bh, json=gid)).status_code == 403
    assert (await api.client.post(a_url + "/token", headers=bh, json=gid)).status_code == 404
    host_join = await api.client.post(host_url + "/token", headers=hh, json=gid)
    assert host_join.headers["Cache-Control"] == "private, no-store"
    viewer = host_join.json()
    publisher = (await api.client.post(a_url + "/token", headers=ah, json=gid)).json()
    assert viewer["room"] == publisher["room"] == f"screen-return-{sid}-{first}-{gid['grant_id']}"
    for result, identity, send in ((viewer, "host", False), (publisher, f"seat:{first}", True)):
        claims = lk_claims(result["token"])
        rights = claims["video"]
        assert (claims["sub"], rights["canPublish"], rights["canSubscribe"]) == (
            identity,
            send,
            not send,
        )
        assert rights["canPublishData"] is False
        assert rights.get("canPublishSources", []) == (["screen_share"] if send else [])
    response = await api.client.post(
        host_url + "/quality", headers=hh, json=gid | {"quality": "720p"}
    )
    assert response.json() == selected | {"quality": "720p"}
    assert (await api.client.get(a_url, headers=ah)).json() == response.json()
    assert (
        await api.client.put(host_url, headers=hh, json={"seat_id": first, "expected_revision": 0})
    ).json() == response.json()
    replaced = (
        await api.client.put(host_url, headers=hh, json={"seat_id": second, "expected_revision": 1})
    ).json()
    assert replaced["grant_id"] != gid["grant_id"]
    assert replaced["quality"] is None
    assert (await api.client.post(a_url + "/token", headers=ah, json=gid)).status_code == 403
    assert (await api.client.post(host_url + "/token", headers=hh, json=gid)).status_code == 409
    evictions = await api.admin.fetch(
        "select identity from app.screen_room_evictions where room=$1",
        viewer["room"],
    )
    assert {r["identity"] for r in evictions} == {"host", f"seat:{first}"}
    # Losing the host desktop binding prevents any more media joins in that grant.
    await api.svc.valkey.hset(keys.sess_state(sid), "screen_host_hash", host_proof_hash("b3" * 32))
    assert (await api.client.get(host_url, headers=hh)).status_code == 403
    assert (await api.client.get(b_url, headers=bh)).json()["grant_id"] is None
    # Seat removal and finalization retire participants even without a connected client.
    await api.admin.execute(
        "update app.session_seats set status='removed' where id=$1", uuid.UUID(second)
    )
    assert await api.admin.fetchval(
        "select grant_id is null and revision=3 from app.screen_returns where session_id=$1", sid
    )
    new_headers = hh | {"X-CoRuby-Host-Proof": "b3" * 32}
    fourth = (
        await api.client.put(
            host_url, headers=new_headers, json={"seat_id": first, "expected_revision": 3}
        )
    ).json()
    fourth_room = f"screen-return-{sid}-{first}-{fourth['grant_id']}"
    # Make the captured grant deadline due. A disconnected helper cannot delay expiry.
    await api.admin.execute(
        "update app.screen_returns set expires_at=now()-interval '1 second' where session_id=$1",
        sid,
    )
    removals: set[tuple[str, str]] = set()

    async def remove(_self: LiveKit, room: str, identity: str, *, revoke_token_ts: int) -> bool:
        assert revoke_token_ts > 0
        if room == fourth_room and identity == "host" and (room, identity) not in removals:
            removals.add((room, identity))
            raise LiveKitError("temporarily unavailable")
        removals.add((room, identity))
        return True

    monkeypatch.setattr(LiveKit, "remove", remove)
    await screen_returns.retire_invalid_grants(api.svc)
    await screen_returns.drain_evictions(api.svc)
    assert (await api.client.get(host_url, headers=new_headers)).json()["grant_id"] is None
    assert (
        await api.admin.fetchval(
            "select count(*) from app.screen_room_evictions where room=$1", fourth_room
        )
        == 1
    )
    await api.admin.execute(
        "update app.screen_room_evictions set retry_after=now() where room=$1", fourth_room
    )
    await screen_returns.drain_evictions(api.svc)
    assert (
        await api.admin.fetchval(
            "select count(*) from app.screen_room_evictions where room=$1", fourth_room
        )
        == 0
    )
    await api.admin.execute("update app.sessions set ended_at=now() where id=$1", sid)
    assert (
        await api.admin.fetchval(
            "select count(*) from app.screen_room_evictions where room=$1",
            f"screen-{sid}",
        )
        == 3
    )


async def test_forward_screen_regrant_fences_delayed_eviction(
    api: Api, voice_on: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    host, hh, _ = await account(api, "Owner")
    _, gh, email = await account(api, "Viewer")
    sid = await live_call(api, host)
    assert (await invite(api, hh, sid, email, capabilities=["device.view"])).status_code == 202
    seats_url = f"/v1/sessions/{sid}/seats"
    seat = (await api.client.get(seats_url, headers=hh)).json()["seats"][0]["seat_id"]
    joins = f"/v1/seats/{seat}/screen"
    edit = f"{seats_url}/{seat}"
    original = lk_claims((await api.client.post(joins, headers=gh)).json()["token"])
    cutoffs: list[int] = []
    admin_down = True

    async def remove(_self: LiveKit, room: str, identity: str, *, revoke_token_ts: int) -> bool:
        assert (room, identity) == (f"screen-{sid}", f"seat:{seat}")
        if admin_down:
            raise LiveKitError("LiveKit unavailable")
        cutoffs.append(revoke_token_ts)
        return True

    monkeypatch.setattr(LiveKit, "remove", remove)
    assert (await api.client.patch(edit, headers=hh, json={"capabilities": []})).status_code == 200
    assert (await api.client.post(joins, headers=gh)).status_code == 403
    assert (
        await api.client.patch(edit, headers=hh, json={"capabilities": ["device.view"]})
    ).status_code == 200
    assert (await api.client.post(joins, headers=gh)).status_code == 503
    admin_down = False
    # A worker that already claimed this identity can wake after its regrant.
    # Only one RPC occurs and it precedes the new credential.
    renewed, _ = await asyncio.gather(
        api.client.post(joins, headers=gh),
        screen_returns.evict_if_due(api.svc, f"screen-{sid}", f"seat:{seat}"),
    )
    assert renewed.status_code == 200, renewed.text
    (cutoff,) = cutoffs
    assert original["nbf"] < cutoff <= lk_claims(renewed.json()["token"])["nbf"]
    await screen_returns.evict_if_due(api.svc, f"screen-{sid}", f"seat:{seat}")
    assert cutoffs == [cutoff]


async def test_screen_return_rollout_retires_grants_but_preserves_forward_and_voice(
    api: Api, voice_on: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert type(api.svc.settings).model_fields["screen_return_enabled"].default is False
    monkeypatch.setattr(api.svc.settings, "screen_return_enabled", False)
    host, hh, _ = await account(api, "Host")
    _, gh, email = await account(api, "Helper")
    sid = await live_call(api, host)
    proof = "d4" * 32
    hh = hh | {"X-CoRuby-Host-Proof": proof}
    await api.svc.valkey.hset(
        keys.sess_state(sid),
        mapping={
            "account_id": str(host),
            "task_id": "rollout",
            "screen_host_hash": host_proof_hash(proof),
        },
    )
    await api.svc.valkey.set(keys.sess_lease(sid), "rollout", ex=120)
    assert (
        await invite(api, hh, sid, email, capabilities=["device.view", "voice"])
    ).status_code == 202
    seats_url = f"/v1/sessions/{sid}/seats"
    media = (await api.client.get(seats_url, headers=hh)).json()
    assert (media["screen_return"], media["screen"], media["voice"]) == (False, True, True)
    seat = media["seats"][0]["seat_id"]
    host_url = f"/v1/sessions/{sid}/screen-return"
    guest_url = f"/v1/seats/{seat}/screen-return"
    choice = {"expected_revision": 0, "seat_id": seat}
    assert (await api.client.put(host_url, headers=hh, json=choice)).status_code == 404

    monkeypatch.setattr(api.svc.settings, "screen_return_enabled", True)
    assert (await api.client.get(seats_url, headers=hh)).json()["screen_return"] is True
    grant = (await api.client.put(host_url, headers=hh, json=choice)).json()
    gid = {"grant_id": grant["grant_id"]}
    join = (await api.client.post(guest_url + "/token", headers=gh, json=gid)).json()
    assert (await api.client.post(host_url + "/token", headers=hh, json=gid)).status_code == 200

    monkeypatch.setattr(api.svc.settings, "screen_return_enabled", False)
    for url, h in ((host_url, hh), (guest_url, gh)):
        assert (await api.client.get(url, headers=h)).status_code == 404
        assert (await api.client.post(url + "/token", headers=h, json=gid)).status_code == 404
    assert (
        await api.client.post(host_url + "/quality", headers=hh, json=gid | {"quality": "720p"})
    ).status_code == 404
    removed: set[str] = set()

    async def remove(_self: LiveKit, room: str, identity: str, *, revoke_token_ts: int) -> bool:
        if room == join["room"]:
            removed.add(identity)
        return True

    monkeypatch.setattr(LiveKit, "remove", remove)
    await screen_returns.retire_invalid_grants(api.svc)
    await screen_returns.drain_evictions(api.svc)
    assert removed == {"host", f"seat:{seat}"}
    for feature in ("screen", "voice"):
        assert (await api.client.post(f"/v1/seats/{seat}/{feature}", headers=gh)).status_code == 200
    monkeypatch.setattr(api.svc.settings, "screen_return_enabled", True)
    assert (await api.client.get(host_url, headers=hh)).json()["grant_id"] is None
    assert (await api.client.post(host_url + "/token", headers=hh, json=gid)).status_code == 409
