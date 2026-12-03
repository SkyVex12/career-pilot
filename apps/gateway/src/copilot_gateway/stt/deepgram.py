"""Deepgram streaming STT over its WebSocket API (live transcription, `/v1/listen`)."""

import contextlib
import json
import math
import unicodedata
from collections.abc import AsyncIterator
from typing import Any, cast
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from websockets.asyncio.client import ClientConnection, connect

from copilot_gateway.stt.base import SpeakerRun, STTResult

SAMPLE_RATE = 16000


class DeepgramSTT:
    name = "deepgram"

    def __init__(
        self, api_key: str, *, url: str, model: str, keyterms: list[str] | None = None
    ) -> None:
        self.api_key = api_key
        self.model = model
        params: list[tuple[str, str]] = [
            ("model", model),
            ("encoding", "linear16"),
            ("sample_rate", str(SAMPLE_RATE)),
            ("channels", "1"),
            ("interim_results", "true"),
            ("punctuate", "true"),
            ("smart_format", "true"),
            ("redact_usage", "true"),
        ]
        params += [("keyterm", term) for term in keyterms or []]
        self.url = f"{url}?{urlencode(params)}"
        self.ws: ClientConnection | None = None

    def set_language(self, language: str, *, diarize: bool = False) -> None:
        from copilot_core.languages import CALL_LANGUAGES, provider_supports

        if self.ws is not None:
            raise RuntimeError("Session language cannot change after recognition starts")
        if not provider_supports(language, self.model, self.name):
            raise ValueError("Selected language is unavailable on this Deepgram model")
        parts = urlsplit(self.url)
        params = [
            (k, v) for k, v in parse_qsl(parts.query) if k not in ("language", "diarize_model")
        ]
        code = CALL_LANGUAGES[language].deepgram_code
        assert code is not None
        params.append(("language", code))
        if diarize:
            params.append(("diarize_model", "latest"))
        self.url = urlunsplit(parts._replace(query=urlencode(params)))

    async def connect(self) -> None:
        self.ws = await connect(
            self.url,
            additional_headers={"Authorization": f"Token {self.api_key}"},
            open_timeout=5,
            max_size=2**20,
        )

    def _conn(self) -> ClientConnection:
        if self.ws is None:
            raise ConnectionError("deepgram stream is not connected")
        return self.ws

    async def send_audio(self, pcm: bytes) -> None:
        await self._conn().send(pcm)

    async def finalize(self) -> None:
        await self._conn().send(json.dumps({"type": "Finalize"}))

    async def keepalive(self) -> None:
        await self._conn().send(json.dumps({"type": "KeepAlive"}))

    async def results(self) -> AsyncIterator[STTResult]:
        async for raw in self._conn():
            if isinstance(raw, bytes):
                continue
            result = parse_message(json.loads(raw))
            if result is not None:
                yield result

    async def close(self) -> None:
        if self.ws is None:
            return
        with contextlib.suppress(Exception):
            await self.ws.send(json.dumps({"type": "CloseStream"}))
        await self.ws.close()


def _milliseconds(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return None
    ms = value * 1000
    return None if isinstance(ms, float) and not math.isfinite(ms) else round(ms)


def _word_span(text: str, cursor: int, tokens: list[str]) -> tuple[int, int] | None:
    # Responses with smart formatting can contain punctuation or no inter-word spaces.
    # Locate words in the actual transcript so splitting never changes its spelling.
    prefix = None
    for start in range(cursor, len(text)):
        for token in tokens:
            end = start + len(token)
            if text[start:end].casefold() == token.casefold():
                return (start if prefix is None else prefix), end
        char = text[start]
        category = unicodedata.category(char)
        if not char.isspace() and category[0] not in "PS":
            break  # Missing transcript words must not be assigned to a nearby speaker.
        if prefix is None and (char.isspace() or category in ("Ps", "Pi")):
            prefix = start
    return None


def _speaker_runs(text: str, words: Any) -> tuple[SpeakerRun, ...]:
    if not text or not isinstance(words, list):
        return ()
    items = cast(list[Any], words)
    if not any(isinstance(item, dict) and "speaker" in item for item in items):
        return ()  # The microphone stream has words and timings without speaker labels.
    speakers: list[int | None] = []
    for item in items:
        if not isinstance(item, dict):
            return ()
        speaker = cast(dict[str, Any], item).get("speaker")
        speakers.append(speaker if type(speaker) is int and speaker >= 0 else None)
    if all(speaker is None for speaker in speakers):
        return ()
    # With one known speaker there is no boundary to locate. This also keeps fully
    # formatted prices/numbers whose spoken tokens don't match the displayed transcript.
    single_speaker = len(set(speakers)) == 1
    runs: list[SpeakerRun] = []
    speaker_id: int | None = None
    cursor = run_offset = run_start = run_end = 0
    for index, (item, speaker) in enumerate(zip(items, speakers, strict=True)):
        word = cast(dict[str, Any], item)
        start = _milliseconds(word.get("start"))
        end = _milliseconds(word.get("end"))
        tokens = [
            value.strip()
            for key in ("punctuated_word", "word")
            if isinstance(value := word.get(key), str) and value.strip()
        ]
        if start is None or end is None or end < start or not tokens:
            return ()
        offset = 0
        if not single_speaker:
            span = _word_span(text, cursor, tokens)
            if span is None:
                return ()
            offset, cursor = span
        if index == 0 or speaker != speaker_id:
            if index:
                runs.append(SpeakerRun(speaker_id, text[run_offset:offset], run_start, run_end))
                run_offset = offset
            speaker_id, run_start, run_end = speaker, start, end
        else:
            run_start = min(run_start, start)
            run_end = max(run_end, end)
    if not single_speaker and any(
        not char.isspace() and unicodedata.category(char)[0] not in "PS" for char in text[cursor:]
    ):
        return ()
    runs.append(SpeakerRun(speaker_id, text[run_offset:], run_start, run_end))
    return tuple(runs)


def parse_message(msg: dict[str, Any]) -> STTResult | None:
    """A Deepgram `Results` message as an STTResult; other message types give None."""
    if msg.get("type") != "Results":
        return None
    channel: dict[str, Any] = msg.get("channel") or {}
    alternatives: list[dict[str, Any]] = channel.get("alternatives") or [{}]
    alternative = alternatives[0]
    text = str(alternative.get("transcript", ""))
    start = float(msg.get("start", 0.0))
    duration = float(msg.get("duration", 0.0))
    return STTResult(
        text=text,
        is_final=bool(msg.get("is_final")),
        start_ms=round(start * 1000),
        end_ms=round((start + duration) * 1000),
        flushed=bool(msg.get("from_finalize")),
        speaker_runs=_speaker_runs(text, alternative.get("words")),
    )
