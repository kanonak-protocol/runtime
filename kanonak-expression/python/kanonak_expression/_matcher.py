"""The pattern language of ``Matches``, compiled here rather than by ``re``, so that every port reads a pattern the same
way and tests it in time proportional to the text's length times the pattern's steps.

A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps every
step it could be at, and moves them all on by one character at a time, so it never goes back over the text."""
from __future__ import annotations

from bisect import bisect_left
from functools import lru_cache
from typing import Callable, Dict, List, NamedTuple, NoReturn, Optional, Sequence, Tuple, Union

from ._folding import FOLDING

MAX_STEPS = 10_000
"""A pattern's steps once its counts are written out: ``a{3}`` is three. A larger one is refused."""

_DIGITS = "0-9"
_WORD = "0-9A-Za-z_"
_SPACE = " \t\n\r\f\v"
_SHORTHANDS = {"d": _DIGITS, "w": _WORD, "s": _SPACE}
_CONTROLS = {"n": "\n", "r": "\r", "t": "\t", "f": "\f", "v": "\v"}
_PUNCTUATION = frozenset(".*+?()[]{}|^$\\/")
_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")
_WORD_CHARACTERS = frozenset("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz")


class _Take(NamedTuple):
    lows: Tuple[str, ...]
    highs: Tuple[str, ...]
    negated: bool

    def holds(self, c: str) -> bool:
        at = bisect_left(self.highs, c)
        return at < len(self.highs) and self.lows[at] <= c


class _Assert(NamedTuple):
    assertion: str


class _OrSkip(NamedTuple):
    distance: int


class _Skip(NamedTuple):
    distance: int


_Step = Union[_Take, _Assert, _OrSkip, _Skip]


class _Member(NamedTuple):
    """One character of a class as written: a bare ``-`` may make a range, and a first ``]`` or a ``\\-`` may not start
    one."""

    character: str
    role: str


def _members(written: str) -> List[_Member]:
    return [_Member(c, "dash" if c == "-" else "plain") for c in written]


def _one(c: str) -> _Take:
    return _Take((c,), (c,), False)


