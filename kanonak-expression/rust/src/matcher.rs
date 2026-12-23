//! The pattern language of `Matches`, compiled here rather than by the `regex` crate, so that every port reads a
//! pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
//!
//! A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps
//! every step it could be at, and moves them all on by one character at a time, so it never goes back over the text.
//! Where a set of steps leads is kept, so that the same characters again cost one look-up each.

use crate::folding::FOLDING;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

/// A pattern's steps once its counts are written out: `a{3}` is three. A larger one is refused.
const MAX_STEPS: u64 = 10_000;

/// A pattern's own length, which bounds the work of compiling it. A longer one is refused.
const MAX_LENGTH: usize = 10_000;

/// How much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts afresh.
const MAX_KEPT: usize = 100_000;

const DIGITS: &str = "0-9";
const WORD: &str = "0-9A-Za-z_";
const SPACE: &str = " \t\n\r\x0C\x0B";
const PUNCTUATION: &str = ".*+?()[]{}|^$\\/";

type Refusal = String;
/// The first and the last code point of a run of them.
type Range = (u32, u32);

#[derive(Debug, Clone, Copy, PartialEq)]
enum Assertion {
    Start,
    End,
    LineStart,
    LineEnd,
    Boundary,
    NotBoundary,
}

#[derive(Debug, Clone)]
enum Step {
    Take(Take),
    Assert(Assertion),
    OrSkip(i32),
    Skip(i32),
}

#[derive(Debug, Clone)]
struct Take {
    ranges: Arc<[Range]>,
    negated: bool,
}

impl Take {
    fn takes(&self, c: u32) -> bool {
        holds(&self.ranges, c) != self.negated
    }
}

/// A whole text of one repeated character, such as a length limit, `^.{0,4000}$`: its count has no limit.
#[derive(Debug, Clone)]
pub(crate) struct Whole {
    take: Take,
    least: u64,
    most: Option<u64>,
}

impl Whole {
    fn is_match(&self, input: &str) -> bool {
        let mut count = 0;
        for c in input.chars() {
            if Some(count) == self.most || !self.take.takes(c as u32) {
                return false;
            }
            count += 1;
        }
        count >= self.least
    }
}

/// One character of a class as written: a bare `-` may make a range, and a first `]` or a `\-` may not start one.
#[derive(Clone, Copy, PartialEq)]
enum Role {
    Plain,
    Dash,
    NeverFirst,
}

type Member = (char, Role);

fn members(written: &str) -> impl Iterator<Item = Member> + '_ {
    written.chars().map(|c| (c, if c == '-' { Role::Dash } else { Role::Plain }))
}

fn shorthand(c: char) -> Option<&'static str> {
    match c {
        'd' => Some(DIGITS),
        'w' => Some(WORD),
        's' => Some(SPACE),
        _ => None,
    }
}

fn holds(ranges: &[Range], c: u32) -> bool {
    let at = ranges.partition_point(|&(_, high)| high < c);
    ranges.get(at).is_some_and(|&(low, _)| low <= c)
}

fn ranges(written: &[Member]) -> Result<Vec<Range>, Refusal> {
    let mut all: Vec<Range> = Vec::new();
    let mut i = 0;
    while i < written.len() {
        let (low, role) = written[i];
        if i + 2 < written.len() && written[i + 1].1 == Role::Dash {
            if role == Role::NeverFirst {
                return Err("a character range that starts with a first ']' or with \\-".into());
            }
            i += 2;
        }
        let high = written[i].0;
        if high < low {
            return Err("a character range out of order".into());
        }
        all.push((low as u32, high as u32));
        i += 1;
    }
    Ok(all)
}

fn merged(mut all: Vec<Range>) -> Arc<[Range]> {
    all.sort_unstable();
    let mut merged: Vec<Range> = Vec::new();
    for (low, high) in all {
        match merged.last_mut() {
            Some(last) if low <= last.1 + 1 => last.1 = last.1.max(high),
            _ => merged.push((low, high)),
        }
    }
    merged.into()
}

