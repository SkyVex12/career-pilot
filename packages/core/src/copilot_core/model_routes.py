"""Versioned, administrator-selected OpenAI routes shared by the app's services."""

import asyncio
import logging
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from time import monotonic
from typing import Any
from uuid import UUID

import asyncpg
from pydantic import BaseModel, ConfigDict, Field, field_validator

from copilot_core.config import CoreSettings
from copilot_core.db import Conn
from copilot_core.pricing import model_key


@dataclass(frozen=True)
class Profile:
    id: str
    label: str
    model: str
    reasoning: str
    service_tier: str


PROFILES = {
    p.id: p
    for p in (
        Profile("terra-fast", "Terra · Fast", "gpt-6.1-terra", "none", "fast"),
        Profile("terra-standard", "Terra · Standard", "gpt-6.1-terra", "none", "default"),
        Profile("sol-ultrafast", "Sol · Ultrafast", "gpt-6.2-sol", "low", "ultrafast"),
        Profile("sol-fast", "Sol · Fast", "gpt-6.2-sol", "low", "fast"),
        Profile("sol-standard", "Sol · Standard", "gpt-6.2-sol", "low", "default"),
        Profile("luna-standard", "Luna · Standard", "gpt-6-luna", "none", "default"),
        Profile("astra-standard", "Astra · Standard", "gpt-6-astra", "medium", "default"),
    )
}

ROUTES = {
    "fast": ("Quick answers", "The fast answer route for live sessions."),
    "deep": (
        "Detailed answers",
        "Detailed live interview and meeting answers.",
    ),
    "expert": (
        "Adaptive expert answers",
        "The expert answer route when adaptive expert routing is enabled.",
    ),
    "screen_code": (
        "On-screen coding",
        "Code answers from a shared screen. By default this can follow detailed answers.",
    ),
    "detector": (
        "Question detection",
        "The Responses detector and its fallback role when Decisions is enabled.",
    ),
    "summary": (
        "Live conversation summary",
        "Rolling conversation memory. By default this can follow question detection.",
    ),
    "extract": ("Document extraction", "Extracts knowledge and memories from uploaded documents."),
    "job": ("Job description", "Extracts the company, title and summary from a job description."),
    "pack": (
        "Preparation and practice",
        "Preparation packs, Ask, practice and worklog generation.",
    ),
    "postcall": ("Post-call feedback", "Summarizes completed calls and generates feedback."),
}


def _known_overrides(value: dict[str, str]) -> dict[str, str]:
    if value.keys() - ROUTES.keys():
        raise ValueError("Unknown model route")
    if any(profile not in PROFILES for profile in value.values()):
        raise ValueError("Unknown model profile")
    return value


class ModelRouteUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    expected_revision: int = Field(strict=True, ge=0)
    request_id: UUID
    reason: str = Field(min_length=3, max_length=500)
    overrides: dict[str, str]

    _check_overrides = field_validator("overrides")(_known_overrides)


class RouteState(BaseModel):
    revision: int = Field(strict=True, ge=0)
    overrides: dict[str, str]

    _check_overrides = field_validator("overrides")(_known_overrides)


class RouteConflict(Exception):
    """A newer revision exists, or this request ID has another meaning."""


_STATE_QUERY = "SELECT revision, overrides FROM app.model_route_policy WHERE singleton"


async def read_route_state(conn: Conn) -> RouteState:
    row = await conn.fetchrow(_STATE_QUERY)
    if row is None:
        raise ValueError("Missing model route policy")
    return RouteState(**dict(row))


async def save_route_state(conn: Conn, update: ModelRouteUpdate, actor: str) -> RouteState:
    async with conn.transaction():
        await conn.execute("SELECT set_config('app.manage_model_routes', '1', true)")
        row = await conn.fetchrow(_STATE_QUERY + " FOR UPDATE")
        if row is None:
            raise ValueError("Missing model route policy")
        current = RouteState(**dict(row))
        previous = await conn.fetchrow(
            "SELECT actor, reason, expected_revision, overrides FROM app.model_route_changes "
            "WHERE request_id=$1",
            update.request_id,
        )
        if previous is not None:
            if (
                previous["actor"],
                previous["reason"],
                previous["expected_revision"],
                previous["overrides"],
            ) == (
                actor,
                update.reason,
                update.expected_revision,
                update.overrides,
            ):
                return current
            raise RouteConflict("This request ID was already used for a different change.")
        if current.revision != update.expected_revision:
            raise RouteConflict(
                "Another administrator saved a newer revision. Reload before saving."
            )
        revision = current.revision + int(current.overrides != update.overrides)
        if revision != current.revision:
            await conn.execute(
                "UPDATE app.model_route_policy SET revision=$1, overrides=$2 WHERE singleton",
                revision,
                update.overrides,
            )
        await conn.execute(
            "INSERT INTO app.model_route_changes "
            "(request_id, actor, reason, expected_revision, applied_revision, "
            "previous_overrides, overrides) "
            "VALUES ($1,$2,$3,$4,$5,$6,$7)",
            update.request_id,
            actor,
            update.reason,
            current.revision,
            revision,
            current.overrides,
            update.overrides,
        )
        return RouteState(revision=revision, overrides=update.overrides)