class _Compiler:
    def __init__(self, pattern: str, refuse: Callable[[str], NoReturn]) -> None:
        self._characters = pattern
        self._refuse = refuse
        self._at = 0
        self._flags = ""
        self._class_held_bracket = False

    def compile(self) -> Tuple[List[_Step], bool]:
        self._read_flags()
        return self._read_alternatives(), "i" in self._flags

    def _next(self) -> Optional[str]:
        return self._characters[self._at] if self._at < len(self._characters) else None

    def _take(self, character: str) -> bool:
        if self._next() != character:
            return False
        self._at += 1
        return True

    def _read_flags(self) -> None:
        if not self._characters.startswith("(?"):
            return
        end = 2
        while self._characters[end : end + 1] in ("i", "m", "s"):
            end += 1
        if end == 2 or self._characters[end : end + 1] != ")":
            return
        self._flags = self._characters[2:end]
        if len(set(self._flags)) != len(self._flags):
            self._refuse(f"repeated flag in prefix (?{self._flags})")
        self._at = end + 1

    def _read_alternatives(self) -> List[_Step]:
        """Reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep."""
        open_groups: List[Tuple[List[List[_Step]], List[_Step]]] = []
        alternatives: List[List[_Step]] = []
        sequence: List[_Step] = []
        last: Optional[List[_Step]] = None
        repeated = False
        while True:
            c = self._next()
            if c is not None and c in "*+?{":
                least, most = self._read_count()
                if last is None:
                    self._refuse("nothing to repeat")
                if repeated and c in "+{":
                    self._refuse(f"'{c}' after a quantifier")
                last = self._repeat(last, least, most)
                repeated = True
                continue
            if last is not None:
                sequence = self._joined(sequence, last) if sequence else last
            last = None
            repeated = False
            if c is None:
                break
            if self._take("("):
                if self._take("?") and not self._take(":"):
                    self._refuse(f"group construct (?{self._next() or ''}")
                open_groups.append((alternatives, sequence))
                alternatives, sequence = [], []
            elif self._take("|"):
                alternatives.append(sequence)
                sequence = []
            elif self._take(")"):
                if not open_groups:
                    self._refuse("')' without a '('")
                last = self._either([*alternatives, sequence])
                alternatives, sequence = open_groups.pop()
            else:
                last = [self._read_one()]
        if open_groups:
            self._refuse("'(' without a ')'")
        return self._either([*alternatives, sequence])

    def _bounded(self, steps: int) -> None:
        if steps > MAX_STEPS:
            self._refuse(f"more than {MAX_STEPS} steps once its counts are written out")

    def _joined(self, first: List[_Step], second: List[_Step]) -> List[_Step]:
        self._bounded(len(first) + len(second))
        return first + second

    def _either(self, alternatives: List[List[_Step]]) -> List[_Step]:
        size = sum(len(steps) + 2 for steps in alternatives) - 2
        self._bounded(size)
        result: List[_Step] = []
        for steps in alternatives[:-1]:
            result.append(_OrSkip(len(steps) + 2))
            result += steps
            result.append(_Skip(size - len(result)))
        return result + alternatives[-1]

    def _repeat(self, steps: List[_Step], least: int, most: Optional[int]) -> List[_Step]:
        optional = len(steps) + 2 if most is None else (most - least) * (len(steps) + 1)
        self._bounded(least * len(steps) + optional)
        result = steps * least if steps else []
        if most is None:
            return [*result, _OrSkip(len(steps) + 2), *steps, _Skip(-(len(steps) + 1))]
        for left in range(most - least, 0, -1):
            result.append(_OrSkip(left * (len(steps) + 1)))
            result += steps
        return result

    def _read_count(self) -> Tuple[int, Optional[int]]:
        """A quantifier's bounds. A lazy one's ``?`` changes which match is found, never whether there is one."""
        bounds: Tuple[int, Optional[int]]
        if self._take("*"):
            bounds = (0, None)
        elif self._take("+"):
            bounds = (1, None)
        elif self._take("?"):
            bounds = (0, 1)
        else:
            bounds = self._read_braces()
        self._take("?")
        return bounds

    def _read_braces(self) -> Tuple[int, Optional[int]]:
        bare = "bare '{' that is not a quantifier (write \\{)"
        self._take("{")
        least = self._read_number()
        if least is None:
            self._refuse(bare)
        most = self._read_number() if self._take(",") else least
        if not self._take("}"):
            self._refuse(bare)
        if most is not None and most < least:
            self._refuse("a count whose most is under its least")
        return least, most

    def _read_number(self) -> Optional[int]:
        start = self._at
        while "0" <= (self._next() or "") <= "9":
            self._at += 1
        digits = self._characters[start : self._at]
        if len(digits) > 1 and digits[0] == "0":
            self._refuse("a count that starts with 0")
        if not digits:
            return None
        return 1_000_000_000 if len(digits) > 9 else int(digits)

    def _read_one(self) -> _Step:
        c = self._characters[self._at]
        self._at += 1
        lines = "m" in self._flags
        if c == "^":
            return _Assert("line start" if lines else "start")
        if c == "$":
            return _Assert("line end" if lines else "end")
        if c == ".":
            return _Take((), (), True) if "s" in self._flags else _one("\n")._replace(negated=True)
        if c == "[":
            return self._read_class()
        if c == "\\":
            return self._read_escape()
        if c == "]" and self._class_held_bracket:
            self._refuse("']' after a character class that holds '[' (write \\[ and \\])")
        return _one(c)

    def _read_escape(self) -> _Step:
        c = self._next()
        if c is not None and c in "bB":
            self._at += 1
            return _Assert("boundary" if c == "b" else "not boundary")
        if c == "-":
            self._refuse("\\- outside a character class")
        if c is not None and c in "dwsDWS":
            self._at += 1
            return self._class(_members(_SHORTHANDS[c.lower()]), c.isupper())
        return _one(self._read_escaped())

    def _read_escaped(self) -> str:
        """The character an escape stands for, after its backslash: a control, ``\\xHH``, or punctuation."""
        c = self._next()
        if c is None:
            self._refuse("trailing backslash")
        self._at += 1
        if c in _CONTROLS:
            return _CONTROLS[c]
        if c == "x":
            digits = self._characters[self._at : self._at + 2]
            if len(digits) != 2 or not _HEX_DIGITS.issuperset(digits):
                self._refuse("\\x escape must be \\xHH")
            self._at += 2
            return chr(int(digits, 16))
        if c not in _PUNCTUATION:
            self._refuse(f"escape \\{c}")
        return c

    def _read_class(self) -> _Step:
        negated = self._take("^")
        start = self._at
        written: List[_Member] = []
        holds_bracket = False
        while self._next() != "]" or self._at == start:
            c = self._next()
            if c is None:
                self._refuse("unterminated character class")
            self._at += 1
            if c == "\\":
                written += self._read_class_escape()
                continue
            if c in "&-~" and self._next() == c:
                self._refuse(f"{c}{c} inside a character class")
            if c == "[" and self._next() == ":":
                self._refuse("POSIX class [[:…:]]")
            holds_bracket = holds_bracket or c == "["
            written.append(_Member(c, "dash" if c == "-" else "never first" if c == "]" else "plain"))
        if holds_bracket and self._characters[start] == "]":
            self._refuse("a character class that starts with ']' and holds '['")
        self._class_held_bracket = self._class_held_bracket or holds_bracket
        self._at += 1
        return self._class(written, negated)

    def _read_class_escape(self) -> List[_Member]:
        c = self._next()
        if c is not None and c in _SHORTHANDS:
            self._at += 1
            return _members(_SHORTHANDS[c])
        if self._take("-"):
            return [_Member("-", "never first")]
        return [_Member(self._read_escaped(), "plain")]

    def _class(self, written: Sequence[_Member], negated: bool) -> _Take:
        ranges: List[Tuple[str, str]] = []
        i = 0
        while i < len(written):
            low, role = written[i]
            if i + 2 < len(written) and written[i + 1].role == "dash":
                if role == "never first":
                    self._refuse("a character range that starts with a first ']' or with \\-")
                i += 2
            high = written[i].character
            if high < low:
                self._refuse("a character range out of order")
            ranges.append((low, high))
            i += 1
        merged: List[Tuple[str, str]] = []
        for low, high in sorted(ranges):
            if merged and low <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], high))
            else:
                merged.append((low, high))
        return _Take(tuple(low for low, _ in merged), tuple(high for _, high in merged), negated)