fn bounded(steps: u64) -> Result<(), Refusal> {
    if steps > MAX_STEPS {
        return Err(format!("more than {MAX_STEPS} steps once its counts are written out"));
    }
    Ok(())
}

fn joined(mut first: Vec<Step>, second: Vec<Step>) -> Result<Vec<Step>, Refusal> {
    if first.is_empty() {
        return Ok(second);
    }
    bounded((first.len() + second.len()) as u64)?;
    first.extend(second);
    Ok(first)
}

fn either(mut alternatives: Vec<Vec<Step>>, last: Vec<Step>) -> Result<Vec<Step>, Refusal> {
    if alternatives.is_empty() {
        return Ok(last);
    }
    let size = alternatives.iter().map(|steps| steps.len() + 2).sum::<usize>() + last.len();
    bounded(size as u64)?;
    let mut result = Vec::with_capacity(size);
    for steps in alternatives.drain(..) {
        result.push(Step::OrSkip(steps.len() as i32 + 2));
        result.extend(steps);
        result.push(Step::Skip((size - result.len()) as i32));
    }
    result.extend(last);
    Ok(result)
}

fn repeat(steps: &[Step], least: u64, most: Option<u64>) -> Result<Vec<Step>, Refusal> {
    let length = steps.len() as u64;
    let optional = match most {
        None => length + 2,
        Some(most) => (most - least) * (length + 1),
    };
    let size = least * length + optional;
    bounded(size)?;
    let mut result = Vec::with_capacity(size as usize);
    if !steps.is_empty() {
        for _ in 0..least {
            result.extend_from_slice(steps);
        }
    }
    match most {
        None => {
            result.push(Step::OrSkip(steps.len() as i32 + 2));
            result.extend_from_slice(steps);
            result.push(Step::Skip(-(steps.len() as i32 + 1)));
        }
        Some(most) => {
            for left in (1..=most - least).rev() {
                result.push(Step::OrSkip((left * (length + 1)) as i32));
                result.extend_from_slice(steps);
            }
        }
    }
    Ok(result)
}

#[derive(Default)]
struct Group {
    alternatives: Vec<Vec<Step>>,
    sequence: Vec<Step>,
}

struct Compiler {
    characters: Vec<char>,
    at: usize,
    flags: String,
    class_held_bracket: bool,
    /// Where one of the pattern's ranges starts, or the character after one ends.
    edges: BTreeSet<u32>,
}

impl Compiler {
    fn new(pattern: &str) -> Compiler {
        let mut compiler = Compiler {
            characters: pattern.chars().collect(),
            at: 0,
            flags: String::new(),
            class_held_bracket: false,
            edges: BTreeSet::from([0]),
        };
        compiler.add_edges(&LINE_FEED);
        compiler.add_edges(&WORD_RANGES);
        compiler
    }

    fn add_edges(&mut self, ranges: &[Range]) {
        self.edges.extend(ranges.iter().flat_map(|&(low, high)| [low, high + 1]));
    }

    fn take_of(&mut self, ranges: Vec<Range>, negated: bool) -> Step {
        let ranges = merged(if self.flags.contains('i') { in_every_case(ranges) } else { ranges });
        self.add_edges(&ranges);
        Step::Take(Take { ranges, negated })
    }

    fn one(&mut self, c: char) -> Step {
        self.take_of(vec![(c as u32, c as u32)], false)
    }

    /// Reads the pattern as a whole, or gives nothing and reads nothing.
    fn read_whole(&mut self) -> Result<Option<Whole>, Refusal> {
        let start = self.at;
        let is_one_of = |next: Option<char>, characters: &str| next.is_some_and(|c| characters.contains(c));
        if !self.flags.contains('m') && self.take('^') && self.next().is_some() && !is_one_of(self.next(), "*+?{(|)") {
            if let Step::Take(take) = self.read_one()? {
                if is_one_of(self.next(), "*+?{") {
                    let (least, most) = self.read_count()?;
                    if self.take('$') && self.next().is_none() {
                        return Ok(Some(Whole { take, least, most }));
                    }
                }
            }
        }
        self.at = start;
        self.class_held_bracket = false;
        Ok(None)
    }

