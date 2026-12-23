"""Kanonak expression runtime (expressionRuntimeVersion "2").

A small, deterministic tree-walker that folds a ``kanonak.org/transformations``
(``tx``) + ``kanonak.org/math`` expression tree to a VALUE. An independent
conformant Python port of ``@kanonak-protocol/expression``, verified against
the shared parity vectors. Standard library only.

VALUE DOMAIN (v2): ``number | string | ref | list``. Booleans and comparison
results remain ``1.0``/``0.0`` numbers; a :class:`Ref` is a canonical
versionless URI identity (distinct from ``str`` so ``Equals`` holds the
cross-kind-is-false rule); ABSENCE IS THE EMPTY LIST -- there is no None. The
caller's ``resolve`` may return any value: a property read is just a caller
leaf that returns a list. The kernel NEVER touches a graph.

ERROR CONTRACT: computations fail LOUD (arithmetic on a non-number, an
aggregate over non-numeric elements, Min/Max/Average/Median on empty, a nested list
in Join, an out-of-subset Matches pattern, an EpochMilliseconds/EpochDays
source that isn't a date-time or a date in its lexical form, a
UriPublisher/UriPackage/UriName ref that isn't ``publisher/package/name``, a
part given to ``concat`` that is a URI segment with no value, text given to
``normalize`` that holds a lone surrogate or a kind that isn't one of its four);
predicates fail CLOSED (``Equals`` cross-kind, the ordering comparisons on
non-numbers, and ``StartsWith`` on any operand but a well-formed string yield
``0.0``). UriPublisher, UriPackage and UriName of anything but a ref fold to
absence, the empty list: the spec's "undefined" for a source with no URI.

LAMBDA BINDING: Filter/ListMap/ForEach bind their ``loopVar`` per element;
within their bodies -- and only there -- a ``tx.VarRef`` naming a
lexically-enclosing loopVar is resolved by the kernel (innermost binder wins).
The ``evaluate`` handed back to ``resolve`` carries the frames in force at
the leaf, so a caller subtree keeps the lexical scope it was written in
(runtime#25).

MATCHES: the pinned RE2-compatible XSD-regex subset. ``.`` and quantifiers
count code points (Python's native model); the shorthand classes are ASCII by
textual expansion; the pattern compiles with ``re.ASCII`` so the remaining
``\\b``/``\\B`` are ASCII word boundaries. Out-of-subset constructs are loud
errors.

``EXPRESSION_RUNTIME_VERSION`` freezes the determinism contract; a change to
any primitive, value rule, or dispatch entry requires a NEW version, never an
edit in place. Adding an operator (or widening the Matches subset) is additive
WITHIN a version.
"""

from __future__ import annotations

import hashlib
import json
import math
import re as _re
from typing import Any, Callable, Dict, FrozenSet, List, Literal, Mapping, NamedTuple, Optional, Sequence, Tuple, Union

# The public API — what a 1.x release keeps compatible (runtime#29). Everything
# else here is an implementation detail and may change in any release.
__all__ = [
    "AlignedNode",
    "ClosureTable",
    "ConcatPart",
    "EXPRESSION_RUNTIME_VERSION",
    "EvalOptions",
    "ExprNode",
    "ExpressionError",
    "Frames",
    "NormalizeKind",
    "Ref",
    "Resolve",
    "ResolveRef",
    "TraceNode",
    "UriSegments",
    "UuidFormat",
    "Value",
    "align",
    "compile_matches",
    "concat",
    "epoch_days",
    "epoch_milliseconds",
    "evaluate",
    "evaluates",
    "explain",
    "matches",
    "name_based_uuid",
    "normalize",
    "starts_with",
    "uri_segments",
    "validate_matches_pattern",
]

# The frozen expression-runtime version (determinism contract). Not hashed.
EXPRESSION_RUNTIME_VERSION = "2"

TX = "kanonak.org/transformations"
MATH = "kanonak.org/math"


class Ref:
    """A reference value -- a member's canonical versionless URI identity."""

    __slots__ = ("ref",)

    def __init__(self, ref: str) -> None:
        self.ref = ref

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Ref) and other.ref == self.ref

    def __hash__(self) -> int:
        return hash(("Ref", self.ref))

    def __repr__(self) -> str:
        return f"Ref({self.ref!r})"


# The v2 value domain. Booleans are 1.0/0.0 floats; absence is the empty list.
Value = Union[float, str, Ref, List["Value"]]

ExprNode = Mapping[str, Any]
Resolve = Callable[[ExprNode, Any, Callable[[ExprNode, Any], "Value"]], "Value"]
ResolveRef = Callable[[ExprNode, Any], str]
ClosureTable = Mapping[str, Mapping[str, Any]]


class ExpressionError(Exception):
    """Raised on any structural or domain error during evaluation."""


class EvalOptions:
    """Optional evaluation context for the ordered comparisons."""

    def __init__(
        self,
        closures: Optional[ClosureTable] = None,
        resolve_ref: Optional[ResolveRef] = None,
    ) -> None:
        self.closures = closures
        self.resolve_ref = resolve_ref


def _is_number(v: Value) -> bool:
    # bool is an int subclass in Python; the domain has no booleans.
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _kind(v: Value) -> str:
    if _is_number(v):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, Ref):
        return "ref"
    return "list"


def _require_num(v: Value, op: str) -> float:
    if not _is_number(v):
        raise ExpressionError(f"{op} requires a numeric operand, got {_kind(v)}")
    return float(v)


def _truthy(n: float) -> bool:
    return n != 0.0


def _bool(b: bool) -> float:
    return 1.0 if b else 0.0


def _boolean_literal_value(node: ExprNode) -> bool:
    """A BooleanLiteral's value, read as xsd:boolean reads it: the booleans, or the lexical forms true, false, 1 and 0.
    Anything else is refused, since it was once read as false without a word (kanonak-protocol/runtime#103). A number
    is refused even where Python would compare it equal to a boolean."""
    if "booleanLiteral" not in node:
        raise ExpressionError("BooleanLiteral is missing booleanLiteral")
    raw = node["booleanLiteral"]
    if raw is True or (isinstance(raw, str) and raw in ("true", "1")):
        return True
    if raw is False or (isinstance(raw, str) and raw in ("false", "0")):
        return False
    raise ExpressionError(
        f'BooleanLiteral\'s booleanLiteral must be an xsd:boolean (true, false, "1" or "0"), got {json.dumps(raw)}'
    )


# ---------------------------------------------------------------------------
# Dispatch — derived from the ontology, frozen.
# ---------------------------------------------------------------------------

_ARITH = ("binary", "arithLeft", "arithRight")
_COMPARE = ("binary", "compareLeft", "compareRight")
_VALUE = ("unary", "value")

OPERATOR_ARITY: Dict[str, tuple] = {
    f"{TX}/Add": _ARITH,
    f"{TX}/Subtract": _ARITH,
    f"{TX}/Multiply": _ARITH,
    f"{TX}/Divide": _ARITH,
    f"{MATH}/Power": _ARITH,
    f"{MATH}/Modulo": _ARITH,
    f"{MATH}/Minimum": _ARITH,
    f"{MATH}/Maximum": _ARITH,
    f"{TX}/Abs": _VALUE,
    f"{TX}/Negate": _VALUE,
    f"{MATH}/Exp": _VALUE,
    f"{MATH}/Ln": _VALUE,
    f"{MATH}/Log10": _VALUE,
    f"{MATH}/Sqrt": _VALUE,
    f"{MATH}/Floor": _VALUE,
    f"{MATH}/Ceil": _VALUE,
    f"{MATH}/Round": _VALUE,
    f"{MATH}/Sign": _VALUE,
    f"{TX}/Equals": _COMPARE,
    f"{TX}/GreaterThan": _COMPARE,
    f"{TX}/LessThan": _COMPARE,
    f"{TX}/GreaterThanOrEqual": _COMPARE,
    f"{TX}/LessThanOrEqual": _COMPARE,
    f"{TX}/StartsWith": _COMPARE,
    f"{TX}/And": ("nary", "operands"),
    f"{TX}/Or": ("nary", "operands"),
    f"{MATH}/Clip": ("ternary", "clipValue", "clipLower", "clipUpper"),
}

