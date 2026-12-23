//! The pattern language of `Matches`, compiled here rather than by the `regex` crate, so that every port reads a
//! pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
//!
//! A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps
//! every step it could be at, and moves them all on by one character at a time, so it never goes back over the text.

use crate::folding::FOLDING;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

/// A pattern's steps once its counts are written out: `a{3}` is three. A larger one is refused.
const MAX_STEPS: u64 = 10_000;

const DIGITS: &str = "0-9";
const WORD: &str = "0-9A-Za-z_";
const SPACE: &str = " \t\n\r\x0C\x0B";
const PUNCTUATION: &str = ".*+?()[]{}|^$\\/";

type Refusal = String;
type Range = (char, char);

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
    Take { ranges: Arc<[Range]>, negated: bool },
    Assert(Assertion),
    OrSkip(i32),
    Skip(i32),
}

impl Step {
    fn one(c: char) -> Step {
        Step::Take { ranges: Arc::new([(c, c)]), negated: false }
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

fn holds(ranges: &[Range], c: char) -> bool {
    let at = ranges.partition_point(|&(_, high)| high < c);
    ranges.get(at).is_some_and(|&(low, _)| low <= c)
}

fn ranges(written: &[Member]) -> Result<Arc<[Range]>, Refusal> {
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
        all.push((low, high));
        i += 1;
    }
    all.sort_unstable();
    let mut merged: Vec<Range> = Vec::new();
    for (low, high) in all {
        match merged.last_mut() {
            Some(last) if low <= last.1 => last.1 = last.1.max(high),
            _ => merged.push((low, high)),
        }
    }
    Ok(merged.into())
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
}

impl Compiler {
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
            '.' if self.flags.contains('s') => Step::Take { ranges: Arc::new([]), negated: true },
            '.' => Step::Take { ranges: Arc::new([('\n', '\n')]), negated: true },
            '[' => self.read_class()?,
            '\\' => self.read_escape()?,
            ']' if self.class_held_bracket => {
                return Err("']' after a character class that holds '[' (write \\[ and \\])".into())
            }
            _ => Step::one(c),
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
                    Ok(Step::Take { ranges: ranges(&written)?, negated: c.is_ascii_uppercase() })
                }
                None => Ok(Step::one(self.read_escaped()?)),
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
        Ok(Step::Take { ranges: ranges(&written)?, negated })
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

/// Every character's letters of the other cases, itself among them, by Unicode's simple case folding.
fn cases() -> &'static HashMap<char, Arc<[char]>> {
    static CASES: OnceLock<HashMap<char, Arc<[char]>>> = OnceLock::new();
    CASES.get_or_init(|| {
        let mut same: HashMap<char, Vec<char>> = HashMap::new();
        for &[first, count, step, distance] in FOLDING {
            for i in 0..count {
                let letter = char::from_u32(first + i * step).expect("a folded letter is a character");
                let folded = char::from_u32(letter as u32 - distance).expect("a folded letter is a character");
                same.entry(folded).or_insert_with(|| vec![folded]).push(letter);
            }
        }
        same.into_values()
            .map(Arc::<[char]>::from)
            .flat_map(|letters| letters.to_vec().into_iter().map(move |letter| (letter, letters.clone())))
            .collect()
    })
}

fn is_word(c: Option<&char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
}

fn is_true(assertion: Assertion, text: &[char], at: usize) -> bool {
    let before = at.checked_sub(1).and_then(|before| text.get(before));
    let after = text.get(at);
    match assertion {
        Assertion::Start => before.is_none(),
        Assertion::End => after.is_none(),
        Assertion::LineStart => before.map_or(true, |c| *c == '\n'),
        Assertion::LineEnd => after.map_or(true, |c| *c == '\n'),
        Assertion::Boundary => is_word(before) != is_word(after),
        Assertion::NotBoundary => is_word(before) == is_word(after),
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Matcher {
    steps: Vec<Step>,
    ignores_case: bool,
}

impl Matcher {
    /// Compiles a pattern, or gives what puts it outside the subset.
    pub(crate) fn new(pattern: &str) -> Result<Matcher, Refusal> {
        let characters = pattern.chars().collect();
        let mut compiler = Compiler { characters, at: 0, flags: String::new(), class_held_bracket: false };
        compiler.read_flags()?;
        let steps = compiler.read_alternatives()?;
        Ok(Matcher { steps, ignores_case: compiler.flags.contains('i') })
    }

    pub(crate) fn is_match(&self, input: &str) -> bool {
        let text: Vec<char> = input.chars().collect();
        let mut test = Test { steps: &self.steps, text: &text, reached_at: vec![usize::MAX; self.steps.len() + 1], pending: Vec::new() };
        let mut current: Vec<usize> = Vec::new();
        let mut following: Vec<usize> = Vec::new();
        for (at, &c) in text.iter().enumerate() {
            if test.reach(0, at, &mut current) {
                return true;
            }
            for i in current.drain(..) {
                if self.takes(i, c) && test.reach(i + 1, at + 1, &mut following) {
                    return true;
                }
            }
            std::mem::swap(&mut current, &mut following);
        }
        test.reach(0, text.len(), &mut current)
    }

    fn takes(&self, step: usize, c: char) -> bool {
        let Step::Take { ranges, negated } = &self.steps[step] else { return false };
        let letters = if self.ignores_case { cases().get(&c) } else { None };
        letters.map_or_else(|| holds(ranges, c), |letters| letters.iter().any(|&letter| holds(ranges, letter))) != *negated
    }
}

struct Test<'a> {
    steps: &'a [Step],
    text: &'a [char],
    reached_at: Vec<usize>,
    pending: Vec<usize>,
}

impl Test<'_> {
    /// Adds each step that takes a character and is reached from `from`; true where the pattern's end is.
    fn reach(&mut self, from: usize, at: usize, into: &mut Vec<usize>) -> bool {
        self.pending.clear();
        self.pending.push(from);
        while let Some(i) = self.pending.pop() {
            if self.reached_at[i] == at {
                continue;
            }
            self.reached_at[i] = at;
            let Some(step) = self.steps.get(i) else { return true };
            let after = |distance: i32| i.wrapping_add_signed(distance as isize);
            match step {
                Step::Take { .. } => into.push(i),
                Step::Skip(distance) => self.pending.push(after(*distance)),
                Step::OrSkip(distance) => self.pending.extend([after(*distance), i + 1]),
                Step::Assert(assertion) if is_true(*assertion, self.text, at) => self.pending.push(i + 1),
                Step::Assert(_) => {}
            }
        }
        false
    }
}