    fn next(&self) -> Option<char> {
        self.characters.get(self.at).copied()
    }

    fn take(&mut self, character: char) -> bool {
        let found = self.next() == Some(character);
        self.at += usize::from(found);
        found
    }

    fn read_flags(&mut self) -> Result<(), Refusal> {
        if !self.characters.starts_with(&['(', '?']) {
            return Ok(());
        }
        let flags: String = self.characters[2..].iter().take_while(|c| "ims".contains(**c)).collect();
        if flags.is_empty() || self.characters.get(2 + flags.len()) != Some(&')') {
            return Ok(());
        }
        if flags.char_indices().any(|(i, flag)| flags[..i].contains(flag)) {
            return Err(format!("repeated flag in prefix (?{flags})"));
        }
        self.at = flags.len() + 3;
        self.flags = flags;
        Ok(())
    }

    /// Reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep.
    fn read_alternatives(&mut self) -> Result<Vec<Step>, Refusal> {
        let mut open: Vec<Group> = Vec::new();
        let mut current = Group::default();
        let mut last: Option<Vec<Step>> = None;
        let mut repeated = false;
        loop {
            let next = self.next();
            if let Some(c @ ('*' | '+' | '?' | '{')) = next {
                let (least, most) = self.read_count()?;
                let steps = last.take().ok_or("nothing to repeat")?;
                if repeated && (c == '+' || c == '{') {
                    return Err(format!("'{c}' after a quantifier"));
                }
                last = Some(repeat(&steps, least, most)?);
                repeated = true;
                continue;
            }
            if let Some(steps) = last.take() {
                current.sequence = joined(current.sequence, steps)?;
            }
            repeated = false;
            if next.is_none() {
                if !open.is_empty() {
                    return Err("'(' without a ')'".into());
                }
                return either(current.alternatives, current.sequence);
            } else if self.take('(') {
                if self.take('?') && !self.take(':') {
                    let construct = self.next().map(String::from).unwrap_or_default();
                    return Err(format!("group construct (?{construct}"));
                }
                open.push(std::mem::take(&mut current));
            } else if self.take('|') {
                let sequence = std::mem::take(&mut current.sequence);
                current.alternatives.push(sequence);
            } else if self.take(')') {
                let outer = open.pop().ok_or("')' without a '('")?;
                let group = std::mem::replace(&mut current, outer);
                last = Some(either(group.alternatives, group.sequence)?);
            } else {
                last = Some(vec![self.read_one()?]);
            }
        }
    }

    /// A quantifier's bounds. A lazy one's `?` changes which match is found, never whether there is one.
    fn read_count(&mut self) -> Result<(u64, Option<u64>), Refusal> {
        let bounds = if self.take('*') {
            (0, None)
        } else if self.take('+') {
            (1, None)
        } else if self.take('?') {
            (0, Some(1))
        } else {
            self.read_braces()?
        };
        self.take('?');
        Ok(bounds)
    }

    fn read_braces(&mut self) -> Result<(u64, Option<u64>), Refusal> {
        const BARE: &str = "bare '{' that is not a quantifier (write \\{)";
        self.take('{');
        let least = self.read_number()?.ok_or(BARE)?;
        let most = if self.take(',') { self.read_number()? } else { Some(least) };
        if !self.take('}') {
            return Err(BARE.into());
        }
        if most.is_some_and(|most| most < least) {
            return Err("a count whose most is under its least".into());
        }
        Ok((least, most))
    }

    fn read_number(&mut self) -> Result<Option<u64>, Refusal> {
        let start = self.at;
        let mut number = 0;
        while let Some(digit) = self.next().and_then(|c| c.to_digit(10)) {
            number = (number * 10 + u64::from(digit)).min(1_000_000_000);
            self.at += 1;
        }
        if self.at - start > 1 && self.characters[start] == '0' {
            return Err("a count that starts with 0".into());
        }
        Ok((self.at > start).then_some(number))
    }

