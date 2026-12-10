import httpx2

from copilot_core.careeros import CareerOsClient


async def test_shared_hubruby_transport_reuses_connections_without_sharing_user_credentials():
    credentials: list[tuple[str | None, str | None]] = []

    class Transport(httpx2.MockTransport):
        closes = 0

        async def aclose(self) -> None:
            self.closes += 1
            await super().aclose()

    def respond(request: httpx2.Request) -> httpx2.Response:
        credentials.append((request.headers.get("Authorization"), request.headers.get("Cookie")))
        return httpx2.Response(200, json={}, headers={"Set-Cookie": "session=first; Path=/"})

    transport = Transport(respond)
    client = CareerOsClient("https://hub.test", transport=transport)
    try:
        await client.search("first", {})
        await client.search("second", {})
        await client.sign_in_keys()
        assert transport.closes == 0
        assert credentials == [("Bearer first", None), ("Bearer second", None), (None, None)]
    finally:
        await client.aclose()
    assert transport.closes == 1
