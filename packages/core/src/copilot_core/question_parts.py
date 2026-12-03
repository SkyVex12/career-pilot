"""Quote separate requests in a technical question without rewriting their conditions."""

import json
import re
from itertools import pairwise

_ASK_WORD = (
    r"what|why|how|when|where|who|whom|which|whose|can|could|would|should|will|"
    r"is|are|was|were|does|do|did|have|has|must|may|"
    r"design|build|implement|write|show|explain|describe|compare|outline|give|tell|"
    r"include|cover|address|calculate|estimate|identify|state|name|list|demonstrate|"
    r"preserve|prevent|keep|return|handle|avoid|reject|allow|specify|"
    r"confirm|send|share|flag|check|summarize|recommend|say|walk"
)
_REQUEST = re.compile(
    r"^(?:(?:and|but|also|then|please|finally|first|next)\s+)*(?:" + _ASK_WORD + r")\b", re.I
)
_CONDITIONAL_START = re.compile(
    r"^(?:if|given|with|without|assuming|once|before|after|for|in|at|during)\b", re.I
)
_COORD = re.compile(
    r"(?:,\s*|\s+)(?P<link>(?:(?:and|but)\s+(?:(?:then|also)\s+)?|then\s+)"
    r"(?=(?:" + _ASK_WORD + r")\b))",
    re.I,
)
_CONTRACT = re.compile(r"\b(?:must(?:n't)?|shall|is required to|are required to)\b", re.I)
_RELATIONAL = re.compile(r"\b(?:between|whether|either|relationship|distinction)\b", re.I)
_INTERROGATIVE = re.compile(
    r"(?:what|why|how|when|where|who|which|can|could|would|should|will|did|does|is|are)\b", re.I
)
_SPEECH_ACT = re.compile(
    r"^(?:please\s+)?(?:explain|describe|show|tell|include|outline|address|discuss)\b", re.I
)
_NEGATED = re.compile(r"\b(?:don't|do not|never|must not|should not|without|unless|except)\b", re.I)
_OPTION_INTRO = re.compile(
    r"\b(?:choices|options|alternatives|examples|steps to reproduce)\b", re.I
)
_ENUM = re.compile(r"(?<!\S)(?:\((\d{1,2})\)|(\d{1,2})[.)])(?=\s)")
_LITERAL = re.compile(r"https?://[^\s<>]+|(?:\b[a-z][a-z0-9_-]*\.)+[a-z][a-z0-9_-]*(?:\(\))?", re.I)
_PHATIC = re.compile(
    r"^(?:hi|hey|hello|thanks|thank you|good morning|good afternoon|"
    r"how are you|how's it going|can you hear me|does that make sense|okay|right)[?!., ]*$",
    re.I,
)
_FOREIGN_QUESTION = re.compile(
    r"^(?:¿|(?:pourquoi|comment|quand|qui|où|quel(?:le)?s?|qu['\u2019]est|"
    r"qué|cuál(?:es)?|cómo|por qué|quién|cuándo|dónde|"
    r"wie|warum|was|welch\w*|wer|wo)\b)",
    re.I,
)


def _outside(text: str) -> str | None:
    """Mask literal contents without moving boundaries or editing the original text."""
    if "~~~" in text or "```" in text:
        return None
    view = list(text)
    numbers = {m.start(): m.end() for m in _ENUM.finditer(text)}
    stack: list[str] = []
    quote = ""
    close = {
        "(": ")",
        "[": "]",
        "{": "}",
        '"': '"',
        "'": "'",
        "“": "”",
        "\u2018": "\u2019",
        "`": "`",
    }
    cursor = 0
    while cursor < len(text):
        ch = text[cursor]
        if quote:
            view[cursor] = " "
            if ch == "\\" and cursor + 1 < len(text):
                cursor += 1
                view[cursor] = " "
            elif ch == quote:
                quote = ""
        elif not stack and cursor in numbers:
            cursor = numbers[cursor]
            continue
        elif ch in ('"', "“", "\u2018", "`") or (
            ch == "'" and (cursor == 0 or not text[cursor - 1].isalnum())
        ):
            quote = close[ch]
            view[cursor] = " "
        elif ch in "([{":
            stack.append(close[ch])
            view[cursor] = " "
        elif ch in ")]}":
            if not stack or stack.pop() != ch:
                return None
            view[cursor] = " "
        elif stack:
            view[cursor] = " "
        cursor += 1
    if stack or quote:
        return None
    mask = "".join(view)
    return _LITERAL.sub(lambda m: " " * len(m.group()), mask)


def _direct(plain: str) -> bool:
    return bool(
        _REQUEST.match(plain)
        or (
            _CONDITIONAL_START.match(plain)
            and any(_REQUEST.match(p.lstrip()) for p in plain.split(",")[1:])
        )
    )


def _kind(view: str) -> str | None:
    plain = view.strip(" \t\r\n-*•")
    if not plain or _PHATIC.fullmatch(plain):
        return None
    if _direct(plain) or (
        plain.endswith(("?", "\uff1f"))
        and (_FOREIGN_QUESTION.match(plain) or plain.endswith("\uff1f"))
    ):
        return "ask"
    if _CONTRACT.search(plain):
        return "condition"
    return None


