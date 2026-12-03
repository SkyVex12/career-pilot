"""Preserve explicit JavaScript caller and nullish contracts in parsed implementations."""

import re
from collections.abc import Iterator
from functools import cache
from importlib import import_module
from typing import Any, cast


@cache
def _parser() -> Any:
    return import_module("esprima")


_MAX_CHARS = 12_000
_JS = re.compile(
    r"\b(?:JavaScript|ECMAScript|JS|ESM|ES[- ]module|classic script|script tag)\b|\.m?js\b", re.I
)
_MODULE = re.compile(r"\b(?:ES[- ]?modules?|ECMAScript modules?|ESM)\b|\.mjs\b", re.I)
_DIRECTIVE = re.compile(r"""(?:"use strict"|'use strict')""")
_FENCE = re.compile(r"^[ \t]*\x60{3}([^\r\n]*)\r?\n(.*?)^[ \t]*\x60{3}[ \t]*$", re.M | re.S)
_ILLEGAL = "Illegal 'use strict' directive in function with non-simple parameter list"
_FUNCTIONS = {"FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"}
_CLASSES = {"ClassDeclaration", "ClassExpression"}
_JS_LABELS = {"javascript", "js", "mjs", "node", "ecmascript", ""}


def _nodes(root: Any) -> Iterator[tuple[Any, tuple[Any, ...]]]:
    stack: list[tuple[Any, tuple[Any, ...]]] = [(root, ())]
    while stack:
        node, ancestors = stack.pop()
        yield node, ancestors
        for field in cast(dict[str, Any], vars(node)).values():
            children: list[Any] = cast(list[Any], field) if isinstance(field, list) else [field]
            stack.extend(
                (child, (*ancestors, node))
                for child in children
                if isinstance(child, _parser().nodes.Node)
            )


def _strict_directives(statements: list[Any]) -> Iterator[Any]:
    for statement in statements:
        if not getattr(statement, "directive", None):
            break
        if statement.directive == "use strict":
            yield statement


def _repair_directives(tree: Any, code: str, module: bool) -> str | None:
    edits: list[tuple[int, int, str]] = []
    destinations: set[int] = set()
    for node, ancestors in _nodes(tree):
        if node.type not in _FUNCTIONS or node.body.type != "BlockStatement":
            continue
        if all(param.type == "Identifier" for param in node.params):
            continue
        strict = list(_strict_directives(node.body.body))
        if not strict:
            continue
        for statement in strict:
            start, end = statement.range
            bol = code.rfind("\n", 0, start) + 1
            trailing = re.match(r"[ \t]*\r?\n", code[end:])
            if trailing and not code[bol:start].strip():
                start, end = bol, end + trailing.end()
            edits.append((start, end, ""))
        if module or any(_strict_directives(tree.body)):
            continue
        for parent in reversed(ancestors):
            if parent.type in _CLASSES:
                break
            if (
                parent.type in _FUNCTIONS
                and parent.body.type == "BlockStatement"
                and all(p.type == "Identifier" for p in parent.params)
            ):
                if not any(_strict_directives(parent.body.body)):
                    destinations.add(parent.body.range[0] + 1)
                break
        else:
            if len(tree.body) != 1 or tree.body[0].type not in {
                "FunctionDeclaration",
                "VariableDeclaration",
            }:
                return None
            destinations.add(0)
    if not edits:
        return None
    newline = "\r\n" if "\r\n" in code else "\n"
    for start in destinations:
        if start == 0:
            text = '"use strict";' + newline
        else:
            found = re.match(r"\r?\n([ \t]+)", code[start:])
            indent = found[1] if found else "  "
            text = newline + indent + '"use strict";'
        edits.append((start, start, text))
    for start, stop, text in sorted(edits, reverse=True):
        code = code[:start] + text + code[stop:]
    return code


_PRIVATE = re.compile(r"(?im)^\s*(?:\*\*)?Note to you(?:\*\*)?:(?:\*\*)?(?:\s|$)")
_IMPLEMENTATION_START = re.compile(
    r"(?m)^[ \t]*(?:\x60{3}|(?:export\s+)?(?:async\s+)?function\b"
    r"|(?:const|let|var|class|import|export)\b)"
)
_SIGNATURE = re.compile(
    r"[ \t]*(?:(?:export|default|async)\s+)*function\s+[$\w]+\s*\([\w$,\s]{0,160}\)\s*\{"
)

