import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4
from xml.etree import ElementTree as ET

import httpx2
import pytest
from fastapi import HTTPException
from pydantic import SecretStr

from copilot_api.routes import narration
from copilot_core.auth import Principal


async def test_local_voices_remain_independent_of_server_configuration():
    svc = MagicMock(
        settings=SimpleNamespace(
            azure_speech_region=None, azure_speech_key=None, deepgram_api_key=None
        )
    )
    assert await narration.list_voices(svc, Principal(uuid4(), "User", None)) == {"voices": []}


async def test_cloud_voice_catalog_and_synthesis_share_the_selected_region(monkeypatch):
    svc = MagicMock()
    svc.settings.azure_speech_region = "eastus"
    svc.settings.azure_speech_key = SecretStr("test")
    svc.settings.deepgram_api_key = None
    actor = Principal(uuid4(), "User", None)
    sid = uuid4()
    owner = AsyncMock(return_value={"status": "active"})
    monkeypatch.setattr(narration, "live_session_owner", owner)
    monkeypatch.setattr(narration, "session_privacy", AsyncMock())
    pipe = MagicMock()
    pipe.execute = AsyncMock(return_value=(100, True))
    svc.valkey.pipeline.return_value.__aenter__.return_value = pipe
    monkeypatch.setattr(narration, "_catalog", {})
    calls = []
    text = "Use A & B, then compare <two> results."
    voice = "en-GB-SoniaNeural"

    def respond(request):
        assert request.url.host == "eastus.tts.speech.microsoft.com"
        assert request.headers["Ocp-Apim-Subscription-Key"] == "test"
        calls.append(request.method)
        if request.method == "GET":
            return httpx2.Response(
                200,
                json=[
                    {
                        "DisplayName": "Sonia",
                        "ShortName": voice,
                        "Locale": "en-GB",
                        "Gender": "Female",
                    },
                    {"DisplayName": "Incomplete"},
                ],
            )
        assert request.headers["X-Microsoft-OutputFormat"] == "raw-24khz-16bit-mono-pcm"
        content = ET.fromstring(request.content)[0]
        assert content.attrib["name"] == voice
        assert content.text == text
        return httpx2.Response(200, content=b"\x01\x00\xff\xff")

    client = httpx2.AsyncClient
    monkeypatch.setattr(
        httpx2,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx2.MockTransport(respond), **kwargs),
    )
    voices = (await narration.list_voices(svc, actor))["voices"]
    assert voices == [
        {
            "id": f"azure:{voice}",
            "name": "Sonia",
            "language": "en-GB",
            "gender": "female",
            "source": "cloud",
        }
    ]
    answer = narration.Speech(voice_id=voices[0]["id"], text=text)
    result = await narration.speak(sid, answer, svc, actor, actor)
    assert base64.b64decode(result["pcm"]) == b"\x01\x00\xff\xff"
    owner.return_value = None
    with pytest.raises(HTTPException) as denied:
        await narration.speak(sid, answer, svc, actor, actor)
    assert denied.value.status_code == 404
    assert calls == ["GET", "POST"]


async def test_existing_deepgram_service_adds_real_accented_voices_and_chunks_answers(monkeypatch):
    svc = MagicMock(
        settings=SimpleNamespace(
            azure_speech_region=None, azure_speech_key=None, deepgram_api_key=SecretStr("test")
        )
    )
    monkeypatch.setattr(narration, "_catalog", {})
    segments = []

    def respond(request):
        if request.method == "GET":
            assert request.url.path == "/v1/models"
            assert "Authorization" not in request.headers
            return httpx2.Response(
                200,
                json={
                    "tts": [
                        {
                            "canonical_name": "aura-angus-en",
                            "name": "angus",
                            "languages": ["en", "en-IE"],
                            "metadata": {"tags": ["masculine"]},
                        }
                    ]
                },
            )
        import json

        assert request.url.params["model"] == "aura-angus-en"
        assert request.url.params["container"] == "none"
        assert request.headers["Authorization"] == "Token test"
        segments.append(json.loads(request.content)["text"])
        return httpx2.Response(200, content=b"\x01\x00")

    client = httpx2.AsyncClient
    monkeypatch.setattr(
        httpx2,
        "AsyncClient",
        lambda **kw: client(transport=httpx2.MockTransport(respond), **kw),
    )
    voices = await narration.list_voices(svc, Principal(uuid4(), "Host", None))
    assert voices["voices"][0]["language"] == "en-IE"
    text = "Please repeat. " * 150
    pcm = await narration._deepgram_speech({"Authorization": "Token test"}, "aura-angus-en", text)
    assert len(segments) == 2
    assert all(len(segment) <= 2000 for segment in segments)
    assert " ".join(segments).strip() == text.strip()
    assert base64.b64decode(pcm["pcm"]) == b"\x01\x00" * 2