# The operators the fold dispatches by name, beside its tables.
_NOT = f"{TX}/Not"
_IS_AT_LEAST = f"{TX}/IsAtLeast"
_DOMINATES = f"{TX}/Dominates"
_CONTAINS = f"{TX}/Contains"
_IS_SET = f"{TX}/IsSet"
_LIST_ITEM_AT = f"{TX}/ListItemAt"
_MATCHES = f"{TX}/Matches"
_NAME_BASED_UUID = f"{TX}/NameBasedUuid"
_EPOCH_MILLISECONDS = f"{TX}/EpochMilliseconds"
_EPOCH_DAYS = f"{TX}/EpochDays"
_URI_PUBLISHER = f"{TX}/UriPublisher"
_URI_PACKAGE = f"{TX}/UriPackage"
_URI_NAME = f"{TX}/UriName"
_STARTS_WITH = f"{TX}/StartsWith"

# The literal classes the kernel answers itself (see ``_literal_value``).
_INTEGER_LITERAL = f"{TX}/IntegerLiteral"
_DECIMAL_LITERAL = f"{TX}/DecimalLiteral"
_BOOLEAN_LITERAL = f"{TX}/BooleanLiteral"
_STRING_LITERAL = f"{TX}/StringLiteral"
_URI_LITERAL = f"{TX}/UriLiteral"

_ITERATOR_BODY: Dict[str, str] = {
    f"{TX}/ForEach": "emit",
    f"{TX}/ListMap": "mapBody",
    f"{TX}/Filter": "predicate",
}

_LIST_FOLDS = {
    f"{TX}/Count",
    f"{TX}/Sum",
    f"{TX}/Min",
    f"{TX}/Max",
    f"{TX}/Average",
    f"{TX}/Median",
    f"{TX}/Join",
    f"{TX}/Reverse",
}

_KIND_PREDICATES: Dict[str, Callable[[Value], bool]] = {
    f"{TX}/IsString": lambda v: isinstance(v, str),
    f"{TX}/IsNumber": _is_number,
    f"{TX}/IsReference": lambda v: isinstance(v, Ref),
    f"{TX}/IsList": lambda v: isinstance(v, list),
}


# ---------------------------------------------------------------------------
# Primitives — the authored, determinism-bearing folds.
# ---------------------------------------------------------------------------

def _floored_mod(a: float, b: float) -> float:
    if b == 0.0:
        raise ExpressionError("Modulo by zero")
    return a - b * math.floor(a / b)


def _round_half_away(a: float) -> float:
    # Never by adding a half: that sum is itself rounded, to the next whole number for some values (runtime#121).
    if not math.isfinite(a):
        return a
    below = math.floor(abs(a))
    return math.copysign(below + 1 if abs(a) - below >= 0.5 else below, a)


def _require_domain(ok: bool, msg: str) -> None:
    if not ok:
        raise ExpressionError(msg)


def _ln(x: float) -> float:
    _require_domain(x > 0, "Ln of a non-positive number")
    return math.log(x)


def _log10(x: float) -> float:
    _require_domain(x > 0, "Log10 of a non-positive number")
    return math.log10(x)


def _sqrt(x: float) -> float:
    _require_domain(x >= 0, "Sqrt of a negative number")
    return math.sqrt(x)


def _divide(a: float, b: float) -> float:
    _require_domain(b != 0, "Divide by zero")
    return a / b


UNARY: Dict[str, Callable[[float], float]] = {
    f"{TX}/Abs": abs,
    f"{TX}/Negate": lambda x: -x,
    f"{MATH}/Exp": math.exp,
    f"{MATH}/Ln": _ln,
    f"{MATH}/Log10": _log10,
    f"{MATH}/Sqrt": _sqrt,
    f"{MATH}/Floor": lambda x: float(math.floor(x)),
    f"{MATH}/Ceil": lambda x: float(math.ceil(x)),
    f"{MATH}/Round": _round_half_away,
    f"{MATH}/Sign": lambda x: math.copysign(1.0, x) if x != 0 else 0.0,
}

BINARY_ARITH: Dict[str, Callable[[float, float], float]] = {
    f"{TX}/Add": lambda a, b: a + b,
    f"{TX}/Subtract": lambda a, b: a - b,
    f"{TX}/Multiply": lambda a, b: a * b,
    f"{TX}/Divide": _divide,
    f"{MATH}/Power": lambda a, b: math.pow(a, b),
    f"{MATH}/Modulo": _floored_mod,
    f"{MATH}/Minimum": min,
    f"{MATH}/Maximum": max,
}

# Ordering comparisons are PREDICATES: on non-numeric operands they fail
# CLOSED (0.0) — see the fold. This table receives numbers only.
BINARY_ORDER: Dict[str, Callable[[float, float], float]] = {
    f"{TX}/GreaterThan": lambda a, b: _bool(a > b),
    f"{TX}/LessThan": lambda a, b: _bool(a < b),
    f"{TX}/GreaterThanOrEqual": lambda a, b: _bool(a >= b),
    f"{TX}/LessThanOrEqual": lambda a, b: _bool(a <= b),
}


def _values_equal(a: Value, b: Value) -> bool:
    """Polymorphic ``tx.Equals``: scalars by value, refs by URI identity,
    lists never equal, cross-kind false. Never errors."""
    if _is_number(a) and _is_number(b):
        return float(a) == float(b)
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    if isinstance(a, Ref) and isinstance(b, Ref):
        return a.ref == b.ref
    return False


def _literal_value(node: ExprNode, typ: str) -> Optional[Value]:
    if typ == _INTEGER_LITERAL:
        return float(node.get("integerLiteral"))
    if typ == _DECIMAL_LITERAL:
        return float(node.get("decimalLiteral"))
    if typ == _BOOLEAN_LITERAL:
        return _bool(_boolean_literal_value(node))
    if typ == _STRING_LITERAL:
        s = node.get("stringLiteral")
        if not isinstance(s, str):
            raise ExpressionError("StringLiteral is missing stringLiteral")
        return s
    if typ == _URI_LITERAL:
        ref = node.get("refTo")
        if not isinstance(ref, str) or not ref:
            raise ExpressionError("UriLiteral is missing refTo")
        return Ref(ref)
    return None


def _ecmascript_double_token(d: float) -> str:
    """ECMAScript's Number::toString of a finite, non-zero double: the number notation RFC 8785 pins.

    repr gives the shortest round-tripping digits; only the notation is re-derived, plain while -6 < n <= 21.
    """
    sign = "-" if d < 0 else ""
    mantissa, _, exponent = repr(abs(d)).partition("e")
    int_part, _, frac_part = mantissa.partition(".")
    combined = int_part + frac_part
    lead = len(combined) - len(combined.lstrip("0"))
    digits = combined[lead:].rstrip("0")
    n = len(int_part) - lead + (int(exponent) if exponent else 0)
    k = len(digits)
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = f"{digits[:n]}.{digits[n:]}"
    elif -6 < n <= 0:
        body = "0." + "0" * -n + digits
    else:
        e = n - 1
        head = digits if k == 1 else f"{digits[0]}.{digits[1:]}"
        body = f"{head}e{'+' if e >= 0 else '-'}{abs(e)}"
    return sign + body


def _format_number(n: float) -> str:
    """ECMAScript's number-to-string."""
    if n == 0:
        return "0"
    if math.isnan(n):
        return "NaN"
    if math.isinf(n):
        return "Infinity" if n > 0 else "-Infinity"
    return _ecmascript_double_token(n)


def _join_element(v: Value) -> str:
    if isinstance(v, str):
        return v
    if _is_number(v):
        return _format_number(float(v))
    if isinstance(v, Ref):
        return v.ref.rsplit("/", 1)[-1]
    raise ExpressionError("Join cannot stringify a nested list")


def _is_set(v: Value) -> bool:
    if isinstance(v, str):
        return len(v) > 0
    if isinstance(v, list):
        return len(v) > 0
    return True


def _sum(numbers: List[float]) -> float:
    """Each number added in turn, as every other port does. Python's own sum corrects for rounding since 3.12."""
    total = 0.0
    for n in numbers:
        total += n
    return total