_NULLISH = re.compile(
    r"\bnullish\b|\bnull\b.{0,58}\bundefined\b|\bundefined\b.{0,58}\bnull\b", re.I | re.S
)
_JSON = re.compile(
    r"\b(?:JSON[- ]only|(?:only|valid) JSON|JSON values?|JSON[- ]compatible"
    r"|JSON[- ]serializable)\b",
    re.I,
)
_LOOSE = re.compile(
    r"\b(?:loos(?:e|ely)|abstract equality|coerci(?:on|ve))\b|==(?!=)\s*null|null\s*==(?!=)", re.I
)
_RECEIVER = re.compile(
    r"\breceiver\b|\bthis (?:value|argument|binding)\b"
    r"|\b(?:caller['\u2019]s|call['\u2019]s|original|dynamic|exact|same|its)"
    r"\s*['\"\u2018\u2019\u201c\u201d\x60]?this\b",
    re.I,
)
_FORWARD = re.compile(
    r"\b(?:preserv\w*|retain\w*|same|forward\w*|unchanged|exact|original)\b", re.I
)
_FIXED = re.compile(
    r"\b(?:regardless of|irrespective of|ignore (?:its|the|how)|fixed receiver"
    r"|supplied receiver|bound receiver|with the supplied (?:object|receiver))\b",
    re.I,
)
_DIAGNOSTIC = re.compile(
    r"\b(?:why (?:is|does)|what (?:does|happens)|show (?:an? )?(?:invalid|broken)"
    r"|intentionally (?:invalid|broken)|syntax error|SyntaxError)\b",
    re.I,
)


def _declares(function: Any, name: str, ancestors: tuple[Any, ...]) -> bool:
    if function.id and function.id.name == name:
        return True
    if any(p.type == "Identifier" and p.name == name for p in function.params):
        return True
    for node, parents in _nodes(function.body):
        if any(p.type in _FUNCTIONS for p in parents):
            continue
        if (
            node.type != "VariableDeclarator"
            or node.id.type != "Identifier"
            or node.id.name != name
        ):
            continue
        if parents[-1].kind == "var":
            return True
        block = next((n for n in reversed(parents) if n.type == "BlockStatement"), None)
        if block in ancestors:
            return True
    return False


def _local(name: str, ancestors: tuple[Any, ...]) -> bool:
    return any(
        _declares(function, name, ancestors)
        for function in reversed(ancestors)
        if function.type in _FUNCTIONS
    )


def _nullish_edits(
    nodes: list[tuple[Any, tuple[Any, ...]]], code: str
) -> list[tuple[int, int, str]]:
    edits: list[tuple[int, int, str]] = []
    shadow = any(
        n.type == "Identifier"
        and n.name == "undefined"
        and parents
        and (
            any(p.type in {"ObjectPattern", "ArrayPattern"} for p in parents)
            or parents[-1].type in {"VariableDeclarator", "CatchClause", "ImportSpecifier"}
            or parents[-1].id is n
            or (parents[-1].type in _FUNCTIONS and n in parents[-1].params)
        )
        for n, parents in nodes
    )
    for node, parents in nodes:
        if node.type != "BinaryExpression" or node.operator not in {"==", "!="}:
            continue
        a, b = node.left, node.right
        if a.type == "Literal" and a.raw == "null":
            a, b = b, a
        if (
            a.type != "Identifier"
            or b.type != "Literal"
            or b.raw != "null"
            or not _local(a.name, parents)
        ):
            continue
        start, end = node.range
        if re.search(r"/[*/]", code[start:end]):
            continue
        symbol, join = ("!==", "&&") if node.operator == "!=" else ("===", "||")
        undefined = "void 0" if shadow else "undefined"
        edits.append((start, end, f"({a.name} {symbol} null {join} {a.name} {symbol} {undefined})"))
    return edits


def _receiver_edits(tree: Any, code: str) -> list[tuple[int, int, str]]:
    outer = [n for n in tree.body if n.type == "FunctionDeclaration"]
    if len(outer) != 1 or any(_strict_directives(tree.body)) or tree.sourceType != "script":
        return []
    factory = outer[0]
    if not all(p.type == "Identifier" for p in factory.params) or any(
        _strict_directives(factory.body.body)
    ):
        return []
    owners: set[Any] = set()
    forwards = False
    for node, parents in _nodes(factory.body):
        if node.type in {"AssignmentExpression", "UpdateExpression"}:
            target = node.left if node.type == "AssignmentExpression" else node.argument
            if target.type == "Identifier" and not _local(target.name, (factory, *parents)):
                # Promoting sloppy code with an implicit global would turn a write into a throw.
                return []
            if target.type == "MemberExpression" and target.object.type == "ThisExpression":
                return []
        if node.type == "ThisExpression":
            owner = next(
                (
                    n
                    for n in reversed(parents)
                    if n.type in {"FunctionExpression", "FunctionDeclaration"}
                ),
                factory,
            )
            owners.add(owner)
        elif (
            node.type == "CallExpression"
            and node.callee.type == "MemberExpression"
            and not node.callee.computed
        ):
            forwards |= node.callee.property.name in {"apply", "call"}
        elif node.type == "Identifier" and node.name in {"eval", "arguments"}:
            return []
    if len(owners) != 1 or factory in owners or not forwards:
        return []
    owner = next(iter(owners))
    if any(_strict_directives(owner.body.body)):
        return []
    position = factory.body.range[0] + 1
    newline = "\r\n" if "\r\n" in code else "\n"
    found = re.match(r"\r?\n([ \t]+)", code[position:])
    indent = found[1] if found else "  "
    return [(position, position, newline + indent + '"use strict";')]


