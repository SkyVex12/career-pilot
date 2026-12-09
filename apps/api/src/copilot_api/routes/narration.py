"""Cloud voices for live desktop calls. CoRuby renders the returned PCM."""

import asyncio
import base64
import time
from typing import Any, cast
from uuid import UUID
from xml.etree import ElementTree as ET

import httpx2
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from copilot_api.deps import AccountDep, Services, SvcDep, UserDep
from copilot_api.routes.sessions import live_session_owner, session_privacy
from copilot_core import keys

router = APIRouter(prefix="/narration", tags=["narration"])
_catalog: dict[str, tuple[float, dict[str, dict[str, str]]]] = {}
_MAX_PCM = 24_000 * 2 * 600
_DEEPGRAM = "https://api.deepgram.com/v1"


def _catalog_rows(data: object) -> list[dict[str, Any]]:
    if not isinstance(data, list):
        raise ValueError("Invalid voice list")
    return [cast(dict[str, Any], row) for row in cast(list[object], data) if isinstance(row, dict)]


def _service(svc: Services) -> tuple[str, dict[str, str]] | None:
    region, key = svc.settings.azure_speech_region, svc.settings.azure_speech_key
    if not region or not key:
        return None
    return f"https://{region}.tts.speech.microsoft.com", {
        "Ocp-Apim-Subscription-Key": key.get_secret_value()
    }


async def _voices(base: str, headers: dict[str, str]) -> dict[str, dict[str, str]]:
    cached = _catalog.get(base)
    if cached and time.monotonic() < cached[0]:
        return cached[1]
    try:
        async with httpx2.AsyncClient(timeout=6.0) as client:
            response = await client.get(f"{base}/cognitiveservices/voices/list", headers=headers)
            response.raise_for_status()
            rows = _catalog_rows(response.json())
    except (httpx2.HTTPError, ValueError) as exc:
        raise HTTPException(503, "Cloud voices are temporarily unavailable.") from exc
    voices: dict[str, dict[str, str]] = {}
    for row in rows:
        if row.get("Status", "GA") != "GA":
            continue
        name, locale, short = (
            row.get("DisplayName", ""),
            row.get("Locale", ""),
            row.get("ShortName", ""),
        )
        if not all(isinstance(value, str) and value for value in (name, locale, short)):
            continue
        voice_id = f"azure:{short}"
        voices[voice_id] = {
            "id": voice_id,
            "name": name,
            "language": locale,
            "gender": str(row.get("Gender", "")).lower(),
            "source": "cloud",
        }
    _catalog[base] = (time.monotonic() + 3600, voices)
    return voices


async def _deepgram_voices() -> dict[str, dict[str, str]]:
    cached = _catalog.get(_DEEPGRAM)
    if cached and time.monotonic() < cached[0]:
        return cached[1]
    async with httpx2.AsyncClient(timeout=6.0) as client:
        response = await client.get(f"{_DEEPGRAM}/models")
        response.raise_for_status()
        rows = _catalog_rows(response.json()["tts"])
    voices: dict[str, dict[str, str]] = {}
    for row in rows:
        model, name = row.get("canonical_name"), row.get("name")
        languages = [lang for lang in row.get("languages", []) if isinstance(lang, str)]
        if not model or not name or not languages:
            continue
        locale = next((lang for lang in languages if "-" in lang), languages[0])
        metadata = row.get("metadata")
        tags: list[str] = (
            cast(dict[str, Any], metadata).get("tags", []) if isinstance(metadata, dict) else []
        )
        gender = next((tag for tag in tags if tag in {"feminine", "masculine"}), "")
        ident = f"deepgram:{model}"
        voices[ident] = {
            "id": ident,
            "name": name.title(),
            "language": locale,
            "gender": gender,
            "source": "cloud",
        }
    _catalog[_DEEPGRAM] = (time.monotonic() + 3600, voices)
    return voices


@router.get("/voices")
async def list_voices(svc: SvcDep, user: UserDep) -> dict[str, list[dict[str, str]]]:
    service = _service(svc)
    providers = [_voices(*service)] if service else []
    if svc.settings.deepgram_api_key:
        providers.append(_deepgram_voices())
    catalogs = await asyncio.gather(*providers, return_exceptions=True)
    return {
        "voices": [
            voice for catalog in catalogs if isinstance(catalog, dict) for voice in catalog.values()
        ]
    }