def apply_model_routes[T: CoreSettings](base: T, overrides: Mapping[str, str]) -> T:
    if not overrides:
        return base
    selected = _known_overrides(dict(overrides))
    tiers = {role: PROFILES[key].service_tier for role, key in selected.items()}
    changes: dict[str, object] = {"managed_openai_routes": selected, "managed_openai_tiers": tiers}
    screen_model = getattr(base, "screen_code_model", None)
    if (
        "deep" in selected
        and "screen_code" not in selected
        and screen_model
        and getattr(base, "screen_code_reasoning", None) is None
    ):
        original_effort = base.openai_deep_reasoning
        if model_key(screen_model) == "gpt-6.1-terra":
            original_effort = "none"
        elif base.openai_deep_model:
            _, original_effort = base.openai_route("deep")
        changes["screen_code_reasoning"] = original_effort
        changes["managed_screen_code_inherit_no_effort"] = original_effort is None
    for role, key in selected.items():
        profile = PROFILES[key]
        if role == "expert":
            expert = getattr(base, "adaptive_expert_route", None)
            if expert is not None:
                changes["adaptive_expert_route"] = expert.model_copy(
                    update={
                        "model": profile.model,
                        "reasoning": profile.reasoning,
                        "service_tier": profile.service_tier,
                        "retry_tier": profile.service_tier,
                    }
                )
        elif role == "screen_code":
            if "screen_code_model" in type(base).model_fields:
                changes.update(
                    screen_code_model=profile.model, screen_code_reasoning=profile.reasoning
                )
        else:
            changes[f"openai_{role}_model"] = profile.model
            changes[f"openai_{role}_reasoning"] = profile.reasoning
    return base.model_copy(update=changes)


class ModelRoutePolicy:
    """Read at the start of work. Keep the last successful read during a DB interruption."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._state: RouteState | None = None
        self._retry_after = 0.0

    async def settings_for[T: CoreSettings](self, base: T, pool: asyncpg.Pool | None) -> T:
        if pool is not None and monotonic() >= self._retry_after:
            try:
                async with asyncio.timeout(1), self._lock:
                    if monotonic() >= self._retry_after:
                        async with pool.acquire() as conn:
                            self._state = await read_route_state(conn)
            except (
                OSError,
                TimeoutError,
                asyncpg.PostgresError,
                asyncpg.InterfaceError,
                ValueError,
            ) as error:
                if monotonic() >= self._retry_after:
                    logging.getLogger(__name__).warning(
                        "Could not refresh model routes (%s)", type(error).__name__
                    )
                self._retry_after = monotonic() + 3
        return apply_model_routes(base, self._state.overrides if self._state else {})


def describe_routes(state: RouteState, settings: CoreSettings) -> dict[str, Any]:
    deployment = settings.model_route_deployment
    defaults = dict(deployment.get("profiles", {}))
    declared = deployment.get("inherits", {})
    inherits = {
        child: parent
        for child, parent in (("screen_code", "deep"), ("summary", "detector"))
        if declared.get(child) == parent
    }
    for role, model in deployment.get("models", {}).items():
        if role not in ROUTES or role in defaults:
            continue
        name = model_key(model)
        effort = deployment.get("reasoning", {}).get(role)
        tier = "default"
        if name == "gpt-6.1-terra":
            effort = effort or "none"
            if role in {"deep", "extract", "job", "pack", "postcall"}:
                tier = "fast"
        elif role == "deep" and name in {"gpt-6.2-sol", "gpt-6-astra"}:
            tier = "ultrafast"
        for profile in PROFILES.values():
            if (profile.model, profile.reasoning, profile.service_tier) == (name, effort, tier):
                defaults[role] = profile.id
                break

    def default_profile(role: str) -> str | None:
        parent = inherits.get(role)
        value = state.overrides.get(parent, defaults.get(parent)) if parent else defaults.get(role)
        return value if value in PROFILES else None

    return {
        "revision": state.revision,
        "overrides": state.overrides,
        "routes": [
            {
                "id": role,
                "label": label,
                "description": description,
                "default_profile": default_profile(role),
                "inherits_from": inherits.get(role),
            }
            for role, (label, description) in ROUTES.items()
        ],
        "profiles": [asdict(profile) for profile in PROFILES.values()],
    }