def _list_fold(typ: str, items: List[Value], node: ExprNode) -> Value:
    name = typ.rsplit("/", 1)[-1]
    if typ == f"{TX}/Count":
        return float(len(items))
    if typ == f"{TX}/Sum":
        return _sum([_require_num(el, "Sum") for el in items])
    if typ in (f"{TX}/Min", f"{TX}/Max"):
        if not items:
            raise ExpressionError(f"{name} on an empty list is undefined; guard with IsSet")
        nums = [_require_num(el, name) for el in items]
        return min(nums) if name == "Min" else max(nums)
    if typ == f"{TX}/Average":
        if not items:
            raise ExpressionError("Average on an empty list is undefined; guard with IsSet")
        return _sum([_require_num(el, "Average") for el in items]) / len(items)
    if typ == f"{TX}/Median":
        if not items:
            raise ExpressionError("Median on an empty list is undefined; guard with IsSet")
        nums = sorted(float(_require_num(el, "Median")) for el in items)
        middle = len(nums) // 2
        return nums[middle] if len(nums) % 2 == 1 else (nums[middle - 1] + nums[middle]) / 2
    if typ == f"{TX}/Join":
        sep = node.get("separator")
        sep = sep if isinstance(sep, str) else ""
        return sep.join(_join_element(el) for el in items)
    if typ == f"{TX}/Reverse":
        return list(reversed(items))
    raise ExpressionError(f"No list fold for {typ}")


# ---------------------------------------------------------------------------
# Matches — the pinned RE2-compatible XSD-regex subset.
# ---------------------------------------------------------------------------

_ALLOWED_ESCAPES = set("dDwWsSbBnrtfv.*+?()[]{}|^$\\/")

_FLAG_PREFIX = _re.compile(r"^\(\?([ims]+)\)")


def validate_matches_pattern(pattern: str) -> None:
    """Check a WHOLE pattern against the pinned subset, flag prefix included.

    Thin wrapper over :func:`_parse_matches_pattern` so this checker and the
    evaluator can never disagree about what is a valid pattern."""
    _parse_matches_pattern(pattern)


def _parse_matches_pattern(pattern: str) -> Tuple[str, str]:
    """THE definition of a valid Matches pattern: the single place that decides
    what the pinned subset accepts AND how a whole pattern decomposes into its
    flag prefix and body. Every diagnostic quotes the WHOLE pattern the caller
    passed, never the flag-stripped body."""

    def fail(what: str) -> None:
        raise ExpressionError(
            f"Matches pattern is outside the pinned regex subset ({what}): {pattern}"
        )

    # Whole-pattern flag prefix - position 0 only, over i/m/s, EACH AT MOST
    # ONCE. The repeat rule is the subset's, not the host engine's: the JS
    # engine rejects (?ii) at compile time while the Go, Python and Rust
    # engines accept it, so the subset decides rather than the host.
    flags_str = ""
    body = pattern
    m = _FLAG_PREFIX.match(pattern)
    if m:
        flags_str = m.group(1)
        if len(set(flags_str)) != len(flags_str):
            fail(f"repeated flag in prefix (?{flags_str})")
        body = pattern[m.end():]

    in_class = False
    i = 0
    n = len(body)
    while i < n:
        c = body[i]
        if c == "\\":
            if i + 1 >= n:
                fail("trailing backslash")
            e = body[i + 1]
            if e == "x":
                rest = body[i + 2 : i + 4]
                if len(rest) > 0 and rest[0] == "{":
                    fail("\\x{…} escape")
                if not _re.fullmatch(r"[0-9a-fA-F]{2}", rest or ""):
                    fail("\\x escape must be \\xHH")
                i += 4
                continue
            if e.isdigit():
                fail(f"backreference or octal escape \\{e}")
            if e in ("p", "P"):
                fail(f"unicode property class \\{e}{{…}}")
            if e == "k":
                fail("named backreference \\k")
            if e == "u":
                fail("\\u escape")
            if e == "-":
                if not in_class:
                    fail("\\- outside a character class")
                i += 2
                continue
            if e in ("b", "B", "D", "W", "S") and in_class:
                fail(f"\\{e} inside a character class")
            if e not in _ALLOWED_ESCAPES:
                fail(f"escape \\{e}")
            i += 2
            continue
        if in_class:
            if c == "]":
                in_class = False
            elif c == "&" and i + 1 < n and body[i + 1] == "&":
                fail("character-class intersection &&")
            elif c == "[" and i + 1 < n and body[i + 1] == ":":
                fail("POSIX class [[:…:]]")
            i += 1
            continue
        if c == "[":
            in_class = True
            i += 1
            continue
        if c == "(" and i + 1 < n and body[i + 1] == "?":
            # Only (?: survives mid-pattern; the flag prefix splits off first.
            if i + 2 >= n or body[i + 2] != ":":
                after = body[i + 2] if i + 2 < n else ""
                fail(f"group construct (?{after}")
            i += 3
            continue
        if c == "{":
            # A bare `{` must start a valid quantifier — engines disagree on
            # the lenient literal reading, so the SCANNER enforces the rule
            # uniformly (a literal brace is written \{).
            if not _re.match(r"\{\d+(,\d*)?\}", body[i:]):
                fail("bare '{' that is not a quantifier (write \\{)")
            i += 1
            continue
        i += 1
    if in_class:
        fail("unterminated character class")
    return flags_str, body


# The ASCII word-boundary translations. Python's native \b follows \w, which
# is Unicode here (re.ASCII would pin it — but re.ASCII ALSO disables Unicode
# case folding under IGNORECASE, which the dialect pins ON), so \b/\B expand
# to explicit lookarounds over the pinned ASCII word class. Host lookaround in
# a port's COMPILED form is fine — the subset restriction is on what AUTHORS
# write, not on how an engine implements the pinned semantics.
_WORD = "[0-9A-Za-z_]"
_B_BOUNDARY = f"(?:(?<={_WORD})(?!{_WORD})|(?<!{_WORD})(?={_WORD}))"
_B_NON_BOUNDARY = f"(?:(?<={_WORD})(?={_WORD})|(?<!{_WORD})(?!{_WORD}))"

_EXPANSION_OUT = {
    "d": "[0-9]",
    "D": "[^0-9]",
    "w": "[0-9A-Za-z_]",
    "W": "[^0-9A-Za-z_]",
    "s": "[ \\t\\n\\r\\f\\x0B]",
    "S": "[^ \\t\\n\\r\\f\\x0B]",
    "b": _B_BOUNDARY,
    "B": _B_NON_BOUNDARY,
}
_EXPANSION_IN = {
    "d": "0-9",
    "w": "0-9A-Za-z_",
    "s": " \\t\\n\\r\\f\\x0B",
}


# A "]" first in a class is one of its characters to this engine, never its end.
_CLASS_OPENING = _re.compile(r"\[\^?\]?")


def _expand_shorthand_classes(body: str, multiline: bool) -> str:
    """The pinned ASCII expansions — the dialect DEFINES the shorthands by
    these, applied textually before compiling; ``\\b``/``\\B`` become the
    explicit ASCII-boundary lookarounds above."""
    out: List[str] = []
    in_class = False
    i = 0
    n = len(body)
    while i < n:
        c = body[i]
        if c == "\\":
            e = body[i + 1]  # subset-validated: never a trailing backslash
            table = _EXPANSION_IN if in_class else _EXPANSION_OUT
            expansion = table.get(e)
            out.append(expansion if expansion is not None else c + e)
            i += 2
            continue
        if not in_class and c == "$" and not multiline:
            out.append(r"\Z")  # Python's own $ also matches before a final line feed (runtime#118)
            i += 1
            continue
        if not in_class and c == "[":
            in_class = True
            opening = _CLASS_OPENING.match(body, i).group()
            out.append(opening)
            i += len(opening)
            continue
        if in_class and c == "]":
            in_class = False
        out.append(c)
        i += 1
    return "".join(out)


def _matches_pattern(text: str, pattern: str) -> bool:
    """fn:matches semantics: UNANCHORED. ``.`` counts code points and matches
    everything but ``\\n`` (both native here); case folding under ``i`` is
    Unicode simple folding (native — which is why ``re.ASCII`` must NOT be
    passed; the ASCII pins ride the textual expansions instead)."""
    return compile_matches(pattern)(text)


def compile_matches(pattern: str) -> Callable[[str], bool]:
    """Compile a ``Matches`` pattern once, for testing many inputs against it.

    The returned test gives exactly what ``matches(input, pattern)`` gives.
    Compiling refuses exactly what :func:`matches` refuses, with the same
    :class:`ExpressionError`, so a pattern outside the pinned subset fails
    here, never later at a test. The test holds no state between calls, and is
    safe to call from several threads at once."""
    flags_str, body = _parse_matches_pattern(pattern)
    flags = 0
    if "i" in flags_str:
        flags |= _re.IGNORECASE
    if "m" in flags_str:
        flags |= _re.MULTILINE
    if "s" in flags_str:
        flags |= _re.DOTALL
    try:
        compiled = _re.compile(_expand_shorthand_classes(body, "m" in flags_str), flags)
    except _re.error as exc:
        raise ExpressionError(f"Matches pattern does not compile: {pattern}") from exc
    return lambda input: compiled.search(input) is not None


