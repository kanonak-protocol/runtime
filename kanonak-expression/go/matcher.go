package expression

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
)

// The pattern language of Matches, compiled here rather than by package regexp, so that every port reads a pattern the
// same way and tests it in time proportional to the text's length times the pattern's steps.
//
// A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps every
// step it could be at, and moves them all on by one character at a time, so it never goes back over the text.

// maxSteps is the most steps a pattern has once its counts are written out: a{3} is three. A larger one is refused.
const maxSteps = 10_000

type stepKind int

const (
	stepTake stepKind = iota
	stepAssert
	stepOrSkip
	stepSkip
)

type assertion int

const (
	atStart assertion = iota
	atEnd
	atLineStart
	atLineEnd
	atBoundary
	notAtBoundary
)

type runeRange struct{ low, high rune }

type step struct {
	kind      stepKind
	ranges    []runeRange
	negated   bool
	assertion assertion
	distance  int
}

const (
	digitMembers = "0-9"
	wordMembers  = "0-9A-Za-z_"
	spaceMembers = " \t\n\r\f\v"
	punctuation  = `.*+?()[]{}|^$\/`
	noRune       = rune(-1)
	unbounded    = -1
)

var shorthands = map[rune]string{'d': digitMembers, 'w': wordMembers, 's': spaceMembers}
var controls = map[rune]rune{'n': '\n', 'r': '\r', 't': '\t', 'f': '\f', 'v': '\v'}

type memberRole int

const (
	plain memberRole = iota
	dash
	neverFirst
)

// member is one character of a class as written: a bare - may make a range, and a first ] or a \- may not start one.
type member struct {
	character rune
	role      memberRole
}

func members(written string) []member {
	var result []member
	for _, c := range written {
		role := plain
		if c == '-' {
			role = dash
		}
		result = append(result, member{c, role})
	}
	return result
}

func one(c rune) step { return step{ranges: []runeRange{{c, c}}} }

func assert(a assertion) step { return step{kind: stepAssert, assertion: a} }

func orSkip(distance int) step { return step{kind: stepOrSkip, distance: distance} }

func skip(distance int) step { return step{kind: stepSkip, distance: distance} }

func merged(ranges []runeRange) []runeRange {
	sort.Slice(ranges, func(i, j int) bool { return ranges[i].low < ranges[j].low })
	var result []runeRange
	for _, r := range ranges {
		if last := len(result) - 1; last >= 0 && r.low <= result[last].high+1 {
			result[last].high = max(result[last].high, r.high)
		} else {
			result = append(result, r)
		}
	}
	return result
}

func holds(ranges []runeRange, c rune) bool {
	at := sort.Search(len(ranges), func(i int) bool { return ranges[i].high >= c })
	return at < len(ranges) && ranges[at].low <= c
}

type compiler struct {
	pattern          string
	characters       []rune
	at               int
	flags            string
	classHeldBracket bool
}

func (c *compiler) refuse(format string, args ...interface{}) {
	raise("Matches pattern is outside the pinned regex subset (%s): %s", fmt.Sprintf(format, args...), c.pattern)
}

func (c *compiler) peek() rune {
	if c.at < len(c.characters) {
		return c.characters[c.at]
	}
	return noRune
}

func (c *compiler) take(character rune) bool {
	if c.peek() != character {
		return false
	}
	c.at++
	return true
}

func (c *compiler) readFlags() {
	rest, found := strings.CutPrefix(c.pattern, "(?")
	if !found {
		return
	}
	end := strings.IndexFunc(rest, func(r rune) bool { return !strings.ContainsRune("ims", r) })
	if end < 1 || rest[end] != ')' {
		return
	}
	c.flags = rest[:end]
	for i, flag := range c.flags {
		if strings.ContainsRune(c.flags[:i], flag) {
			c.refuse("repeated flag in prefix (?%s)", c.flags)
		}
	}
	c.at = end + 3
}