    fn read_one(&mut self) -> Result<Step, Refusal> {
        let c = self.characters[self.at];
        self.at += 1;
        let lines = self.flags.contains('m');
        Ok(match c {
            '^' => Step::Assert(if lines { Assertion::LineStart } else { Assertion::Start }),
            '$' => Step::Assert(if lines { Assertion::LineEnd } else { Assertion::End }),
            '.' if self.flags.contains('s') => self.take_of(Vec::new(), true),
            '.' => self.take_of(LINE_FEED.to_vec(), true),
            '[' => self.read_class()?,
            '\\' => self.read_escape()?,
            ']' if self.class_held_bracket => {
                return Err("']' after a character class that holds '[' (write \\[ and \\])".into())
            }
            _ => self.one(c),
        })
    }

    fn read_escape(&mut self) -> Result<Step, Refusal> {
        let c = self.next().unwrap_or_default();
        match c {
            'b' | 'B' => {
                self.at += 1;
                Ok(Step::Assert(if c == 'b' { Assertion::Boundary } else { Assertion::NotBoundary }))
            }
            '-' => Err("\\- outside a character class".into()),
            _ => match shorthand(c.to_ascii_lowercase()) {
                Some(written) => {
                    self.at += 1;
                    let written: Vec<Member> = members(written).collect();
                    Ok(self.take_of(ranges(&written)?, c.is_ascii_uppercase()))
                }
                None => {
                    let escaped = self.read_escaped()?;
                    Ok(self.one(escaped))
                }
            },
        }
    }

    /// The character an escape stands for, after its backslash: a control, `\xHH`, or punctuation.
    fn read_escaped(&mut self) -> Result<char, Refusal> {
        let c = self.next().ok_or("trailing backslash")?;
        self.at += 1;
        match c {
            'n' => Ok('\n'),
            'r' => Ok('\r'),
            't' => Ok('\t'),
            'f' => Ok('\x0C'),
            'v' => Ok('\x0B'),
            'x' => {
                let digit = |at: usize| self.characters.get(at).and_then(|c| c.to_digit(16));
                let (Some(high), Some(low)) = (digit(self.at), digit(self.at + 1)) else {
                    return Err("\\x escape must be \\xHH".into());
                };
                self.at += 2;
                Ok(char::from((high * 16 + low) as u8))
            }
            _ if PUNCTUATION.contains(c) => Ok(c),
            _ => Err(format!("escape \\{c}")),
        }
    }

    fn read_class(&mut self) -> Result<Step, Refusal> {
        let negated = self.take('^');
        let start = self.at;
        let mut written: Vec<Member> = Vec::new();
        let mut holds_bracket = false;
        while self.next() != Some(']') || self.at == start {
            let c = self.next().ok_or("unterminated character class")?;
            self.at += 1;
            if c == '\\' {
                self.read_class_escape(&mut written)?;
                continue;
            }
            if "&-~".contains(c) && self.next() == Some(c) {
                return Err(format!("{c}{c} inside a character class"));
            }
            if c == '[' && self.next() == Some(':') {
                return Err("POSIX class [[:…:]]".into());
            }
            holds_bracket |= c == '[';
            let role = match c {
                '-' => Role::Dash,
                ']' => Role::NeverFirst,
                _ => Role::Plain,
            };
            written.push((c, role));
        }
        if holds_bracket && self.characters[start] == ']' {
            return Err("a character class that starts with ']' and holds '['".into());
        }
        self.class_held_bracket |= holds_bracket;
        self.at += 1;
        Ok(self.take_of(ranges(&written)?, negated))
    }

    fn read_class_escape(&mut self, written: &mut Vec<Member>) -> Result<(), Refusal> {
        if let Some(expansion) = self.next().and_then(shorthand) {
            self.at += 1;
            written.extend(members(expansion));
        } else if self.take('-') {
            written.push(('-', Role::NeverFirst));
        } else {
            written.push((self.read_escaped()?, Role::Plain));
        }
        Ok(())
    }
}

