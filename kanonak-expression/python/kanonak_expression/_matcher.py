"""The pattern language of ``Matches``, compiled here rather than by ``re``, so that every port reads a pattern the same
way and tests it in time proportional to the text's length times the pattern's steps.

A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps every
step it could be at, and moves them all on by one character at a time, so it never goes back over the text. Where a set
of steps leads is kept, so that the same characters again cost one look-up each."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from functools import lru_cache
from typing import Callable, Dict, List, NamedTuple, NoReturn, Optional, Sequence, Set, Tuple, Union

from ._folding import FOLDING

MAX_STEPS = 10_000
"""A pattern's steps once its counts are written out: ``a{3}`` is three. A larger one is refused."""

_MAX_LENGTH = 10_000
"""A pattern's own length, which bounds the work of compiling it. A longer one is refused."""

_MAX_KEPT = 100_000
"""How much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts afresh."""

_DIGITS = "0-9"
_WORD = "0-9A-Za-z_"
_SPACE = " \t\n\r\f\v"
_SHORTHANDS = {"d": _DIGITS, "w": _WORD, "s": _SPACE}
_CONTROLS = {"n": "\n", "r": "\r", "t": "\t", "f": "\f", "v": "\v"}
_PUNCTUATION = frozenset(".*+?()[]{}|^$\\/")
_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")
_Range = Tuple[str, str]
_LINE_FEED: List[_Range] = [("\n", "\n")]
_WORD_RANGES: List[_Range] = [("0", "9"), ("A", "Z"), ("_", "_"), ("a", "z")]
_WORD_CHARACTERS = frozenset(chr(c) for low, high in _WORD_RANGES for c in range(ord(low), ord(high) + 1))


class _Take(NamedTuple):
    lows: Tuple[str, ...]
    highs: Tuple[str, ...]
    negated: bool

    def holds(self, c: str) -> bool:
        at = bisect_left(self.highs, c)
        return at < len(self.highs) and self.lows[at] <= c

    def takes(self, c: str) -> bool:
        return self.holds(c) != self.negated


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


class _Whole(NamedTuple):
    """A whole text of one repeated character, such as a length limit, ``^.{0,4000}$``: its count has no limit."""

    step: _Take
    least: int
    most: Optional[int]

    def matches(self, text: str) -> bool:
        if len(text) < self.least or self.most is not None and len(text) > self.most:
            return False
        return all(self.step.takes(c) for c in set(text))


class _Compiler:
    def __init__(self, pattern: str, refuse: Callable[[str], NoReturn]) -> None:
        self._characters = pattern
        self._refuse = refuse
        self._at = 0
        self._flags = ""
        self._class_held_bracket = False
        self.edges: Set[int] = {0}
        """Where one of the pattern's ranges starts, or the character after one ends."""

    def compile(self) -> Union[_Whole, List[_Step]]:
        if len(self._characters) > _MAX_LENGTH:
            self._refuse(f"more than {_MAX_LENGTH} characters")
        self._read_flags()
        self._add_edges(_LINE_FEED)
        self._add_edges(_WORD_RANGES)
        return self._read_whole() or self._read_alternatives()

    def _read_whole(self) -> Optional[_Whole]:
        start = self._at
        if "m" not in self._flags and self._take("^") and self._next() not in (None, *"*+?{(|)"):
            step = self._read_one()
            if isinstance(step, _Take) and self._next() in ("*", "+", "?", "{"):
                least, most = self._read_count()
                if self._take("$") and self._next() is None:
                    return _Whole(step, least, most)
        self._at = start
        self._class_held_bracket = False
        return None

    def _add_edges(self, ranges: Sequence[_Range]) -> None:
        for low, high in ranges:
            self.edges |= {ord(low), ord(high) + 1}

    def _take_of(self, ranges: Sequence[_Range], negated: bool = False) -> _Take:
        merged = _merged(_in_every_case(ranges) if "i" in self._flags else ranges)
        self._add_edges(merged)
        return _Take(tuple(low for low, _ in merged), tuple(high for _, high in merged), negated)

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
        if len(alternatives) == 1:
            return alternatives[0]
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
            return self._take_of(() if "s" in self._flags else _LINE_FEED, True)
        if c == "[":
            return self._read_class()
        if c == "\\":
            return self._read_escape()
        if c == "]" and self._class_held_bracket:
            self._refuse("']' after a character class that holds '[' (write \\[ and \\])")
        return self._take_of([(c, c)])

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
        escaped = self._read_escaped()
        return self._take_of([(escaped, escaped)])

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
        ranges: List[_Range] = []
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
        return self._take_of(ranges, negated)


def _merged(ranges: Sequence[_Range]) -> List[_Range]:
    merged: List[_Range] = []
    for low, high in sorted(ranges):
        if merged and low <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], high))
        else:
            merged.append((low, high))
    return merged


@lru_cache(maxsize=None)
def _cases() -> Dict[str, List[str]]:
    """Every character that has other cases, with all of them, by Unicode's simple case folding."""
    cases: Dict[str, List[str]] = {}
    for first, count, step, distance in FOLDING:
        for letter in range(first, first + count * step, step):
            folded = chr(letter - distance)
            same = cases.setdefault(folded, [folded])
            same.append(chr(letter))
            cases[chr(letter)] = same
    return cases