def repair(question: str, answer: str) -> str:
    if (
        len(answer) > _MAX_CHARS
        or not _JS.search(question)
        or _DIAGNOSTIC.search(question)
        or _PRIVATE.search(answer)
    ):
        return answer
    module = bool(_MODULE.search(question))
    nullish = bool(
        _NULLISH.search(question) and not _JSON.search(question) and not _LOOSE.search(question)
    )
    receiver = bool(
        _RECEIVER.search(question)
        and _FORWARD.search(question)
        and not _FIXED.search(question)
        and not module
    )
    if (
        (not nullish or not re.search(r"(?<![=!])(?:==|!=)(?!=)", answer))
        and (not receiver or "this" not in answer)
        and not _DIRECTIVE.search(answer)
    ):
        return answer
    blocks = list(_FENCE.finditer(answer))
    if blocks:
        if len(blocks) != 1 or blocks[0][1].strip().lower() not in _JS_LABELS:
            return answer
        start, stop = blocks[0].span(2)
    else:
        start, stop = 0, len(answer)
    code = answer[start:stop]
    if code.startswith("#!"):
        return answer
    module |= bool(re.search(r"(?m)^[ \t]*(?:export|import)\b", code))
    esprima = _parser()
    parser = esprima.parseModule if module else esprima.parseScript
    try:
        tree = parser(code, range=True, tolerant=True)
        if tree.errors:
            if not all(_ILLEGAL in err["message"] for err in tree.errors):
                return answer
            fixed = _repair_directives(tree, code, module)
            if fixed is None:
                return answer
            parser(fixed)
            return answer[:start] + fixed + answer[stop:]
        nodes = list(_nodes(tree))
        if len(nodes) > 900 or any(
            n.type == "WithStatement" or (n.type == "Identifier" and n.name == "eval")
            for n, _ in nodes
        ):
            return answer
        edits = _nullish_edits(nodes, code) if nullish else []
        if receiver:
            edits.extend(_receiver_edits(tree, code))
        if not edits:
            return answer
        for a, b, text in sorted(edits, reverse=True):
            code = code[:a] + text + code[b:]
        parser(code)
    except (
        esprima.Error,
        RecursionError,
        ValueError,
        IndexError,
        OverflowError,
        TypeError,
        AttributeError,
    ):
        return answer
    return answer[:start] + code + answer[stop:]


def javascript_answer(question: str, qtype: str) -> "JavaScriptAnswer | None":
    if qtype != "coding" or not _JS.search(question) or _DIAGNOSTIC.search(question):
        return None
    if not (
        _NULLISH.search(question)
        or _RECEIVER.search(question)
        or re.search(r"\b(?:strict|callback|wrap\w*)\b", question, re.I)
    ):
        return None
    return JavaScriptAnswer(question)


class JavaScriptAnswer:
    """Stream introductory text and a function signature before checking the implementation."""

    def __init__(self, question: str) -> None:
        self.question = question
        self._raw = ""
        self._visible = 0
        self._stopped = False
        self._program_at: int | None = None
        self._line_start = 0
        self._waiting = False

    def feed(self, part: str) -> str:
        if self._stopped:
            return part
        self._raw += part
        if len(self._raw) > _MAX_CHARS:
            rest = self._raw[self._visible :]
            self._raw = ""
            self._stopped = True
            return rest
        if self._waiting:
            return ""
        if self._program_at is None:
            match = _IMPLEMENTATION_START.search(self._raw, self._line_start)
            if match:
                self._program_at = match.start()
            else:
                self._line_start = self._raw.rfind("\n") + 1
                return self._emit_to(len(self._raw))
        start = self._program_at
        assert start is not None
        if self._raw[start:].lstrip(" \t").startswith("\x60\x60\x60"):
            line_end = self._raw.find("\n", start)
            if line_end == -1:
                return self._emit_to(len(self._raw))
            start = line_end + 1
        signature = _SIGNATURE.match(self._raw, start)
        if signature:
            self._waiting = True
            return self._emit_to(signature.end())
        # A short prefix lets real code appear as soon as the first chunk arrives. The completed
        # answer must retain every displayed byte before any correction is accepted.
        end = min(len(self._raw), start + 8)
        if len(self._raw) - start >= 180 or "\n" in self._raw[start:].lstrip(" \t"):
            self._waiting = True
        return self._emit_to(end)

    def _emit_to(self, end: int) -> str:
        end = max(self._visible, end)
        added = self._raw[self._visible : end]
        self._visible = end
        return added

    def finish(self, complete: bool) -> str:
        if self._stopped:
            return ""
        original = self._raw
        corrected = repair(self.question, original) if complete else original
        if not corrected.startswith(original[: self._visible]):
            corrected = original
        self._raw = ""
        self._stopped = True
        return corrected[self._visible :]
