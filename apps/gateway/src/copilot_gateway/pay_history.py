"""Supply a spoken option when an interview answer only asks the candidate for their pay."""

import re

_PAY = r"(?:pay|salary|wages?|compensation|earnings)"
_PERSONAL_PAY = re.compile(
    rf"\byour (?:current|previous|last|former|present) (?:hourly |base |annual ){{0,2}}{_PAY}\b"
    r"|\byour (?:current|previous|last|former|present) hourly rate\b"
    rf"|\byour (?:(?:hourly |base |annual )?{_PAY}|hourly rate)\b[^?!]{{0,65}}"
    r"\b(?:now|currently|previously|last job)\b"
    r"|\b(?:how much|what) (?:do|did|were|are) you (?:currently |previously )?"
    r"(?:earn|making|earning|get paid|paid)(?: (?:right now|now|today|currently))?"
    r"(?:[?.,! ]*$|\s+(?:at|in) your (?:last|current|previous) (?:job|role)\b)",
    re.IGNORECASE,
)
_OTHER_ASK = re.compile(
    r"\b(?:looking for|expect\w*|accept|target|desired|seeking|would you|"
    r"pay attention|pay period|pay schedule|pay cycle|exchange rate|billing rate)\b"
    r"|\b(?:and|or)\s+(?:what|which|how|why|when|where|can|could|did|do|are|would)\b",
    re.IGNORECASE,
)
_MARKERS = ("note to you:", "**note to you:**", "**note to you**:")
_SPOKEN = "Could we leave my current pay out of it and focus on compensation for this role?"


def asks_pay_history(question: str) -> bool:
    # Recruiters sometimes quote the new offer before asking about the candidate's old one.
    if question.count("?") > 1:
        return False
    asked = re.split(r"[.!]\s+", question.strip())[-1]
    return bool(_PERSONAL_PAY.search(asked) and not _OTHER_ASK.search(asked))


def pay_history_reply(
    question: str, qtype: str, mode: str, language: str, style: str
) -> "PayHistoryReply | None":
    if (
        mode == "interview"
        and language in {"en", "en-US", "en-GB"}
        and qtype in {"other", "respond"}
        and asks_pay_history(question)
    ):
        return PayHistoryReply(style)
    return None


class PayHistoryReply:
    """Stream ordinary text immediately. Buffer a possible private note until its end."""

    def __init__(self, style: str) -> None:
        self._prefix = "- " if style == "bullets" else ""
        self._chunks: list[str] = []
        self._marker = ""
        self._ordinary = False

    def feed(self, text: str) -> str:
        if self._ordinary:
            return text
        self._chunks.append(text)
        if self._marker:
            return ""
        pending = "".join(self._chunks)
        start = pending.lstrip().casefold()
        for marker in _MARKERS:
            if start.startswith(marker):
                self._marker = marker
                return ""
            if marker.startswith(start):
                return ""
        self._ordinary = True
        self._chunks.clear()
        return pending

    def finish(self, complete: bool) -> str:
        raw = "".join(self._chunks)
        self._chunks.clear()
        note = raw.lstrip()[len(self._marker) :]
        body = note.strip()
        if (
            complete
            and self._marker
            and note[:1].isspace()
            and body.endswith("?")
            and body.count("?") == 1
            and not re.search(r"[\r\n\d$£€]", body)
            and re.match(r"(?:what\b|how much\b)", body, re.IGNORECASE)
            and asks_pay_history(re.split(r",\s*(?:and|or)\s+", body, maxsplit=1, flags=re.I)[0])
        ):
            return f"{self._prefix}{_SPOKEN}\n\n{raw}"
        return raw