// readAlternatives reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep.
func (c *compiler) readAlternatives() []step {
	type group struct {
		alternatives [][]step
		sequence     []step
	}
	var open []group
	var current group
	var last []step
	hasLast, repeated := false, false
	for {
		next := c.peek()
		if next == '*' || next == '+' || next == '?' || next == '{' {
			least, most := c.readCount()
			if !hasLast {
				c.refuse("nothing to repeat")
			}
			if repeated && (next == '+' || next == '{') {
				c.refuse("'%c' after a quantifier", next)
			}
			last = c.repeat(last, least, most)
			repeated = true
			continue
		}
		if hasLast {
			current.sequence = c.joined(current.sequence, last)
		}
		hasLast, repeated = false, false
		switch {
		case next == noRune:
			if len(open) > 0 {
				c.refuse("'(' without a ')'")
			}
			return c.either(append(current.alternatives, current.sequence))
		case c.take('('):
			if c.take('?') && !c.take(':') {
				construct := ""
				if c.peek() != noRune {
					construct = string(c.peek())
				}
				c.refuse("group construct (?%s", construct)
			}
			open = append(open, current)
			current = group{}
		case c.take('|'):
			current.alternatives = append(current.alternatives, current.sequence)
			current.sequence = nil
		case c.take(')'):
			if len(open) == 0 {
				c.refuse("')' without a '('")
			}
			last, hasLast = c.either(append(current.alternatives, current.sequence)), true
			current, open = open[len(open)-1], open[:len(open)-1]
		default:
			last, hasLast = []step{c.readOne()}, true
		}
	}
}

func (c *compiler) bounded(steps int) {
	if steps > maxSteps {
		c.refuse("more than %d steps once its counts are written out", maxSteps)
	}
}

func (c *compiler) joined(first, second []step) []step {
	if len(first) == 0 {
		return second
	}
	c.bounded(len(first) + len(second))
	return append(first[:len(first):len(first)], second...)
}

func (c *compiler) either(alternatives [][]step) []step {
	size := -2
	for _, steps := range alternatives {
		size += len(steps) + 2
	}
	c.bounded(size)
	last := len(alternatives) - 1
	if last == 0 {
		return alternatives[0]
	}
	result := make([]step, 0, size)
	for _, steps := range alternatives[:last] {
		result = append(result, orSkip(len(steps)+2))
		result = append(result, steps...)
		result = append(result, skip(size-len(result)))
	}
	return append(result, alternatives[last]...)
}

func (c *compiler) repeat(steps []step, least, most int) []step {
	optional := len(steps) + 2
	if most != unbounded {
		optional = (most - least) * (len(steps) + 1)
	}
	size := least*len(steps) + optional
	c.bounded(size)
	result := make([]step, 0, size)
	if len(steps) > 0 {
		for i := 0; i < least; i++ {
			result = append(result, steps...)
		}
	}
	if most == unbounded {
		result = append(result, orSkip(len(steps)+2))
		result = append(result, steps...)
		return append(result, skip(-(len(steps) + 1)))
	}
	for left := most - least; left > 0; left-- {
		result = append(result, orSkip(left*(len(steps)+1)))
		result = append(result, steps...)
	}
	return result
}

// readCount reads a quantifier's bounds. A lazy one's ? changes which match is found, never whether there is one.
func (c *compiler) readCount() (least, most int) {
	switch {
	case c.take('*'):
		least, most = 0, unbounded
	case c.take('+'):
		least, most = 1, unbounded
	case c.take('?'):
		least, most = 0, 1
	default:
		least, most = c.readBraces()
	}
	c.take('?')
	return least, most
}

func (c *compiler) readBraces() (least, most int) {
	const bare = `bare '{' that is not a quantifier (write \{)`
	c.take('{')
	least, found := c.readNumber()
	if !found {
		c.refuse(bare)
	}
	most = least
	if c.take(',') {
		if most, found = c.readNumber(); !found {
			most = unbounded
		}
	}
	if !c.take('}') {
		c.refuse(bare)
	}
	if most != unbounded && most < least {
		c.refuse("a count whose most is under its least")
	}
	return least, most
}