/// Every character that has other cases, with all of them, by Unicode's simple case folding.
fn cases() -> &'static HashMap<u32, Arc<[u32]>> {
    static CASES: OnceLock<HashMap<u32, Arc<[u32]>>> = OnceLock::new();
    CASES.get_or_init(|| {
        let mut same: HashMap<u32, Vec<u32>> = HashMap::new();
        for &[first, count, step, distance] in FOLDING {
            for i in 0..count {
                let letter = first + i * step;
                let folded = letter - distance;
                same.entry(folded).or_insert_with(|| vec![folded]).push(letter);
            }
        }
        same.into_values()
            .map(Arc::<[u32]>::from)
            .flat_map(|letters| letters.to_vec().into_iter().map(move |letter| (letter, letters.clone())))
            .collect()
    })
}

fn in_every_case(mut ranges: Vec<Range>) -> Vec<Range> {
    let mut letters: Vec<u32> = Vec::new();
    for &(low, high) in &ranges {
        if ((high - low) as usize) < cases().len() {
            letters.extend((low..=high).filter_map(|c| cases().get(&c)).flat_map(|same| same.iter()));
        } else {
            letters.extend(cases().iter().filter(|(&c, _)| low <= c && c <= high).flat_map(|(_, same)| same.iter()));
        }
    }
    ranges.extend(letters.into_iter().map(|letter| (letter, letter)));
    ranges
}

const LINE_FEED: [Range; 1] = [(0x0a, 0x0a)];
const WORD_RANGES: [Range; 4] = [(0x30, 0x39), (0x41, 0x5a), (0x5f, 0x5f), (0x61, 0x7a)];

/// What an assertion asks of the character beside it, or the edge where there is none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Neighbour {
    Edge,
    LineFeed,
    Word,
    Other,
}

impl Neighbour {
    fn of(c: Option<u32>) -> Neighbour {
        match c {
            None => Neighbour::Edge,
            Some(c) if holds(&LINE_FEED, c) => Neighbour::LineFeed,
            Some(c) if holds(&WORD_RANGES, c) => Neighbour::Word,
            Some(_) => Neighbour::Other,
        }
    }

    fn ends_line(self) -> bool {
        self == Neighbour::Edge || self == Neighbour::LineFeed
    }
}

fn is_true(assertion: Assertion, before: Neighbour, after: Neighbour) -> bool {
    match assertion {
        Assertion::Start => before == Neighbour::Edge,
        Assertion::End => after == Neighbour::Edge,
        Assertion::LineStart => before.ends_line(),
        Assertion::LineEnd => after.ends_line(),
        Assertion::Boundary => (before == Neighbour::Word) != (after == Neighbour::Word),
        Assertion::NotBoundary => (before == Neighbour::Word) == (after == Neighbour::Word),
    }
}

/// Every step a test could be at between two characters.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct State {
    steps: Vec<usize>,
    before: Neighbour,
}

const UNKNOWN: usize = usize::MAX;
const MATCHED: usize = usize::MAX - 1;

/// What a pattern keeps between tests. One test at a time uses it.
#[derive(Debug, Default)]
struct States {
    all: Vec<Arc<State>>,
    places: HashMap<Arc<State>, usize>,
    /// Where each kind of character leads from each state, the end of the text last.
    next: Vec<usize>,
    steps: usize,
}

#[derive(Debug)]
pub(crate) struct Automaton {
    steps: Vec<Step>,
    /// The lowest character of each kind: the pattern tells no two characters of one kind apart.
    lowest: Vec<u32>,
    ascii: Vec<usize>,
    /// One for each test that has run at the same time as others.
    kept: Mutex<Vec<States>>,
}

impl Automaton {
    fn new(steps: Vec<Step>, edges: BTreeSet<u32>) -> Automaton {
        let lowest: Vec<u32> = edges.into_iter().collect();
        let ascii = (0..128).map(|c| kind_of(&lowest, c)).collect();
        Automaton { steps, lowest, ascii, kept: Mutex::default() }
    }

    fn is_match(&self, input: &str) -> bool {
        let taken = self.kept.lock().ok().and_then(|mut kept| kept.pop());
        let mut states = taken.unwrap_or_default();
        let matched = self.run(&mut states, input);
        if let Ok(mut kept) = self.kept.lock() {
            kept.push(states);
        }
        matched
    }

