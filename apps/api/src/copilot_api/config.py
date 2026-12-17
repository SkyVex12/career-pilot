"""Copilot API configuration."""

from typing import Literal

from pydantic import Field, HttpUrl, SecretStr, field_validator

from copilot_core.config import DataSettings
from copilot_core.languages import DEFAULT_PRACTICE_VOICES
from copilot_core.livekit import LiveKit


class ApiSettings(DataSettings):
    azure_speech_region: str | None = Field(default=None, pattern=r"^[a-z0-9]{2,32}$")
    azure_speech_key: SecretStr | None = None
    project_delivery_url: str = "redis://127.0.0.1:6380/0"
    desktop_releases_url: str = (
        "https://storage.googleapis.com/copilot-stage0-releases-career-pilot-512115/desktop"
    )
    # Dedicated credential for server-to-server account minute assignments.
    usage_admin_token: SecretStr | None = None
    xruby_support_origin: str = ""
    xruby_support_reply_token: SecretStr | None = None
    hubruby_support_chat_origin: str = ""
    hubruby_support_chat_token: SecretStr | None = None
    xruby_support_chat_origin: str = ""
    xruby_coruby_support_chat_token: SecretStr | None = None
    session_audit_token: SecretStr | None = None
    session_audit_vercel_oidc_enabled: bool = False
    hubruby_billing_origin: str = Field(default="", validation_alias="HUBRUBY_BILLING_ORIGIN")
    xruby_billing_read_token: SecretStr | None = Field(
        default=None, validation_alias="XRUBY_BILLING_READ_TOKEN"
    )
    database_url: str = Field(
        default="postgresql://app_api:app_api-local@localhost:5432/copilot",
        validation_alias="COPILOT_API_DATABASE_URL",
    )
    # MCP-only OAuth AS. Empty issuer keeps OAuth discovery/authorization disabled.
    personal_ai_oauth_issuer: str | None = None
    personal_ai_oauth_clients: dict[str, list[str]] = Field(default_factory=dict)
    personal_ai_oauth_token_ttl_s: int = Field(default=1200, ge=60, le=3600)
    # Independent, explicitly consented XRuby read-only resource. Disabled by default.
    xruby_oauth_issuer: str | None = None
    xruby_oauth_clients: dict[str, list[str]] = Field(default_factory=dict)
    xruby_oauth_token_ttl_s: int = Field(default=1200, ge=60, le=3600)
    xruby_preparation_enabled: bool = False
    xruby_preparation_daily_limit: int = Field(default=0, ge=0, le=20)
    xruby_preparation_global_daily_limit: int = Field(default=0, ge=0, le=10000)
    xruby_preparation_max_output_tokens: int = Field(default=2000, ge=256, le=4000)
    practice_tts_models: dict[str, str] = Field(
        default_factory=lambda: dict(DEFAULT_PRACTICE_VOICES)
    )
    ask_semantic_min_similarity: float = Field(default=0.55, ge=0.0, le=1.0)
    max_document_bytes: int = 10 * 1024 * 1024
    upload_url_ttl_s: int = 900
    interactive_concurrency: int = Field(default=2, ge=1, le=100)
    interactive_lease_s: int = Field(default=60, ge=15, le=600)
    interactive_runner_enabled: bool = True

    # Email sign-in (ARCHITECTURE.md, "Email sign-in"; on with COPILOT_EMAIL_SIGN_IN). The code:
    # how long it lives, how many wrong tries kill it, and how long the app waits before it
    # offers to send another.
    email_code_ttl_s: int = 600
    email_code_max_tries: int = 5
    email_resend_after_s: int = 60
    # The access token (a JWT, short) and the refresh token (idle time until it expires; every
    # refresh replaces it).
    email_access_ttl_s: int = 3600
    email_refresh_ttl_days: int = 60
    # Who sends the code. "log" writes the mail to the API's log instead: the local stack and
    # tests only (copilot_api.mailer refuses it elsewhere). "smtp" submits it to a mail
    # provider; the password comes from the secret store.
    email_sender: Literal["log", "smtp"] = "log"
    email_from: str | None = None  # Copilot <sign-in@example.com>
    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_username: str | None = None
    smtp_password: SecretStr | None = None

    # Guest seats' voice (ARCHITECTURE.md, "Guest seats"): the LiveKit Cloud project. Without
    # all three, voice is off: it cannot be granted and no token is given; the rest of guest
    # seats works as before. The secret comes from the secret store.
    livekit_url: str | None = None  # wss://<project>.livekit.cloud
    livekit_api_key: str | None = None
    livekit_api_secret: SecretStr | None = None
    screen_return_enabled: bool = False

    @field_validator(
        "xruby_support_origin", "xruby_support_chat_origin", "hubruby_support_chat_origin"
    )
    @classmethod
    def support_service_origin(cls, value: str) -> str:
        if not value:
            return ""
        url = HttpUrl(value)
        local = url.host in {"127.0.0.1", "[::1]", "localhost"}
        if (
            (url.scheme != "https" and not local)
            or url.username is not None
            or url.password is not None
            or url.path not in ("", "/", None)
            or url.query is not None
            or url.fragment is not None
        ):
            raise ValueError("Use an HTTPS support origin, or HTTP on loopback for local testing")
        return str(url).rstrip("/")

    @field_validator("desktop_releases_url")
    @classmethod
    def public_desktop_releases_url(cls, value: str) -> str:
        url = HttpUrl(value)
        if (
            url.scheme != "https"
            or url.username is not None
            or url.password is not None
            or url.query is not None
            or url.fragment is not None
        ):
            raise ValueError(
                "Use a public HTTPS release URL without credentials, query, or fragment"
            )
        return str(url).rstrip("/")

    @property
    def hubruby_accounts(self) -> bool:
        """On a HubRuby-linked deployment, HubRuby owns account registration."""
        return self.require_career_os and self.career_os_sign_in

    def livekit(self) -> "LiveKit | None":
        if not (self.livekit_url and self.livekit_api_key and self.livekit_api_secret):
            return None
        return LiveKit(
            self.livekit_url, self.livekit_api_key, self.livekit_api_secret.get_secret_value()
        )