def matches(input: str, pattern: str) -> bool:
    """Test ``input`` against ``pattern`` exactly as ``tx.Matches`` evaluates it.

    The pinned RE2-compatible XSD-regex subset under fn:matches semantics --
    UNANCHORED, counting code points, with a whole-pattern flag prefix. A
    pattern outside the subset is an :class:`ExpressionError`, never a silent
    false.

    For a host engine that evaluates ``Matches`` over its own value domain: it
    calls this rather than re-implement the dialect, and pre-flights an
    authored pattern with :func:`validate_matches_pattern`, which applies the
    same rules. A host testing one pattern many times compiles it once with
    :func:`compile_matches`."""
    return _matches_pattern(input, pattern)


# ---------------------------------------------------------------------------
# StartsWith — a prefix test of one string by another (1.3.0).
# ---------------------------------------------------------------------------

def starts_with(input: str, prefix: str) -> bool:
    """True when ``input`` begins with ``prefix``, code point by code point,
    with no case folding and no Unicode normalization, exactly as
    ``tx.StartsWith`` evaluates two strings. A string holding a lone surrogate
    isn't well-formed Unicode, and gives false, since the ports' strings can't
    all hold one.

    For a host engine that evaluates ``StartsWith`` over its own value domain:
    it calls this rather than compare the strings itself."""
    return _is_well_formed_unicode(input) and _is_well_formed_unicode(prefix) and input.startswith(prefix)


def _is_well_formed_unicode(s: str) -> bool:
    try:
        s.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _starts_with_value(a: Value, b: Value) -> bool:
    """``StartsWith`` over the value domain: a predicate, so any operand but a string fails closed."""
    return isinstance(a, str) and isinstance(b, str) and starts_with(a, b)


# ---------------------------------------------------------------------------
# NameBasedUuid — the RFC 9562 version 5 UUID of a name under a namespace (1.2.0).
# ---------------------------------------------------------------------------

UuidFormat = Literal["canonical", "hex"]
"""The text forms ``tx.UuidFormat`` names: ``canonical-uuid`` and ``hex-uuid``."""

_UUID_FORMATS: Dict[str, UuidFormat] = {
    f"{TX}/canonical-uuid": "canonical",
    f"{TX}/hex-uuid": "hex",
}

_CANONICAL_UUID_TEXT = _re.compile(
    r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}"
)


def name_based_uuid(namespace: str, name: str, format: UuidFormat = "canonical") -> str:
    """The RFC 9562 version 5 UUID of ``name`` under ``namespace``: SHA-1 over
    the namespace's 16 bytes and the name's UTF-8 bytes, with the version and
    variant bits set (section 5.5), as lower-case text in ``format``. The
    namespace is a UUID in canonical text, in either case; anything else is an
    :class:`ExpressionError`, as is a name holding a lone surrogate, which has
    no UTF-8 form every port would agree on, and a ``format`` other than
    ``"canonical"`` or ``"hex"``.

    For a host engine that evaluates ``NameBasedUuid`` over its own value
    domain: it calls this rather than hash a name itself."""
    if format not in ("canonical", "hex"):
        raise ExpressionError(f"NameBasedUuid format must be 'canonical' or 'hex', got {format!r}")
    if _CANONICAL_UUID_TEXT.fullmatch(namespace) is None:
        raise ExpressionError(
            f"NameBasedUuid requires uuidNamespace to be a UUID in canonical text, got {namespace!r}"
        )
    try:
        name_bytes = name.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ExpressionError(
            "NameBasedUuid requires uuidName to be well-formed Unicode, and it holds a lone surrogate"
        ) from exc
    digest = hashlib.sha1(bytes.fromhex(namespace.replace("-", "")) + name_bytes).digest()
    uuid = bytearray(digest[:16])
    uuid[6] = (uuid[6] & 0x0F) | 0x50
    uuid[8] = (uuid[8] & 0x3F) | 0x80
    hex_digits = uuid.hex()
    if format == "hex":
        return hex_digits
    return "-".join((hex_digits[:8], hex_digits[8:12], hex_digits[12:16], hex_digits[16:20], hex_digits[20:]))


def _uuid_format_of(node: ExprNode) -> UuidFormat:
    """The form a ``NameBasedUuid`` node's ``uuidFormat`` names: canonical where it's absent."""
    if "uuidFormat" not in node:
        return "canonical"
    named = node["uuidFormat"]
    found = _UUID_FORMATS.get(named) if isinstance(named, str) else None
    if found is None:
        raise ExpressionError(
            f"NameBasedUuid uuidFormat must be {TX}/canonical-uuid or {TX}/hex-uuid, got {named!r}"
        )
    return found


def _fold_name_based_uuid(node: ExprNode, namespace: Value, name: Value) -> str:
    if not isinstance(namespace, str):
        raise ExpressionError(f"NameBasedUuid requires a string uuidNamespace, got {_kind(namespace)}")
    if not isinstance(name, str):
        raise ExpressionError(f"NameBasedUuid requires a string uuidName, got {_kind(name)}")
    return name_based_uuid(namespace, name, _uuid_format_of(node))


# ---------------------------------------------------------------------------
# EpochMilliseconds and EpochDays — a date-time or a date read as a whole count
# since 1970-01-01, so the numeric comparisons order it (1.4.0).
# ---------------------------------------------------------------------------

# XSD 1.1 Part 2's own expressions for the lexical forms (3.3.7, 3.3.9), with the fields captured. Each is matched
# with fullmatch, since a $ would also match before a final newline.
_XSD_DATE_TIME = _re.compile(
    r"(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
    r"T(?:([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:\.([0-9]+))?|24:00:00(?:\.0+)?)"
    r"(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?"
)
_XSD_DATE = _re.compile(
    r"(-?)([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
    r"(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?"
)

# The largest count every port's number holds exactly, with every whole value below it.
_MAX_EXACT_COUNT = 2**53 - 1
# A year of more digits names a count past _MAX_EXACT_COUNT, so it's refused before any arithmetic, which keeps
# every port's 64-bit integers from overflowing.
_MAX_YEAR_DIGITS = 15
_MILLISECONDS_PER_DAY = 86_400_000
# The most days from 1970 whose milliseconds can still be within _MAX_EXACT_COUNT, whatever the time of day and zone.
# Past it the count is out of range, and in a 64-bit port multiplying it by _MILLISECONDS_PER_DAY would overflow.
_MAX_EXACT_DAYS = _MAX_EXACT_COUNT // _MILLISECONDS_PER_DAY + 1


def epoch_milliseconds(text: str) -> float:
    """The instant an ``xsd:dateTime`` names, as the whole milliseconds since
    1970-01-01T00:00:00Z, exactly as ``tx.EpochMilliseconds`` evaluates one. It
    must carry a time zone; a fraction of a second finer than a millisecond is
    floored; ``24:00:00`` is the next day's first instant. Anything outside the
    lexical form, a day its month lacks, or a count past 2^53 - 1 is an
    :class:`ExpressionError`.

    For a host engine that evaluates ``EpochMilliseconds`` over its own value
    domain: it calls this rather than parse a date-time itself."""
    op = "EpochMilliseconds"
    m = _XSD_DATE_TIME.fullmatch(text)
    if m is None:
        raise ExpressionError(f"{op} requires an xsd:dateTime in its lexical form, got {_quoted(text)}")
    sign, year_digits, month, day, hour, minute, second, fraction, zone = m.groups()
    if zone is None:
        raise ExpressionError(
            f"{op} requires an xsd:dateTime with a time zone, since the instant of one without is indeterminate, "
            f"got {_quoted(text)}"
        )
    days = _civil_days(op, text, sign, year_digits, month, day)
    if days > _MAX_EXACT_DAYS or days < -_MAX_EXACT_DAYS:
        raise _count_out_of_range(op, text)
    second_of_day = 86_400 if hour is None else int(hour) * 3_600 + int(minute) * 60 + int(second)
    millisecond = 0 if fraction is None else int(fraction[:3].ljust(3, "0"))
    count = days * _MILLISECONDS_PER_DAY + second_of_day * 1_000 + millisecond - _zone_minutes(zone) * 60_000
    return _exact_count(op, text, count)