class Speech(BaseModel):
    voice_id: str = Field(min_length=1, max_length=180)
    text: str = Field(min_length=1, max_length=16_000, pattern=r"\S")


@router.post("/sessions/{sid}/speech")
async def speak(
    sid: UUID, request: Speech, svc: SvcDep, user: UserDep, account: AccountDep
) -> dict[str, str]:
    state = await live_session_owner(svc, user, sid)
    if not state or state.get("status") in (None, "ended"):
        raise HTTPException(404, "No active call for this profile.")
    await session_privacy(svc, user, account, sid)
    deepgram = request.voice_id.startswith("deepgram:")
    if deepgram:
        credential = svc.settings.deepgram_api_key
        if not credential:
            raise HTTPException(503, "Deepgram voices are unavailable on this server.")
        try:
            catalog = await _deepgram_voices()
        except (httpx2.HTTPError, ValueError, KeyError) as exc:
            raise HTTPException(503, "Deepgram voices are temporarily unavailable.") from exc
        base, headers = _DEEPGRAM, {"Authorization": "Token " + credential.get_secret_value()}
    else:
        service = _service(svc)
        if not service:
            raise HTTPException(503, "Azure voices are unavailable on this server.")
        base, headers = service
        catalog = await _voices(base, headers)
    voice = catalog.get(request.voice_id)
    if not voice:
        raise HTTPException(422, "The selected cloud voice is unavailable.")
    key = keys.rate_limit(account.user_id, f"narration_chars:{int(time.time() // 600)}")
    async with svc.valkey.pipeline(transaction=True) as pipe:
        pipe.incrby(key, len(request.text))
        pipe.expire(key, 600)
        used, _ = await pipe.execute()
    if int(used) > 60_000:
        raise HTTPException(
            429, "Cloud voice limit reached. Choose a device voice or try again later."
        )
    if deepgram:
        return await _deepgram_speech(headers, voice["id"].removeprefix("deepgram:"), request.text)
    speech = ET.Element(
        "speak",
        {
            "version": "1.0",
            "xmlns": "http://www.w3.org/2001/10/synthesis",
            "xml:lang": voice["language"],
        },
    )
    ET.SubElement(speech, "voice", name=voice["id"].removeprefix("azure:")).text = request.text
    headers.update(
        {
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": "raw-24khz-16bit-mono-pcm",
        }
    )
    pcm = bytearray()
    try:
        async with (
            httpx2.AsyncClient(timeout=25.0) as client,
            client.stream(
                "POST",
                f"{base}/cognitiveservices/v1",
                headers=headers,
                content=ET.tostring(speech, encoding="utf-8"),
            ) as response,
        ):
            await _append_pcm(response, pcm)
    except httpx2.HTTPError as exc:
        raise HTTPException(503, "Cloud narration is temporarily unavailable.") from exc
    return {"pcm": base64.b64encode(pcm).decode("ascii")}


async def _append_pcm(response: httpx2.Response, pcm: bytearray) -> None:
    response.raise_for_status()
    start = len(pcm)
    async for chunk in response.aiter_bytes():
        if len(pcm) + len(chunk) > _MAX_PCM:
            raise HTTPException(502, "Cloud narration exceeded the audio limit.")
        pcm.extend(chunk)
    if len(pcm) == start or (len(pcm) - start) % 2:
        raise HTTPException(502, "Cloud narration returned incomplete audio.")


async def _deepgram_speech(headers: dict[str, str], model: str, text: str) -> dict[str, str]:
    # Each Deepgram REST request accepts 2,000 characters. Prefer breaking at a word.
    pcm = bytearray()
    try:
        async with httpx2.AsyncClient(timeout=25.0) as client:
            while text:
                cut = len(text) if len(text) <= 2000 else max(0, text.rfind(" ", 0, 2000)) or 2000
                async with client.stream(
                    "POST",
                    f"{_DEEPGRAM}/speak",
                    headers=headers,
                    params={
                        "model": model,
                        "encoding": "linear16",
                        "sample_rate": 24000,
                        "container": "none",
                    },
                    json={"text": text[:cut]},
                ) as response:
                    await _append_pcm(response, pcm)
                text = text[cut:].lstrip()
    except httpx2.HTTPError as exc:
        raise HTTPException(503, "Deepgram narration is temporarily unavailable.") from exc
    return {"pcm": base64.b64encode(pcm).decode("ascii")}