    fn run(&self, states: &mut States, input: &str) -> bool {
        let mut state = self.place_of(states, State { steps: vec![0], before: Neighbour::Edge });
        for c in input.chars() {
            let c = c as u32;
            let kind = self.ascii.get(c as usize).copied().unwrap_or_else(|| kind_of(&self.lowest, c));
            state = self.after(states, state, kind);
            if state == MATCHED {
                return true;
            }
        }
        self.after(states, state, self.lowest.len()) == MATCHED
    }

    fn after(&self, states: &mut States, state: usize, kind: usize) -> usize {
        match states.next[state * (self.lowest.len() + 1) + kind] {
            UNKNOWN => self.advance(states, state, kind),
            next => next,
        }
    }

    fn place_of(&self, states: &mut States, state: State) -> usize {
        if let Some(&place) = states.places.get(&state) {
            return place;
        }
        let place = states.all.len();
        states.steps += state.steps.len();
        states.next.resize(states.next.len() + self.lowest.len() + 1, UNKNOWN);
        let state = Arc::new(state);
        states.all.push(state.clone());
        states.places.insert(state, place);
        place
    }

    fn advance(&self, states: &mut States, state: usize, kind: usize) -> usize {
        let from = states.all[state].clone();
        let slot = state * (self.lowest.len() + 1) + kind;
        let c = self.lowest.get(kind).copied();
        let after = Neighbour::of(c);
        let Some(reached) = self.reach(&from, after) else {
            states.next[slot] = MATCHED;
            return MATCHED;
        };
        let is_taken = |&i: &usize| matches!((&self.steps[i], c), (Step::Take(take), Some(c)) if take.takes(c));
        let mut steps: Vec<usize> = std::iter::once(0).chain(reached.into_iter().filter(is_taken).map(|i| i + 1)).collect();
        steps.sort_unstable();
        let following = State { steps, before: after };
        if states.next.len() + states.steps > MAX_KEPT {
            *states = States::default();
            return self.place_of(states, following);
        }
        let place = self.place_of(states, following);
        states.next[slot] = place;
        place
    }

    /// Each step that takes a character and is reached from a state, or nothing where the pattern's end is.
    fn reach(&self, state: &State, after: Neighbour) -> Option<Vec<usize>> {
        let mut reached = Vec::new();
        let mut seen = vec![false; self.steps.len() + 1];
        let mut pending = state.steps.clone();
        while let Some(i) = pending.pop() {
            if std::mem::replace(&mut seen[i], true) {
                continue;
            }
            let distant = |distance: i32| i.wrapping_add_signed(distance as isize);
            match self.steps.get(i)? {
                Step::Take(_) => reached.push(i),
                Step::Skip(distance) => pending.push(distant(*distance)),
                Step::OrSkip(distance) => pending.extend([distant(*distance), i + 1]),
                Step::Assert(assertion) if is_true(*assertion, state.before, after) => pending.push(i + 1),
                Step::Assert(_) => {}
            }
        }
        Some(reached)
    }
}

fn kind_of(lowest: &[u32], c: u32) -> usize {
    lowest.partition_point(|&low| low <= c) - 1
}

#[derive(Debug, Clone)]
pub(crate) enum Matcher {
    Whole(Whole),
    Steps(Arc<Automaton>),
}

impl Matcher {
    /// Compiles a pattern, or gives what puts it outside the subset.
    pub(crate) fn new(pattern: &str) -> Result<Matcher, Refusal> {
        let mut compiler = Compiler::new(pattern);
        if compiler.characters.len() > MAX_LENGTH {
            return Err(format!("more than {MAX_LENGTH} characters"));
        }
        compiler.read_flags()?;
        if let Some(whole) = compiler.read_whole()? {
            return Ok(Matcher::Whole(whole));
        }
        let steps = compiler.read_alternatives()?;
        Ok(Matcher::Steps(Arc::new(Automaton::new(steps, compiler.edges))))
    }

    pub(crate) fn is_match(&self, input: &str) -> bool {
        match self {
            Matcher::Whole(whole) => whole.is_match(input),
            Matcher::Steps(automaton) => automaton.is_match(input),
        }
    }
}
