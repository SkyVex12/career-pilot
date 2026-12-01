import pytest
from pydantic import ValidationError

from copilot_worker.config import WorkerSettings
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


@pytest.mark.parametrize(
    "origin", ["", "https://hub.example.test/bad", "https://hub.example.test:{token}"]
)
def test_invalid_registry_settings_hide_inputs_from_startup_errors(origin):
    token = "synthetic-registry-secret-for-redaction"
    other_secret = "synthetic-unrelated-secret-for-redaction"
    with pytest.raises(ValidationError, match="origin") as error:
        WorkerSettings(
            _env_file=None,
            HUBRUBY_ACCOUNT_REGISTRY_URL=origin.format(token=token),
            HUBRUBY_ACCOUNT_REGISTRY_TOKEN=token,
            ANTHROPIC_API_KEY=other_secret,
        )
    for rendered in (str(error.value), repr(error.value)):
        assert token not in rendered
        assert other_secret not in rendered
        assert "input_value=" not in rendered
