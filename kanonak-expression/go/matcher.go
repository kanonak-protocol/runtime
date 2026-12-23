package expression

import (
	"encoding/binary"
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
// step it could be at, and moves them all on by one character at a time, so it never goes back over the text. Where a set
// of steps leads is kept, so that the same characters again cost one look-up each.

// maxSteps is the most steps a pattern has once its counts are written out: a{3} is three. A larger one is refused.
const maxSteps = 10_000

// maxLength is a pattern's own length, which bounds the work of compiling it. A longer one is refused.
const maxLength = 10_000

// maxKept is how much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts
// afresh.
const maxKept = 100_000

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

func (s *step) takes(c rune) bool { return holds(s.ranges, c) != s.negated }

// whole is a whole text of one repeated character, such as a length limit, ^.{0,4000}$: its count has no limit.
type whole struct {
	step        step
	least, most int64
}

func (w *whole) matches(input string) bool {
	count := int64(0)
	for _, c := range input {
		if count++; count > w.most && w.most != unbounded || !w.step.takes(c) {
			return false
		}
	}
	return count >= w.least
}

type compiler struct {
	pattern          string
	characters       []rune
	at               int
	flags            string
	classHeldBracket bool
	// edges is where each of the pattern's ranges starts, and the character after each ends.
	edges []rune
}

func (c *compiler) addEdges(ranges []runeRange) {
	for _, r := range ranges {
		c.edges = append(c.edges, r.low, r.high+1)
	}
}

func (c *compiler) takeOf(ranges []runeRange, negated bool) step {
	if strings.Contains(c.flags, "i") {
		ranges = inEveryCase(ranges)
	}
	c.addEdges(ranges)
	return step{ranges: ranges, negated: negated}
}

func (c *compiler) one(character rune) step {
	return c.takeOf([]runeRange{{character, character}}, false)
}

// readWhole reads the pattern as a whole, or gives nil and reads nothing.
func (c *compiler) readWhole() *whole {
	start := c.at
	if !strings.Contains(c.flags, "m") && c.take('^') && !strings.ContainsRune("*+?{(|)", c.peek()) && c.peek() != noRune {
		if read := c.readOne(); read.kind == stepTake && c.peek() != noRune && strings.ContainsRune("*+?{", c.peek()) {
			least, most := c.readCount()
			if c.take('$') && c.peek() == noRune {
				return &whole{read, least, most}
			}
		}
	}
	c.at = start
	c.classHeldBracket = false
	return nil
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

func (c *compiler) bounded(steps int64) {
	if steps > maxSteps {
		c.refuse("more than %d steps once its counts are written out", maxSteps)
	}
}

func (c *compiler) joined(first, second []step) []step {
	if len(first) == 0 {
		return second
	}
	c.bounded(int64(len(first) + len(second)))
	return append(first[:len(first):len(first)], second...)
}

func (c *compiler) either(alternatives [][]step) []step {
	size := -2
	for _, steps := range alternatives {
		size += len(steps) + 2
	}
	c.bounded(int64(size))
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

func (c *compiler) repeat(steps []step, least, most int64) []step {
	length := int64(len(steps))
	optional := length + 2
	if most != unbounded {
		optional = (most - least) * (length + 1)
	}
	size := least*length + optional
	c.bounded(size)
	result := make([]step, 0, size)
	if len(steps) > 0 {
		for i := int64(0); i < least; i++ {
			result = append(result, steps...)
		}
	}
	if most == unbounded {
		result = append(result, orSkip(len(steps)+2))
		result = append(result, steps...)
		return append(result, skip(-(len(steps) + 1)))
	}
	for left := int(most - least); left > 0; left-- {
		result = append(result, orSkip(left*(len(steps)+1)))
		result = append(result, steps...)
	}
	return result
}

// readCount reads a quantifier's bounds. A lazy one's ? changes which match is found, never whether there is one.
func (c *compiler) readCount() (least, most int64) {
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

func (c *compiler) readBraces() (least, most int64) {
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

func (c *compiler) readNumber() (number int64, found bool) {
	start := c.at
	for c.peek() >= '0' && c.peek() <= '9' {
		number = min(number*10+int64(c.peek()-'0'), 1_000_000_000)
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
		return c.takeOf(nil, true)
	case next == '.':
		return c.takeOf(lineFeed, true)
	case next == '[':
		return c.readClass()
	case next == '\\':
		return c.readEscape()
	case next == ']' && c.classHeldBracket:
		c.refuse(`']' after a character class that holds '[' (write \[ and \])`)
	}
	return c.one(next)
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
		return c.takeOf(c.ranges(members(shorthands[next])), false)
	case 'D', 'W', 'S':
		c.at++
		return c.takeOf(c.ranges(members(shorthands[next+'a'-'A'])), true)
	}
	return c.one(c.readEscaped())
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
	return c.takeOf(c.ranges(written), negated)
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

// cases gives every character that has other cases, with all of them, by Unicode's simple case folding.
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

func inEveryCase(ranges []runeRange) []runeRange {
	result := slices.Clone(ranges)
	add := func(letters []rune) {
		for _, letter := range letters {
			result = append(result, runeRange{letter, letter})
		}
	}
	for _, r := range ranges {
		if int(r.high-r.low) < len(cases()) {
			for c := r.low; c <= r.high; c++ {
				add(cases()[c])
			}
			continue
		}
		for c, same := range cases() {
			if r.low <= c && c <= r.high {
				add(same)
			}
		}
	}
	return merged(result)
}

var lineFeed = []runeRange{{'\n', '\n'}}
var wordRanges = []runeRange{{'0', '9'}, {'A', 'Z'}, {'_', '_'}, {'a', 'z'}}

// neighbour is what an assertion asks of the character beside it, or the edge where there is none.
type neighbour byte

const (
	edgeThere neighbour = iota
	lineFeedThere
	wordThere
	otherThere
)

func neighbourOf(c rune) neighbour {
	switch {
	case c == noRune:
		return edgeThere
	case c == '\n':
		return lineFeedThere
	case holds(wordRanges, c):
		return wordThere
	}
	return otherThere
}

func isTrue(a assertion, before, after neighbour) bool {
	switch a {
	case atStart:
		return before == edgeThere
	case atEnd:
		return after == edgeThere
	case atLineStart:
		return before == edgeThere || before == lineFeedThere
	case atLineEnd:
		return after == edgeThere || after == lineFeedThere
	default:
		return ((before == wordThere) != (after == wordThere)) == (a == atBoundary)
	}
}

// matchState is every step a test could be at between two characters, and where each kind of character leads from there.
type matchState struct {
	steps  []int
	before neighbour
	next   []*matchState
}

var matched = &matchState{}

// matchStates is what a pattern keeps between tests. One test at a time uses it.
type matchStates struct {
	byKey map[string]*matchState
	size  int
}

type matcher struct {
	steps []step
	// lowest is the lowest character of each kind: the pattern tells no two characters of one kind apart.
	lowest []rune
	ascii  [128]int
	// kept holds a *matchStates for each test that has run at the same time as others.
	kept sync.Pool
}

func newMatcher(steps []step, edges []rune) *matcher {
	slices.Sort(edges)
	m := &matcher{steps: steps, lowest: slices.Compact(edges)}
	for c := range m.ascii {
		m.ascii[c] = m.kindOf(rune(c))
	}
	return m
}

func (m *matcher) kindOf(c rune) int {
	return sort.Search(len(m.lowest), func(i int) bool { return m.lowest[i] > c }) - 1
}

func (m *matcher) matches(input string) bool {
	states, found := m.kept.Get().(*matchStates)
	if !found {
		states = &matchStates{byKey: map[string]*matchState{}}
	}
	defer m.kept.Put(states)
	state := m.stateOf(states, []int{0}, edgeThere)
	move := func(kind int) {
		if next := state.next[kind]; next != nil {
			state = next
		} else {
			state = m.advance(states, state, kind)
		}
	}
	for _, c := range input {
		if c < 128 {
			move(m.ascii[c])
		} else {
			move(m.kindOf(c))
		}
		if state == matched {
			return true
		}
	}
	move(len(m.lowest))
	return state == matched
}

func (m *matcher) stateOf(states *matchStates, steps []int, before neighbour) *matchState {
	key := []byte{byte(before)}
	for _, i := range steps {
		key = binary.LittleEndian.AppendUint16(key, uint16(i))
	}
	state := states.byKey[string(key)]
	if state == nil {
		state = &matchState{steps, before, make([]*matchState, len(m.lowest)+1)}
		states.byKey[string(key)] = state
		states.size += len(steps) + len(state.next)
	}
	return state
}

func (m *matcher) advance(states *matchStates, state *matchState, kind int) *matchState {
	c := noRune
	if kind < len(m.lowest) {
		c = m.lowest[kind]
	}
	after := neighbourOf(c)
	reached, atEnd := m.reach(state, after)
	if atEnd {
		state.next[kind] = matched
		return matched
	}
	following := []int{0}
	for _, i := range reached {
		if c != noRune && m.steps[i].takes(c) {
			following = append(following, i+1)
		}
	}
	slices.Sort(following)
	if states.size > maxKept {
		*states = matchStates{byKey: map[string]*matchState{}}
		return m.stateOf(states, following, after)
	}
	state.next[kind] = m.stateOf(states, following, after)
	return state.next[kind]
}

// reach gives each step that takes a character and is reached from a state, or true where the pattern's end is.
func (m *matcher) reach(state *matchState, after neighbour) (reached []int, atEnd bool) {
	seen := make([]bool, len(m.steps)+1)
	pending := slices.Clone(state.steps)
	for len(pending) > 0 {
		i := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if seen[i] {
			continue
		}
		seen[i] = true
		if i == len(m.steps) {
			return nil, true
		}
		switch s := &m.steps[i]; s.kind {
		case stepTake:
			reached = append(reached, i)
		case stepSkip:
			pending = append(pending, i+s.distance)
		case stepOrSkip:
			pending = append(pending, i+s.distance, i+1)
		case stepAssert:
			if isTrue(s.assertion, state.before, after) {
				pending = append(pending, i+1)
			}
		}
	}
	return reached, false
}

// compilePattern compiles a pattern to its test, or raises an *Error naming what puts it outside the subset.
func compilePattern(pattern string) func(input string) bool {
	c := &compiler{pattern: pattern, characters: []rune(pattern), edges: []rune{0}}
	if len(c.characters) > maxLength {
		c.refuse("more than %d characters", maxLength)
	}
	c.readFlags()
	c.addEdges(lineFeed)
	c.addEdges(wordRanges)
	if read := c.readWhole(); read != nil {
		return read.matches
	}
	return newMatcher(c.readAlternatives(), c.edges).matches
}