func (c *compiler) readNumber() (number int, found bool) {
	start := c.at
	for c.peek() >= '0' && c.peek() <= '9' {
		number = min(number*10+int(c.peek()-'0'), 1_000_000_000)
		c.at++
	}
	if c.at-start > 1 && c.characters[start] == '0' {
		c.refuse("a count that starts with 0")
	}
	return number, c.at > start
}

func (c *compiler) readOne() step {
	next := c.peek()
	c.at++
	lines := strings.Contains(c.flags, "m")
	switch {
	case next == '^' && lines:
		return assert(atLineStart)
	case next == '^':
		return assert(atStart)
	case next == '$' && lines:
		return assert(atLineEnd)
	case next == '$':
		return assert(atEnd)
	case next == '.' && strings.Contains(c.flags, "s"):
		return step{negated: true}
	case next == '.':
		return step{ranges: []runeRange{{'\n', '\n'}}, negated: true}
	case next == '[':
		return c.readClass()
	case next == '\\':
		return c.readEscape()
	case next == ']' && c.classHeldBracket:
		c.refuse(`']' after a character class that holds '[' (write \[ and \])`)
	}
	return one(next)
}

func (c *compiler) readEscape() step {
	switch next := c.peek(); next {
	case 'b', 'B':
		c.at++
		if next == 'b' {
			return assert(atBoundary)
		}
		return assert(notAtBoundary)
	case '-':
		c.refuse(`\- outside a character class`)
	case 'd', 'w', 's':
		c.at++
		return step{ranges: c.ranges(members(shorthands[next]))}
	case 'D', 'W', 'S':
		c.at++
		return step{ranges: c.ranges(members(shorthands[next+'a'-'A'])), negated: true}
	}
	return one(c.readEscaped())
}

// readEscaped reads the character an escape stands for, after its backslash: a control, \xHH, or punctuation.
func (c *compiler) readEscaped() rune {
	next := c.peek()
	if next == noRune {
		c.refuse("trailing backslash")
	}
	c.at++
	if control, found := controls[next]; found {
		return control
	}
	if next == 'x' {
		if c.at+2 > len(c.characters) || !isHex(c.characters[c.at]) || !isHex(c.characters[c.at+1]) {
			c.refuse(`\x escape must be \xHH`)
		}
		c.at += 2
		return hexValue(c.characters[c.at-2])<<4 | hexValue(c.characters[c.at-1])
	}
	if !strings.ContainsRune(punctuation, next) {
		c.refuse(`escape \%c`, next)
	}
	return next
}

func hexValue(digit rune) rune {
	if digit <= '9' {
		return digit - '0'
	}
	return digit&^0x20 - 'A' + 10
}

func (c *compiler) readClass() step {
	negated := c.take('^')
	start := c.at
	var written []member
	holdsBracket := false
	for c.peek() != ']' || c.at == start {
		next := c.peek()
		if next == noRune {
			c.refuse("unterminated character class")
		}
		c.at++
		if next == '\\' {
			written = append(written, c.readClassEscape()...)
			continue
		}
		if (next == '&' || next == '-' || next == '~') && c.peek() == next {
			c.refuse("%c%c inside a character class", next, next)
		}
		if next == '[' && c.peek() == ':' {
			c.refuse("POSIX class [[:…:]]")
		}
		role := plain
		switch next {
		case '[':
			holdsBracket = true
		case '-':
			role = dash
		case ']':
			role = neverFirst
		}
		written = append(written, member{next, role})
	}
	if holdsBracket && c.characters[start] == ']' {
		c.refuse("a character class that starts with ']' and holds '['")
	}
	c.classHeldBracket = c.classHeldBracket || holdsBracket
	c.at++
	return step{ranges: c.ranges(written), negated: negated}
}