@lru_cache(maxsize=None)
def _cases() -> Dict[str, List[str]]:
    """Every character's letters of the other cases, itself among them, by Unicode's simple case folding."""
    cases: Dict[str, List[str]] = {}
    for first, count, step, distance in FOLDING:
        for letter in range(first, first + count * step, step):
            folded = chr(letter - distance)
            same = cases.setdefault(folded, [folded])
            same.append(chr(letter))
            cases[chr(letter)] = same
    return cases


def _is_true(assertion: str, text: str, at: int) -> bool:
    if assertion == "start":
        return at == 0
    if assertion == "end":
        return at == len(text)
    if assertion == "line start":
        return at == 0 or text[at - 1] == "\n"
    if assertion == "line end":
        return at == len(text) or text[at] == "\n"
    before = at > 0 and text[at - 1] in _WORD_CHARACTERS
    after = at < len(text) and text[at] in _WORD_CHARACTERS
    return (before != after) == (assertion == "boundary")


def compile_pattern(pattern: str, refuse: Callable[[str], NoReturn]) -> Callable[[str], bool]:
    """Compiles a pattern to its test, or calls ``refuse`` with what puts it outside the subset."""
    steps, ignores_case = _Compiler(pattern, refuse).compile()
    end = len(steps)

    def takes(step: _Take, c: str) -> bool:
        letters = _cases().get(c, (c,)) if ignores_case else (c,)
        return any(step.holds(letter) for letter in letters) != step.negated

    def test(text: str) -> bool:
        reached_at = [-1] * (end + 1)

        def reach(start: int, at: int, into: List[int]) -> bool:
            """Adds each step that takes a character and is reached from ``start``; true where the pattern's end is."""
            pending = [start]
            while pending:
                i = pending.pop()
                if reached_at[i] == at:
                    continue
                reached_at[i] = at
                if i == end:
                    return True
                step = steps[i]
                if isinstance(step, _Take):
                    into.append(i)
                elif isinstance(step, _Skip):
                    pending.append(i + step.distance)
                elif isinstance(step, _OrSkip):
                    pending += (i + step.distance, i + 1)
                elif _is_true(step.assertion, text, at):
                    pending.append(i + 1)
            return False

        current: List[int] = []
        for at, c in enumerate(text):
            if reach(0, at, current):
                return True
            following: List[int] = []
            for i in current:
                if takes(steps[i], c) and reach(i + 1, at + 1, following):
                    return True
            current = following
        return reach(0, len(text), current)

    return test
