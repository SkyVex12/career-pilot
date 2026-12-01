import pytest

from copilot_worker.hubruby_registry import endpoint


def test_delivery_requires_a_fixed_origin():
    assert (
        endpoint("https://hub.example.test/")
        == "https://hub.example.test/v1/internal/coruby/account-registry/"
    )
    assert endpoint("http://127.0.0.1:17800").startswith("http://127.0.0.1:17800/")
    for value in (
        "http://hub.example.test",
        "https://user:pwd@hub.example.test",
        "https://hub.example.test/v1",
        "https://hub.example.test?other=a",
        "https://hub.example.test#seal",
        "//other.example.test",
    ):
        with pytest.raises(ValueError, match="origin"):
            endpoint(value)