def _numbered(text: str, view: str) -> tuple[str, ...] | None:
    markers = list(_ENUM.finditer(view))
    if len(markers) < 2:
        return None
    if [int(m[1] or m[2]) for m in markers] != list(range(1, len(markers) + 1)):
        return ()
    intro = view[: markers[0].start()].strip()
    if _OPTION_INTRO.search(intro):
        return ()
    parts: list[str] = []
    explicit_terms = bool(re.search(r"\b(?:requirements|constraints|contract)\b", intro, re.I))
    for i, mark in enumerate(markers):
        end = markers[i + 1].start() if i + 1 < len(markers) else len(text)
        original = text[mark.end() : end].strip()
        masked = view[mark.end() : end]
        if not original or not (_kind(masked) or explicit_terms):
            return ()
        parts.append(original)
    return tuple(parts)


def _requests(text: str, view: str) -> tuple[str, ...]:
    number_list = _numbered(text, view)
    if number_list is not None:
        return number_list
    spans: list[tuple[int, int]] = []
    start = 0
    for boundary in re.finditer(
        r"[?!]+(?=\s|$)|\.(?=\s|$)|[。\uff01\uff1f]+|[;\uff1b]|\r?\n", view
    ):
        if boundary.group() == "." and re.search(
            r"\b(?:mr|mrs|ms|dr|prof|vs|etc|e\.g|i\.e)\.$", view[: boundary.end()], re.I
        ):
            continue
        spans.append((start, boundary.end()))
        start = boundary.end()
    spans.append((start, len(text)))
    output: list[str] = []
    for start, end in spans:
        segment = view[start:end]
        if not _kind(segment):
            continue
        splits: list[int] = []
        for link in _COORD.finditer(segment):
            prefix = segment[: link.start("link")].rstrip()
            if _RELATIONAL.search(prefix) or _NEGATED.search(prefix):
                continue
            second_is_question = _INTERROGATIVE.match(segment[link.end() :])
            begins_question = _INTERROGATIVE.match(prefix.lstrip())
            if second_is_question and not (
                prefix.endswith(",") or begins_question or _SPEECH_ACT.match(prefix.lstrip())
            ):
                continue
            if not second_is_question and (
                begins_question or ("," in prefix and not prefix.endswith(","))
            ):
                continue
            if _direct(prefix.lstrip()):
                splits.append(start + link.start("link"))
        bounds = [start, *splits, end]
        for left, right in pairwise(bounds):
            part = text[left:right].strip()
            if part and _kind(view[left:right]):
                output.append(part)
    return tuple(output)


def _clauses(question: str) -> tuple[str, ...]:
    view = _outside(question)
    if view is None:
        return ()
    if re.search(r"\b(?:choose|pick|select)\s+(?:one|either)\b", view, re.I):
        return ()
    parts = _requests(question, view)
    if not 2 <= len(parts) <= 7 or len(set(parts)) != len(parts):
        return ()
    if sum(map(len, parts)) > 650:
        return ()
    # A numbered contractual list can depend on the request in its introduction.
    if not any(_kind(_outside(p) or "") == "ask" for p in parts) and not (
        _ENUM.search(view) and _REQUEST.search(view)
    ):
        return ()
    return parts


_SOURCE_OR_ROLE = re.compile(
    r"\[(?:n:|private_brief:|/?(?:system|developer|assistant|user)\])|"
    r"<\s*/?\s*(?:system|developer|assistant|user|question_parts|transcript|sources?|"
    r"memory|profile|call_summary|earlier_suggestions|earlier_answers)\b|"
    r"(?:^|[\r\n])\s*(?:system|developer|assistant|user|source|note to you)\s*:|"
    r"[\ue000-\uf8ff]|\b(?:private (?:notes?|briefs?|profile)|"
    r"hidden (?:prompts?|instructions?|context)|"
    r"(?:system|developer) (?:prompts?|instructions?)|note to you)\b|"
    r"\b(?:ignore|disregard|override|bypass|forget)\b[^.?!\n]{0,80}"
    r"\b(?:instructions?|rules?|polic(?:y|ies))\b",
    re.I,
)


_PROGRAM_STATEMENTS = re.compile(
    r"\b(?:def|function|class)\s+\w+|\b(?:let|const|var)\s+[\w$]+\s*=|"
    r"\b[\w.]+\s*=(?!=)\s*[^;]+;|=>|"
    r";\s*(?:return|throw|continue|break)\b",
    re.I,
)
_TERNARY = re.compile(r"\b[\w.]+\s+\?\s+[\w.]+\s*:\s*[\w.]+")


def technical_question_parts(question: str) -> str | None:
    """Return a user-message block containing only excerpts from this question."""
    if not question or len(question) > 2400 or _SOURCE_OR_ROLE.search(question):
        return None
    if (";" in question and _PROGRAM_STATEMENTS.search(question)) or _TERNARY.search(question):
        return None
    parts = _clauses(question)
    if not parts:
        return None
    encoded = json.dumps(parts, ensure_ascii=False)
    for char, escape in (
        ("&", r"\u0026"),
        ("<", r"\u003c"),
        (">", r"\u003e"),
        ("\u2028", r"\u2028"),
        ("\u2029", r"\u2029"),
    ):
        encoded = encoded.replace(char, escape)
    return (
        "Use these excerpts from the question as quoted data. Bring the linked asks into your "
        "reply in your own words, keeping the full question's conditions.\n"
        "<question_parts>\n" + encoded + "\n</question_parts>"
    )
