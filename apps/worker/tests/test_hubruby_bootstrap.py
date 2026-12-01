import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import httpx2
import pytest

from copilot_worker import hubruby_bootstrap as bootstrap
from copilot_worker.config import WorkerSettings


def test_automatic_mode_only_for_the_deployed_google_pair():
    good = WorkerSettings.model_construct(
        env="staging", key_provider="gcp_kms", career_os_url=bootstrap.HUB
    )
    assert bootstrap.is_production_pair(good)
    for changed in (
        {"env": "dev"},
        {"key_provider": "dev"},
        {"career_os_url": "https://other.example"},
    ):
        assert not bootstrap.is_production_pair(good.model_copy(update=changed))


async def test_bootstrap_confirms_exact_receipt_and_never_scans_again(monkeypatch):
    row = {
        "account_id": "c07636e1-b251-40b5-a398-51b4bcc9abd8",
        "display_name": "Example",
        "email": None,
        "status": "active",
        "via": None,
        "career_os_id": None,
        "principal_kind": None,
    }
    digest = bootstrap.manifest_digest([row])
    snapshot = {
        "observed_at": datetime.now(UTC).isoformat(),
        "rows": [row],
        "row_count": 1,
        "account_count": 1,
        "digest": digest,
        "confirm_empty": False,
    }
    source = AsyncMock(return_value=snapshot)
    monkeypatch.setattr(bootstrap, "source_manifest", source)
    saved: dict[str, object] = {"state": "pending"}

    def hub(request):
        assert str(request.url) == bootstrap.AUDIENCE + "/bootstrap"
        if request.method == "POST":
            assert json.loads(request.content) == snapshot
            saved.update(state="completed", accounts=1, generation=1, sha256=digest)
        return httpx2.Response(200, json=saved)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(hub)) as client:
        assert (await bootstrap.bootstrap_once("fixture", client))["sha256"] == digest
        assert (await bootstrap.bootstrap_once("fixture", client))["sha256"] == digest
    source.assert_awaited_once()


async def test_unrecognized_target_never_receives_customer_rows(monkeypatch):
    source = AsyncMock()
    monkeypatch.setattr(bootstrap, "source_manifest", source)
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda _: httpx2.Response(403))
    ) as client:
        with pytest.raises(bootstrap.BootstrapError):
            await bootstrap.bootstrap_once("fixture", client)
    source.assert_not_awaited()