func (c *compiler) readClassEscape() []member {
	if shorthand, found := shorthands[c.peek()]; found {
		c.at++
		return members(shorthand)
	}
	if c.take('-') {
		return []member{{'-', neverFirst}}
	}
	return []member{{c.readEscaped(), plain}}
}

func (c *compiler) ranges(written []member) []runeRange {
	var result []runeRange
	for i := 0; i < len(written); i++ {
		low := written[i]
		if i+2 < len(written) && written[i+1].role == dash {
			if low.role == neverFirst {
				c.refuse(`a character range that starts with a first ']' or with \-`)
			}
			i += 2
		}
		high := written[i].character
		if high < low.character {
			c.refuse("a character range out of order")
		}
		result = append(result, runeRange{low.character, high})
	}
	return merged(result)
}

// cases gives every character's letters of the other cases, itself among them, by Unicode's simple case folding.
var cases = sync.OnceValue(func() map[rune][]rune {
	same := map[rune][]rune{}
	for _, run := range folding {
		first, count, step, distance := run[0], run[1], run[2], run[3]
		for i := rune(0); i < count; i++ {
			letter := first + i*step
			folded := letter - distance
			if same[folded] == nil {
				same[folded] = []rune{folded}
			}
			same[folded] = append(same[folded], letter)
		}
	}
	result := map[rune][]rune{}
	for _, letters := range same {
		for _, letter := range letters {
			result[letter] = letters
		}
	}
	return result
})

func isWord(text []rune, at int) bool {
	if at < 0 || at >= len(text) {
		return false
	}
	c := text[at]
	return c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c == '_' || c >= 'a' && c <= 'z'
}

func isTrue(a assertion, text []rune, at int) bool {
	switch a {
	case atStart:
		return at == 0
	case atEnd:
		return at == len(text)
	case atLineStart:
		return at == 0 || text[at-1] == '\n'
	case atLineEnd:
		return at == len(text) || text[at] == '\n'
	default:
		return (isWord(text, at-1) != isWord(text, at)) == (a == atBoundary)
	}
}

// compilePattern compiles a pattern to its test, or raises an *Error naming what puts it outside the subset.
func compilePattern(pattern string) func(input string) bool {
	c := &compiler{pattern: pattern, characters: []rune(pattern)}
	c.readFlags()
	steps := c.readAlternatives()
	ignoresCase := strings.Contains(c.flags, "i")
	return func(input string) bool {
		text := []rune(input)
		// Marks the last position each step was reached at, plus one, so that a new one is unmarked.
		reachedAt := make([]int, len(steps)+1)
		var pending []int
		// reach adds each step that takes a character and is reached from `from`; true where the pattern's end is.
		reach := func(from, at int, into *[]int) bool {
			pending = append(pending[:0], from)
			for len(pending) > 0 {
				i := pending[len(pending)-1]
				pending = pending[:len(pending)-1]
				if reachedAt[i] == at+1 {
					continue
				}
				reachedAt[i] = at + 1
				if i == len(steps) {
					return true
				}
				switch s := &steps[i]; s.kind {
				case stepTake:
					*into = append(*into, i)
				case stepSkip:
					pending = append(pending, i+s.distance)
				case stepOrSkip:
					pending = append(pending, i+s.distance, i+1)
				case stepAssert:
					if isTrue(s.assertion, text, at) {
						pending = append(pending, i+1)
					}
				}
			}
			return false
		}
		takes := func(s *step, c rune) bool {
			if letters := []rune(nil); ignoresCase {
				if letters = cases()[c]; letters != nil {
					return slices.ContainsFunc(letters, func(l rune) bool { return holds(s.ranges, l) }) != s.negated
				}
			}
			return holds(s.ranges, c) != s.negated
		}
		var current, following []int
		for at, c := range text {
			if reach(0, at, &current) {
				return true
			}
			following = following[:0]
			for _, i := range current {
				if takes(&steps[i], c) && reach(i+1, at+1, &following) {
					return true
				}
			}
			current, following = following, current
		}
		return reach(0, len(text), &current)
	}
}