def epoch_days(text: str) -> float:
    """The calendar day an ``xsd:date`` names, as the whole days since
    1970-01-01, exactly as ``tx.EpochDays`` evaluates one. A time zone it
    carries is read and ignored. Anything outside the lexical form, a day its
    month lacks, or a count past 2^53 - 1 is an :class:`ExpressionError`.

    For a host engine that evaluates ``EpochDays`` over its own value domain: it
    calls this rather than parse a date itself."""
    op = "EpochDays"
    m = _XSD_DATE.fullmatch(text)
    if m is None:
        raise ExpressionError(f"{op} requires an xsd:date in its lexical form, got {_quoted(text)}")
    sign, year_digits, month, day, _zone = m.groups()
    return _exact_count(op, text, _civil_days(op, text, sign, year_digits, month, day))


def _civil_days(op: str, text: str, sign: str, year_digits: str, month: str, day: str) -> int:
    """Days since 1970-01-01 of a proleptic Gregorian date, year 0 being 1 BCE, once its day is one its month has."""
    if len(year_digits) > _MAX_YEAR_DIGITS:
        raise _count_out_of_range(op, text)
    year = -int(year_digits) if sign == "-" else int(year_digits)
    m = int(month)
    d = int(day)
    if d > _days_in_month(year, m):
        raise ExpressionError(f"{op} requires a day its month has, got {_quoted(text)}")
    # Howard Hinnant's days_from_civil: a year counted from March, in 400-year eras of 146097 days. Python's //
    # already floors, so the era of a negative year needs none of the truncating ports' y - 399.
    y = year - 1 if m <= 2 else year
    era = y // 400
    year_of_era = y - era * 400
    day_of_year = (153 * ((m + 9) % 12) + 2) // 5 + d - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    return era * 146_097 + day_of_era - 719_468


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        return 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28
    return 30 if month in (4, 6, 9, 11) else 31


def _zone_minutes(zone: str) -> int:
    """A time zone's offset from UTC in minutes: the local time is UTC plus it."""
    if zone == "Z":
        return 0
    minutes = int(zone[1:3]) * 60 + int(zone[4:6])
    return -minutes if zone[0] == "-" else minutes


def _exact_count(op: str, text: str, count: int) -> float:
    if count > _MAX_EXACT_COUNT or count < -_MAX_EXACT_COUNT:
        raise _count_out_of_range(op, text)
    return float(count)


def _count_out_of_range(op: str, text: str) -> ExpressionError:
    return ExpressionError(
        f"{op} counts {_quoted(text)} past 2^53 - 1 from 1970, beyond which a number no longer holds every whole value"
    )


def _quoted(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


def _fold_epoch_count(typ: str, source: Value) -> float:
    op = "EpochMilliseconds" if typ == _EPOCH_MILLISECONDS else "EpochDays"
    if not isinstance(source, str):
        raise ExpressionError(f"{op} requires a string temporalSource, got {_kind(source)}")
    return epoch_milliseconds(source) if typ == _EPOCH_MILLISECONDS else epoch_days(source)


# ---------------------------------------------------------------------------
# UriPublisher, UriPackage and UriName — a reference's three segments (1.5.0).
# UriVersion is left to a host engine: a kernel ref is versionless, so it could
# only ever answer the empty string, and an expression using it would look
# checked and pass every value.
# ---------------------------------------------------------------------------

# The segments of a ref, by the operator that reads each: its name and the segment's index.
_URI_SEGMENTS: Dict[str, Tuple[str, int]] = {
    _URI_PUBLISHER: ("UriPublisher", 0),
    _URI_PACKAGE: ("UriPackage", 1),
    _URI_NAME: ("UriName", 2),
}

# The operand each reads its source from, as ``transformations`` names it.
_URI_SEGMENT_OPERAND: Dict[str, str] = {
    _URI_PUBLISHER: "uriPublisherOf",
    _URI_PACKAGE: "uriPackageOf",
    _URI_NAME: "uriNameOf",
}


class UriSegments(NamedTuple):
    """A reference's three segments."""

    publisher: str
    package: str
    name: str


def uri_segments(uri: str) -> UriSegments:
    """A reference's publisher, package and local name, exactly as
    ``tx.UriPublisher``, ``tx.UriPackage`` and ``tx.UriName`` read a ref: its
    canonical versionless URI split at its two ``/``. A URI that isn't
    ``publisher/package/name``, with three non-empty segments and no version on
    its package, is an :class:`ExpressionError`.

    For a host engine that evaluates the three over its own value domain: it
    calls this rather than split a URI itself."""
    return _segments_of("uri_segments", uri)


def _segments_of(op: str, uri: str) -> UriSegments:
    segments = uri.split("/")
    if len(segments) != 3 or any(not s for s in segments) or "@" in segments[1]:
        raise ExpressionError(
            f"{op} requires a reference of the form publisher/package/name, with no version, got {_quoted(uri)}"
        )
    return UriSegments(segments[0], segments[1], segments[2])


def _fold_uri_segment(typ: str, source: Value) -> Value:
    op, index = _URI_SEGMENTS[typ]
    if not isinstance(source, Ref):
        return []
    return _segments_of(op, source.ref)[index]


# ---------------------------------------------------------------------------
# Concat (1.6.0), for a host engine: the kernel leaves ``Concat`` to the host,
# whose binding evaluates each part and hands the values here.
# ---------------------------------------------------------------------------

class ConcatPart(NamedTuple):
    """One part of a ``Concat``, as a host evaluated it: the part's node type, and its value."""

    type: str
    value: Value


def concat(parts: Sequence[ConcatPart]) -> List[Value]:
    """``Concat``'s parts' values, in order, as one list. A list part adds its
    elements, one level, and any other value adds itself. A URI segment of a
    source that isn't a ref has no value, and a part with no value is an
    :class:`ExpressionError`; every other empty list adds nothing, as a
    ``When`` with no ``elseBuild`` does by design."""
    out: List[Value] = []
    for index, (typ, value) in enumerate(parts):
        if typ in _URI_SEGMENTS and isinstance(value, list) and not value:
            raise ExpressionError(
                f"Concat: part {index} ({typ}) has no value: its source isn't a reference. "
                "A part that may be absent must say so: wrap it in a When, or give it a Fallback."
            )
        if isinstance(value, list):
            out.extend(value)
        else:
            out.append(value)
    return out


# ---------------------------------------------------------------------------
# Normalize (1.9.0), for a host engine: the kernel leaves ``Normalize`` to the
# host, whose binding evaluates its source and hands the text here.
# ---------------------------------------------------------------------------

NormalizeKind = Literal["trim-end", "to-upper", "to-lower", "first-char"]
"""The four kinds ``tx.NormalizeKind`` names, by their local names."""

_NORMALIZE_KINDS: FrozenSet[str] = frozenset(("trim-end", "to-upper", "to-lower", "first-char"))

# The code points with Unicode's ``White_Space`` property. Never Python's own
# ``str.rstrip()``, whose whitespace holds U+001C-001F, which aren't White_Space.
_WHITE_SPACE = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000"
)


def normalize(text: str, kind: NormalizeKind) -> str:
    """``Normalize``'s value for ``text``, as every port gives it:

    - ``trim-end`` strips trailing code points with Unicode's ``White_Space`` property;
    - ``to-upper`` and ``to-lower`` are Unicode's full default case mappings,
      with no locale, ``to-lower`` with ``Final_Sigma``, so ``ß`` uppercases to
      ``SS`` and a word-final ``Σ`` lowercases to ``ς``;
    - ``first-char`` is the first code point, or the empty text.

    Text holding a lone surrogate isn't well-formed Unicode and is an
    :class:`ExpressionError`, as is a kind that isn't one of the four. For a
    host engine that evaluates ``Normalize`` over its own value domain: it calls
    this rather than a language's own string functions, which each read a
    character, a case and whitespace their own way."""
    if kind not in _NORMALIZE_KINDS:
        raise ExpressionError(
            f"Normalize: unknown kind {kind!r}, which is one of trim-end, to-upper, to-lower or first-char"
        )
    if not _is_well_formed_unicode(text):
        raise ExpressionError("Normalize requires well-formed Unicode text, and it holds a lone surrogate")
    if kind == "trim-end":
        return text.rstrip(_WHITE_SPACE)
    # Python's own case mappings are Unicode's full defaults with no locale, ``Final_Sigma`` included.
    if kind == "to-upper":
        return text.upper()
    if kind == "to-lower":
        return text.lower()
    return text[:1]