def _in_every_case(ranges: Sequence[_Range]) -> List[_Range]:
    cases = _cases()
    result = list(ranges)
    for low, high in ranges:
        if ord(high) - ord(low) < len(cases):
            letters = [letter for c in range(ord(low), ord(high) + 1) for letter in cases.get(chr(c), ())]
        else:
            letters = [letter for c, same in cases.items() if low <= c <= high for letter in same]
        result += [(letter, letter) for letter in letters]
    return result


_EDGE, _LINE_FEED_THERE, _WORD_THERE, _OTHER = range(4)
"""What an assertion asks of the character beside it, or the edge where there is none."""


def _neighbour(c: Optional[str]) -> int:
    if c is None:
        return _EDGE
    return _LINE_FEED_THERE if c == "\n" else _WORD_THERE if c in _WORD_CHARACTERS else _OTHER


def _is_true(assertion: str, before: int, after: int) -> bool:
    if assertion == "start":
        return before == _EDGE
    if assertion == "end":
        return after == _EDGE
    if assertion == "line start":
        return before in (_EDGE, _LINE_FEED_THERE)
    if assertion == "line end":
        return after in (_EDGE, _LINE_FEED_THERE)
    return ((before == _WORD_THERE) != (after == _WORD_THERE)) == (assertion == "boundary")


class _State:
    """Every step a test could be at between two characters, and where each kind of character leads from there."""

    __slots__ = ("steps", "before", "next")

    def __init__(self, steps: Tuple[int, ...], before: int, kinds: int) -> None:
        self.steps = steps
        self.before = before
        self.next: List[Optional[_State]] = [None] * kinds


_MATCHED = _State((), _EDGE, 0)


class _Kinds(Dict[str, int]):
    """Each character's kind: the pattern tells no two characters of one kind apart."""

    def __init__(self, lowest: Sequence[int]) -> None:
        self._lowest = lowest

    def __missing__(self, c: str) -> int:
        kind = bisect_right(self._lowest, ord(c)) - 1
        if len(self) < _MAX_KEPT:
            self[c] = kind
        return kind


class _Matcher:
    """Threads may share one: what it keeps is only ever added to or started afresh, and each entry holds by itself."""

    def __init__(self, steps: Sequence[_Step], edges: Set[int]) -> None:
        self._steps = steps
        self._lowest = sorted(edges)
        self._kinds = _Kinds(self._lowest)
        self._states: Dict[Tuple[Tuple[int, ...], int], _State] = {}
        self._kept = 0

    def matches(self, text: str) -> bool:
        kinds = self._kinds
        state = self._state((0,), _EDGE)
        for c in text:
            kind = kinds[c]
            state = state.next[kind] or self._advance(state, kind)
            if state is _MATCHED:
                return True
        end = len(self._lowest)
        return (state.next[end] or self._advance(state, end)) is _MATCHED

    def _state(self, steps: Tuple[int, ...], before: int) -> _State:
        state = self._states.get((steps, before))
        if state is None:
            state = _State(steps, before, len(self._lowest) + 1)
            self._states[steps, before] = state
            self._kept += len(steps) + len(state.next)
        return state

    def _advance(self, state: _State, kind: int) -> _State:
        c = chr(self._lowest[kind]) if kind < len(self._lowest) else None
        after = _neighbour(c)
        reached = self._reach(state, after)
        if reached is None:
            state.next[kind] = _MATCHED
            return _MATCHED
        following = [] if c is None else sorted(i + 1 for i in reached if self._steps[i].takes(c))
        if self._kept > _MAX_KEPT:
            self._states = {}
            self._kept = 0
            return self._state((0, *following), after)
        following_state = self._state((0, *following), after)
        state.next[kind] = following_state
        return following_state

    def _reach(self, state: _State, after: int) -> Optional[List[int]]:
        """Each step that takes a character and is reached from a state, or None where the pattern's end is."""
        reached: List[int] = []
        seen: Set[int] = set()
        pending = list(state.steps)
        while pending:
            i = pending.pop()
            if i in seen:
                continue
            seen.add(i)
            if i == len(self._steps):
                return None
            step = self._steps[i]
            if isinstance(step, _Take):
                reached.append(i)
            elif isinstance(step, _Skip):
                pending.append(i + step.distance)
            elif isinstance(step, _OrSkip):
                pending += (i + step.distance, i + 1)
            elif _is_true(step.assertion, state.before, after):
                pending.append(i + 1)
        return reached


def compile_pattern(pattern: str, refuse: Callable[[str], NoReturn]) -> Callable[[str], bool]:
    """Compiles a pattern to its test, or calls ``refuse`` with what puts it outside the subset."""
    compiler = _Compiler(pattern, refuse)
    compiled = compiler.compile()
    if isinstance(compiled, _Whole):
        return compiled.matches
    return _Matcher(compiled, compiler.edges).matches
