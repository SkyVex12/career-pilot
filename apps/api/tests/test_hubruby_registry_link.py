import json
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from copilot_api import links


@pytest.mark.parametrize(
    ("reference", "existing", "promoted"),
    [
        ("cpl_0123456789abcdef", None, True),
        ("cpl_0123456789abcdef", "cpl_0123456789abcdef", False),
        ("an-unrelated-secret", None, False),
        (None, None, False),
    ],
)
async def test_ordinary_read_only_promotes_a_recognized_grant_from_its_own_envelope(
    reference, existing, promoted
):
    conn, crypto, payer = AsyncMock(), AsyncMock(), uuid4()
    crypto.decrypt.return_value = json.dumps({"token": "synthetic-private", "link_id": reference})
    conn.fetchrow.return_value = {
        "key_version": 8,
        "token_enc": b"fixture-ciphertext",
        "status": "active",
        "hub_link_id": existing,
    }
    assert await links.token_of(crypto, conn, payer) == "synthetic-private"
    assert conn.execute.await_count == int(promoted)
    if promoted:
        statement, *args = conn.execute.await_args.args
        assert "status='active'" in statement
        assert "hub_link_id is null" in statement
        assert "key_version=$4 and token_enc=$5" in statement
        assert args == [payer, links.PROVIDER, reference, 8, b"fixture-ciphertext"]