# ---------------------------------------------------------------------------
# Ordered comparisons (unchanged from v1).
# ---------------------------------------------------------------------------

def _identity_of(node: ExprNode, ctx: Any, options: Optional[EvalOptions]) -> str:
    typ = node.get("type")
    if typ == _URI_LITERAL:
        ref = node.get("refTo")
        if not isinstance(ref, str) or not ref:
            raise ExpressionError("UriLiteral is missing refTo")
        return ref
    if options is None or options.resolve_ref is None:
        raise ExpressionError(f"No resolveRef supplied for identity leaf '{typ}'")
    return options.resolve_ref(node, ctx)


def _fold_ordered(
    node: ExprNode, typ: str, ctx: Any, options: Optional[EvalOptions]
) -> Tuple[float, str, str]:
    via = node.get("viaProperty")
    if not isinstance(via, str) or not via:
        raise ExpressionError(f"{typ} is missing viaProperty")
    left = _identity_of(_operand(node, typ, "compareLeft"), ctx, options)
    right = _identity_of(_operand(node, typ, "compareRight"), ctx, options)
    closure = None if options is None or options.closures is None else options.closures.get(via)
    if closure is None:
        raise ExpressionError(f"No closure supplied for ordering property '{via}'")
    if left == right:
        value = _bool(typ == _IS_AT_LEAST)
    else:
        value = _bool(right in (closure.get(left) or []))
    return value, left, right


def _operand(node: ExprNode, typ: str, key: str) -> ExprNode:
    v = node.get(key)
    if not isinstance(v, Mapping):
        raise ExpressionError(f"{typ} is missing operand '{key}'")
    return v


# ---------------------------------------------------------------------------
# The kernel's node classes.
# ---------------------------------------------------------------------------

# Every node class the fold answers itself: its tables, the operators it
# dispatches by name, and its literals.
_KERNEL_NODE_CLASSES: FrozenSet[str] = frozenset((
    *OPERATOR_ARITY,
    *_LIST_FOLDS,
    *_ITERATOR_BODY,
    *_KIND_PREDICATES,
    _NOT, _IS_AT_LEAST, _DOMINATES, _CONTAINS, _IS_SET, _LIST_ITEM_AT, _MATCHES, _NAME_BASED_UUID,
    _EPOCH_MILLISECONDS, _EPOCH_DAYS, _URI_PUBLISHER, _URI_PACKAGE, _URI_NAME,
    _INTEGER_LITERAL, _DECIMAL_LITERAL, _BOOLEAN_LITERAL, _STRING_LITERAL, _URI_LITERAL,
))


def evaluates(type_uri: str) -> bool:
    """True when the kernel folds a node of class ``type_uri`` (a canonical
    versionless URI) itself -- an operator or a literal.

    False for everything :func:`evaluate` hands to the caller's ``resolve``: a
    binding (``tx.VarRef``; the kernel binds only its own iterators' loop
    variables), a graph read (``tx.PropertyRead``), a domain leaf, and any
    expression class only a host engine implements.

    A host that compiles authored expressions checks a tree against this --
    every node either ``evaluates``, or is a leaf the host resolves -- instead
    of probing :func:`evaluate` class by class. Pinned across ports by
    ``expression-surface-vectors.json``."""
    return type_uri in _KERNEL_NODE_CLASSES


# ---------------------------------------------------------------------------
# The fold.
# ---------------------------------------------------------------------------

Frames = List[Tuple[str, Value]]


def _bound_value(frames: Frames, name: str) -> Optional[Value]:
    for n, v in reversed(frames):
        if n == name:
            return v
    return None


def evaluate(
    node: ExprNode,
    ctx: Any,
    resolve: Resolve,
    options: Optional[EvalOptions] = None,
) -> Value:
    """Evaluate an expression tree to a value."""
    return _go(node, ctx, resolve, options, [])


def _source_list(
    node: ExprNode, typ: str, ctx: Any, resolve: Resolve,
    options: Optional[EvalOptions], frames: Frames,
) -> List[Value]:
    v = _go(_operand(node, typ, "source"), ctx, resolve, options, frames)
    return v if isinstance(v, list) else [v]


def _go(
    node: ExprNode, ctx: Any, resolve: Resolve,
    options: Optional[EvalOptions], frames: Frames,
) -> Value:
    typ = node.get("type")
    if not isinstance(typ, str):
        raise ExpressionError("Expression node has no 'type'")

    arity = OPERATOR_ARITY.get(typ)
    if arity is not None:
        kind = arity[0]
        if kind == "unary":
            x = _go(_operand(node, typ, arity[1]), ctx, resolve, options, frames)
            return UNARY[typ](_require_num(x, typ))
        if kind == "binary":
            a = _go(_operand(node, typ, arity[1]), ctx, resolve, options, frames)
            b = _go(_operand(node, typ, arity[2]), ctx, resolve, options, frames)
            if typ == f"{TX}/Equals":
                return _bool(_values_equal(a, b))
            if typ == _STARTS_WITH:
                return _bool(_starts_with_value(a, b))
            order = BINARY_ORDER.get(typ)
            if order is not None:
                # Predicate: non-numeric operands fail CLOSED.
                if not _is_number(a) or not _is_number(b):
                    return 0.0
                return order(float(a), float(b))
            # Arithmetic: computation — fail LOUD on non-numbers.
            return BINARY_ARITH[typ](_require_num(a, typ), _require_num(b, typ))
        if kind == "nary":
            items = node.get(arity[1])
            if not isinstance(items, list):
                raise ExpressionError(f"{typ} expects an '{arity[1]}' list")
            is_and = typ == f"{TX}/And"
            # Short-circuit; empty And vacuously true, empty Or false.
            for item in items:
                v = _truthy(_require_num(_go(item, ctx, resolve, options, frames), typ))
                if is_and and not v:
                    return 0.0
                if not is_and and v:
                    return 1.0
            return _bool(is_and)
        # ternary — only Clip today.
        v = _require_num(_go(_operand(node, typ, arity[1]), ctx, resolve, options, frames), typ)
        lo = _require_num(_go(_operand(node, typ, arity[2]), ctx, resolve, options, frames), typ)
        hi = _require_num(_go(_operand(node, typ, arity[3]), ctx, resolve, options, frames), typ)
        return min(max(v, lo), hi)

    if typ == _NOT:
        x = _go(_operand(node, typ, "operand"), ctx, resolve, options, frames)
        return _bool(not _truthy(_require_num(x, typ)))

    if typ in (_IS_AT_LEAST, _DOMINATES):
        value, _, _ = _fold_ordered(node, typ, ctx, options)
        return value

    if typ in _LIST_FOLDS:
        return _list_fold(typ, _source_list(node, typ, ctx, resolve, options, frames), node)

    body_key = _ITERATOR_BODY.get(typ)
    if body_key is not None:
        loop_var = node.get("loopVar")
        if not isinstance(loop_var, str) or not loop_var:
            raise ExpressionError(f"{typ} is missing loopVar")
        items = _source_list(node, typ, ctx, resolve, options, frames)
        body = _operand(node, typ, body_key)
        out: List[Value] = []
        for el in items:
            frames.append((loop_var, el))
            try:
                v = _go(body, ctx, resolve, options, frames)
            finally:
                frames.pop()
            if typ == f"{TX}/Filter":
                if _truthy(_require_num(v, "Filter predicate")):
                    out.append(el)
            elif typ == f"{TX}/ForEach":
                # Flatten one level; an empty list contributes nothing —
                # the absence rule doing the reference engine's skip.
                if isinstance(v, list):
                    out.extend(v)
                else:
                    out.append(v)
            else:
                out.append(v)
        return out

    if typ == _CONTAINS:
        hay = _go(_operand(node, typ, "haystack"), ctx, resolve, options, frames)
        needle = _go(_operand(node, typ, "needle"), ctx, resolve, options, frames)
        items = hay if isinstance(hay, list) else [hay]
        return _bool(any(_values_equal(el, needle) for el in items))

    if typ == _IS_SET:
        return _bool(_is_set(_go(_operand(node, typ, "checkExpr"), ctx, resolve, options, frames)))

    if typ == _LIST_ITEM_AT:
        items = _source_list(node, typ, ctx, resolve, options, frames)
        idx = _go(_operand(node, typ, "itemIndex"), ctx, resolve, options, frames)
        if not _is_number(idx) or not math.isfinite(idx) or float(idx) != int(idx) or idx < 0:
            raise ExpressionError("ListItemAt itemIndex must be a non-negative integer")
        i = int(idx)
        # Past the end is ABSENCE (the empty list); guard with IsSet.
        return items[i] if i < len(items) else []

    if typ == _MATCHES:
        src = _go(_operand(node, typ, "matchSource"), ctx, resolve, options, frames)
        if not isinstance(src, str):
            raise ExpressionError(f"Matches requires a string matchSource, got {_kind(src)}")
        pattern = node.get("pattern")
        if not isinstance(pattern, str):
            raise ExpressionError("Matches is missing pattern")
        return _bool(_matches_pattern(src, pattern))

    if typ == _NAME_BASED_UUID:
        namespace = _go(_operand(node, typ, "uuidNamespace"), ctx, resolve, options, frames)
        name = _go(_operand(node, typ, "uuidName"), ctx, resolve, options, frames)
        return _fold_name_based_uuid(node, namespace, name)

    if typ in (_EPOCH_MILLISECONDS, _EPOCH_DAYS):
        return _fold_epoch_count(typ, _go(_operand(node, typ, "temporalSource"), ctx, resolve, options, frames))

    segment_operand = _URI_SEGMENT_OPERAND.get(typ)
    if segment_operand is not None:
        return _fold_uri_segment(typ, _go(_operand(node, typ, segment_operand), ctx, resolve, options, frames))

    kind_pred = _KIND_PREDICATES.get(typ)
    if kind_pred is not None:
        return _bool(kind_pred(_go(_operand(node, typ, "kindCheck"), ctx, resolve, options, frames)))

    lit = _literal_value(node, typ)
    if lit is not None:
        return lit

    # A VarRef naming a lexically-enclosing loopVar is the kernel's own bound
    # variable — the ONLY leaf the kernel answers. Everything else is the
    # caller's; recursion from inside `resolve` re-enters WITHOUT frames.
    if typ == f"{TX}/VarRef":
        name = node.get("varName")
        if isinstance(name, str):
            bound = _bound_value(frames, name)
            if bound is not None:
                return bound

    return resolve(node, ctx, lambda n, c: _go(n, c, resolve, options, frames))


