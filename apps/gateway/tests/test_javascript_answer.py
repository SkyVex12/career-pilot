from __future__ import annotations

import pytest

from copilot_gateway.javascript_answer import javascript_answer

_RECEIVER = "Write a JavaScript classic script callback wrapper preserving the exact receiver."
_NULLISH = "Write a JavaScript function omitting only null and undefined from arbitrary inputs."
_WRAP = """function wrap(operation) {
  return function (...args) {
    return operation.apply(this, args);
  };
}"""
_STRICT = _WRAP.replace("  return function", '  "use strict";\n  return function')
_BROKEN = _WRAP.replace("    return operation", '    "use strict";\n    return operation')


def display(question: str, text: str, size: int = 7, *, complete: bool = True) -> str:
    reply = javascript_answer(question, "coding")
    if reply is None:
        return text
    parts = [reply.feed(text[i : i + size]) for i in range(0, len(text), size)]
    return "".join(parts) + reply.finish(complete)


@pytest.mark.parametrize("size", [1, 5, 19, 4096])
@pytest.mark.parametrize("source", [_WRAP, _BROKEN])
def test_preserve_receiver_and_repair_illegal_rest_directive(size, source):
    head, tail = (
        "I'd forward the call.\n\n\x60\x60\x60js\n",
        "\n\x60\x60\x60\n\nIt returns the result.",
    )
    assert display(_RECEIVER, head + source + tail, size) == head + _STRICT + tail
    assert display(_RECEIVER, head + source + tail, size, complete=False) == head + source + tail
    assert display(_RECEIVER, head + _STRICT + tail, size) == head + _STRICT + tail


def test_nullish_correction_uses_declared_identifiers_without_repeating_property_reads():
    raw = "function absent(x) { return x == null || x.extra != null; }"
    assert display(_NULLISH, raw) == raw.replace("x == null", "(x === null || x === undefined)")
    shadow = "function f(x, undefined) { return null != x; }"
    assert display(_NULLISH, shadow) == shadow.replace("null != x", "(x !== null && x !== void 0)")
    pattern = "function f(x, obj) { const {undefined} = obj; return x == null; }"
    assert display(_NULLISH, pattern) == pattern.replace(
        "x == null", "(x === null || x === void 0)"
    )


@pytest.mark.parametrize(
    ("ask", "source"),
    [
        ("Explain why the JavaScript function is invalid.", _BROKEN),
        ("Write a JavaScript wrapper using the supplied receiver every time.", _WRAP),
        ("Write an ES module JavaScript wrapper that preserves the caller's this.", _WRAP),
        (_NULLISH + " The input contains JSON values only.", "function f(x) { return x == null; }"),
        (_NULLISH + " Preserve loose equality here.", "function f(x) { return x == null; }"),
        (_NULLISH, "function f(x) { return x?.field == null; }"),
        (_RECEIVER, _WRAP.replace("return function", "unbound = 1;\n  return function")),
        (_RECEIVER, "function wrap(f) { return function() { return f.apply(this, arguments); }; }"),
        (
            _RECEIVER,
            "Note to you: keep this example.\n\n\x60\x60\x60js\n" + _BROKEN + "\n\x60\x60\x60",
        ),
        (_RECEIVER, "\x60\x60\x60typescript\n" + _BROKEN + "\n\x60\x60\x60"),
        (
            _RECEIVER,
            "\x60\x60\x60js\n"
            + _BROKEN
            + "\n\x60\x60\x60\n\n\x60\x60\x60js\n"
            + _WRAP
            + "\n\x60\x60\x60",
        ),
        (_RECEIVER, _BROKEN + "\n//" + "x" * 12_000),
    ],
)
def test_leave_unsupported_or_distinct_contracts_intact(ask, source):
    assert display(ask, source) == source


def test_es_module_removes_only_the_redundant_illegal_directive():
    ask = "Write a JavaScript ES module callback wrapper preserving the caller's this."
    assert display(ask, "export " + _BROKEN) == "export " + _WRAP


def test_intro_and_real_code_start_stream_before_model_completion():
    r = javascript_answer(_RECEIVER, "coding")
    assert r is not None
    assert r.feed("I'd forward that call.\n\n") == "I'd forward that call.\n\n"
    assert r.feed("\x60\x60\x60js\n") == "\x60\x60\x60js\n"
    header = "function wrap(operation) {"
    assert r.feed(header) == header
    rest = _BROKEN[len(header) :] + "\n\x60\x60\x60"
    assert r.feed(rest) == ""
    assert r.finish(True) == _STRICT[len(header) :] + "\n\x60\x60\x60"
    assert javascript_answer(_RECEIVER, "behavioral") is None
    assert javascript_answer("Implement a callback that keeps its receiver.", "coding") is None