# ---------------------------------------------------------------------------
# explain — the verdict tree.
# ---------------------------------------------------------------------------

class TraceNode:
    """One node of an evaluation trace. A runtime return shape, not an
    ontology class. Short-circuited operands are absent from ``children``;
    an iterating operator's children are its source trace followed by one
    body trace per visited element."""

    __slots__ = ("type", "value", "children", "left_ref", "right_ref")

    def __init__(
        self,
        type_: str,
        value: Value,
        children: Optional[List["TraceNode"]] = None,
        left_ref: Optional[str] = None,
        right_ref: Optional[str] = None,
    ) -> None:
        self.type = type_
        self.value = value
        self.children = children or []
        self.left_ref = left_ref
        self.right_ref = right_ref


def explain(
    node: ExprNode,
    ctx: Any,
    resolve: Resolve,
    options: Optional[EvalOptions] = None,
) -> TraceNode:
    """Evaluate and return the verdict tree. The root's value is exactly what
    :func:`evaluate` returns for the same inputs; the conformance suite runs
    every vector through both and requires agreement."""
    return _trace(node, ctx, resolve, options, [])


def _trace(
    node: ExprNode, ctx: Any, resolve: Resolve,
    options: Optional[EvalOptions], frames: Frames,
) -> TraceNode:
    typ = node.get("type")
    if not isinstance(typ, str):
        raise ExpressionError("Expression node has no 'type'")

    arity = OPERATOR_ARITY.get(typ)
    if arity is not None:
        kind = arity[0]
        if kind == "unary":
            x = _trace(_operand(node, typ, arity[1]), ctx, resolve, options, frames)
            return TraceNode(typ, UNARY[typ](_require_num(x.value, typ)), [x])
        if kind == "binary":
            a = _trace(_operand(node, typ, arity[1]), ctx, resolve, options, frames)
            b = _trace(_operand(node, typ, arity[2]), ctx, resolve, options, frames)
            if typ == f"{TX}/Equals":
                value: Value = _bool(_values_equal(a.value, b.value))
            elif typ == _STARTS_WITH:
                value = _bool(_starts_with_value(a.value, b.value))
            else:
                order = BINARY_ORDER.get(typ)
                if order is not None:
                    if not _is_number(a.value) or not _is_number(b.value):
                        value = 0.0
                    else:
                        value = order(float(a.value), float(b.value))
                else:
                    value = BINARY_ARITH[typ](
                        _require_num(a.value, typ), _require_num(b.value, typ)
                    )
            return TraceNode(typ, value, [a, b])
        if kind == "nary":
            items = node.get(arity[1])
            if not isinstance(items, list):
                raise ExpressionError(f"{typ} expects an '{arity[1]}' list")
            is_and = typ == f"{TX}/And"
            children: List[TraceNode] = []
            for item in items:
                child = _trace(item, ctx, resolve, options, frames)
                children.append(child)
                v = _truthy(_require_num(child.value, typ))
                # Same short-circuit as evaluate: later operands never run
                # and never appear in the trace.
                if is_and and not v:
                    return TraceNode(typ, 0.0, children)
                if not is_and and v:
                    return TraceNode(typ, 1.0, children)
            return TraceNode(typ, _bool(is_and), children)
        tv = _trace(_operand(node, typ, arity[1]), ctx, resolve, options, frames)
        tlo = _trace(_operand(node, typ, arity[2]), ctx, resolve, options, frames)
        thi = _trace(_operand(node, typ, arity[3]), ctx, resolve, options, frames)
        v = _require_num(tv.value, typ)
        lo = _require_num(tlo.value, typ)
        hi = _require_num(thi.value, typ)
        return TraceNode(typ, min(max(v, lo), hi), [tv, tlo, thi])

    if typ == _NOT:
        x = _trace(_operand(node, typ, "operand"), ctx, resolve, options, frames)
        return TraceNode(typ, _bool(not _truthy(_require_num(x.value, typ))), [x])

    if typ in (_IS_AT_LEAST, _DOMINATES):
        value, left, right = _fold_ordered(node, typ, ctx, options)
        return TraceNode(typ, value, [], left, right)

    if typ in _LIST_FOLDS:
        src = _trace(_operand(node, typ, "source"), ctx, resolve, options, frames)
        items = src.value if isinstance(src.value, list) else [src.value]
        return TraceNode(typ, _list_fold(typ, items, node), [src])

    body_key = _ITERATOR_BODY.get(typ)
    if body_key is not None:
        loop_var = node.get("loopVar")
        if not isinstance(loop_var, str) or not loop_var:
            raise ExpressionError(f"{typ} is missing loopVar")
        src = _trace(_operand(node, typ, "source"), ctx, resolve, options, frames)
        items = src.value if isinstance(src.value, list) else [src.value]
        body = _operand(node, typ, body_key)
        children = [src]
        out: List[Value] = []
        for el in items:
            frames.append((loop_var, el))
            try:
                bt = _trace(body, ctx, resolve, options, frames)
            finally:
                frames.pop()
            children.append(bt)
            v = bt.value
            if typ == f"{TX}/Filter":
                if _truthy(_require_num(v, "Filter predicate")):
                    out.append(el)
            elif typ == f"{TX}/ForEach":
                if isinstance(v, list):
                    out.extend(v)
                else:
                    out.append(v)
            else:
                out.append(v)
        return TraceNode(typ, out, children)

    if typ == _CONTAINS:
        hay = _trace(_operand(node, typ, "haystack"), ctx, resolve, options, frames)
        needle = _trace(_operand(node, typ, "needle"), ctx, resolve, options, frames)
        items = hay.value if isinstance(hay.value, list) else [hay.value]
        v = _bool(any(_values_equal(el, needle.value) for el in items))
        return TraceNode(typ, v, [hay, needle])

    if typ == _IS_SET:
        x = _trace(_operand(node, typ, "checkExpr"), ctx, resolve, options, frames)
        return TraceNode(typ, _bool(_is_set(x.value)), [x])

    if typ == _LIST_ITEM_AT:
        src = _trace(_operand(node, typ, "source"), ctx, resolve, options, frames)
        idx = _trace(_operand(node, typ, "itemIndex"), ctx, resolve, options, frames)
        items = src.value if isinstance(src.value, list) else [src.value]
        iv = idx.value
        if not _is_number(iv) or not math.isfinite(iv) or float(iv) != int(iv) or iv < 0:
            raise ExpressionError("ListItemAt itemIndex must be a non-negative integer")
        i = int(iv)
        value = items[i] if i < len(items) else []
        return TraceNode(typ, value, [src, idx])

    if typ == _MATCHES:
        src = _trace(_operand(node, typ, "matchSource"), ctx, resolve, options, frames)
        if not isinstance(src.value, str):
            raise ExpressionError(f"Matches requires a string matchSource, got {_kind(src.value)}")
        pattern = node.get("pattern")
        if not isinstance(pattern, str):
            raise ExpressionError("Matches is missing pattern")
        return TraceNode(typ, _bool(_matches_pattern(src.value, pattern)), [src])

    if typ == _NAME_BASED_UUID:
        namespace = _trace(_operand(node, typ, "uuidNamespace"), ctx, resolve, options, frames)
        name = _trace(_operand(node, typ, "uuidName"), ctx, resolve, options, frames)
        return TraceNode(typ, _fold_name_based_uuid(node, namespace.value, name.value), [namespace, name])

    if typ in (_EPOCH_MILLISECONDS, _EPOCH_DAYS):
        source = _trace(_operand(node, typ, "temporalSource"), ctx, resolve, options, frames)
        return TraceNode(typ, _fold_epoch_count(typ, source.value), [source])

    segment_operand = _URI_SEGMENT_OPERAND.get(typ)
    if segment_operand is not None:
        source = _trace(_operand(node, typ, segment_operand), ctx, resolve, options, frames)
        return TraceNode(typ, _fold_uri_segment(typ, source.value), [source])

    kind_pred = _KIND_PREDICATES.get(typ)
    if kind_pred is not None:
        x = _trace(_operand(node, typ, "kindCheck"), ctx, resolve, options, frames)
        return TraceNode(typ, _bool(kind_pred(x.value)), [x])

    lit = _literal_value(node, typ)
    if lit is not None:
        return TraceNode(typ, lit)

    if typ == f"{TX}/VarRef":
        name = node.get("varName")
        if isinstance(name, str):
            bound = _bound_value(frames, name)
            if bound is not None:
                return TraceNode(typ, bound)

    value = resolve(node, ctx, lambda n, c: _go(n, c, resolve, options, frames))
    return TraceNode(typ, value)


# ---------------------------------------------------------------------------
# align — the trace↔expression walk (runtime#26). A trace carries verdicts,
# not labels, and it does not mirror the expression node-for-node: its shape
# follows the operator's DISPATCH GROUP (README, "The trace↔expression
# contract"). Every consumer that wants to label a verdict — "which property was
# read, on which element" — must walk both trees under that contract; this is
# that walk, once per port, pinned by vectors/expression-alignment-vectors.json
# so all seven agree. It PAIRS; it never renders. A trace that does not fit the
# expression is an error, never a best-effort pairing that would label the wrong
# node.
# ---------------------------------------------------------------------------

_ORDERED_COMPARISON = {_IS_AT_LEAST, _DOMINATES}

# Trace-child order for the direct and list operators — the order ``explain``
# visits them. Data operands (Join's separator, Matches' pattern, NameBasedUuid's
# uuidFormat) are not children.
_DIRECT_CHILDREN: Dict[str, Tuple[str, ...]] = {
    _NOT: ("operand",),
    _LIST_ITEM_AT: ("source", "itemIndex"),
    _CONTAINS: ("haystack", "needle"),
    _IS_SET: ("checkExpr",),
    _MATCHES: ("matchSource",),
    _NAME_BASED_UUID: ("uuidNamespace", "uuidName"),
    _EPOCH_MILLISECONDS: ("temporalSource",),
    _EPOCH_DAYS: ("temporalSource",),
    _URI_PUBLISHER: ("uriPublisherOf",),
    _URI_PACKAGE: ("uriPackageOf",),
    _URI_NAME: ("uriNameOf",),
    f"{TX}/Count": ("source",),
    f"{TX}/Sum": ("source",),
    f"{TX}/Min": ("source",),
    f"{TX}/Max": ("source",),
    f"{TX}/Average": ("source",),
    f"{TX}/Median": ("source",),
    f"{TX}/Join": ("source",),
    f"{TX}/Reverse": ("source",),
    f"{TX}/IsString": ("kindCheck",),
    f"{TX}/IsNumber": ("kindCheck",),
    f"{TX}/IsReference": ("kindCheck",),
    f"{TX}/IsList": ("kindCheck",),
}


class AlignedNode:
    """One node of the expression paired with its verdict. ``operand`` is the
    key on the PARENT expression through which the node was reached (None at
    the root); ``index`` the position within a list operand or the element
    index of an iterating body; ``element`` ``{"loopVar", "value"}`` for an
    iterating body — element ``index`` of the source value coerced to a list."""

    __slots__ = ("expr", "trace", "operand", "index", "element", "children")

    def __init__(self, expr: ExprNode, trace: TraceNode, operand: Optional[str], index: Optional[int],
                 element: Optional[Dict[str, Any]]) -> None:
        self.expr = expr
        self.trace = trace
        self.operand = operand
        self.index = index
        self.element = element
        self.children: List["AlignedNode"] = []


def align(expr: ExprNode, trace: TraceNode) -> AlignedNode:
    """Pair an expression with the trace :func:`explain` produced for it."""
    return _align(expr, trace, None, None, None)


def _align(expr: ExprNode, trace: TraceNode, operand_key: Optional[str], index: Optional[int],
           element: Optional[Dict[str, Any]]) -> AlignedNode:
    typ = expr.get("type")
    if operand_key is None:
        where = "at the root"
    else:
        where = f"at operand '{operand_key}'" + ("" if index is None else f"[{index}]")
    if typ != trace.type:
        raise ExpressionError(f"align: expression node {typ} does not match trace node {trace.type} {where}")
    node = AlignedNode(expr, trace, operand_key, index, element)

    # IteratingExpression: [source, body×N], N = |source value coerced to a list|.
    body = _ITERATOR_BODY.get(typ)
    if body is not None:
        if len(trace.children) < 1:
            raise ExpressionError(f"align: {typ} trace has no source child {where}")
        node.children.append(_align(_operand(expr, typ, "source"), trace.children[0], "source", None, None))
        src = trace.children[0].value
        elements = src if isinstance(src, list) else [src]
        if len(trace.children) != 1 + len(elements):
            raise ExpressionError(
                f"align: {typ} trace has {len(trace.children) - 1} body traces for {len(elements)} source elements {where}")
        loop_var = expr.get("loopVar")
        loop_var = loop_var if isinstance(loop_var, str) else ""
        body_node = _operand(expr, typ, body)
        for k, elv in enumerate(elements):
            node.children.append(_align(body_node, trace.children[k + 1], body, k, {"loopVar": loop_var, "value": elv}))
        return node

    arity = OPERATOR_ARITY.get(typ)
    # BooleanLogic: a PREFIX of `operands` — the tail was never evaluated.
    if arity is not None and arity[0] == "nary":
        operands = expr.get(arity[1])
        if not isinstance(operands, list):
            raise ExpressionError(f"align: {typ} is missing list operand '{arity[1]}'")
        if len(trace.children) > len(operands):
            raise ExpressionError(
                f"align: {typ} trace has {len(trace.children)} children for {len(operands)} operands {where}")
        for i, child in enumerate(trace.children):
            node.children.append(_align(operands[i], child, arity[1], i, None))
        return node
    # OrderedComparison: nothing beneath is traced.
    if typ in _ORDERED_COMPARISON:
        if trace.children:
            raise ExpressionError(f"align: {typ} trace must have no children {where}")
        return node
    # Everything else with operands: positional, in the group's operand order.
    keys = arity[1:] if arity is not None else _DIRECT_CHILDREN.get(typ)
    if keys is not None:
        if len(trace.children) != len(keys):
            raise ExpressionError(
                f"align: {typ} trace has {len(trace.children)} children, expected {len(keys)} {where}")
        for i, key in enumerate(keys):
            node.children.append(_align(_operand(expr, typ, key), trace.children[i], key, None, None))
        return node
    # A leaf — literal, binding, caller leaf: the trace carries its value and nothing beneath.
    if trace.children:
        raise ExpressionError(f"align: {typ} is a leaf but its trace has children {where}")
    return node
