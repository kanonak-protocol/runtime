// The pattern language of `Matches`, compiled here rather than by NSRegularExpression, so that every port reads a
// pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
//
// A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps every
// step it could be at, and moves them all on by one character at a time, so it never goes back over the text. Where a set
// of steps leads is kept, so that the same characters again cost one look-up each.

import Foundation

/// A pattern's steps once its counts are written out: `a{3}` is three. A larger one is refused.
private let maxSteps = 10_000

/// A pattern's own length, which bounds the work of compiling it. A longer one is refused.
private let maxLength = 10_000

/// How much a pattern keeps of where its steps lead, counted in steps and characters. Past it, it starts afresh.
private let maxKept = 100_000

private typealias Scalar = Unicode.Scalar
/// A run of code points.
private typealias Range = ClosedRange<UInt32>

private let punctuation = Set(".*+?()[]{}|^$\\/".unicodeScalars)
private let shorthands: [Scalar: String] = ["d": "0-9", "w": "0-9A-Za-z_", "s": " \t\n\r\u{0C}\u{0B}"]
private let controls: [Scalar: Scalar] = ["n": "\n", "r": "\r", "t": "\t", "f": "\u{0C}", "v": "\u{0B}"]

private enum Assertion {
    case start, end, lineStart, lineEnd, boundary, notBoundary
}

private struct Take {
    let ranges: [Range]
    let negated: Bool

    func takes(_ c: UInt32) -> Bool { holds(ranges, c) != negated }
}

/// A whole text of one repeated character, such as a length limit, `^.{0,4000}$`: its count has no limit.
private struct Whole {
    let step: Take
    let least: Int64
    let most: Int64?

    func matches(_ input: String) -> Bool {
        var count: Int64 = 0
        for c in input.unicodeScalars {
            if count == most || !step.takes(c.value) { return false }
            count += 1
        }
        return count >= least
    }
}

private enum Step {
    case take(Take)
    case assert(Assertion)
    case orSkip(Int)
    case skip(Int)
}

/// One character of a class as written: a bare `-` may make a range, and a first `]` or a `\-` may not start one.
private struct Member {
    enum Role { case plain, dash, neverFirst }

    let character: Scalar
    let role: Role
}

private func members(_ written: String) -> [Member] {
    written.unicodeScalars.map { Member(character: $0, role: $0 == "-" ? .dash : .plain) }
}

private func holds(_ ranges: [Range], _ c: UInt32) -> Bool {
    var low = 0
    var high = ranges.count
    while low < high {
        let middle = (low + high) / 2
        if ranges[middle].upperBound < c { low = middle + 1 } else { high = middle }
    }
    return low < ranges.count && ranges[low].lowerBound <= c
}

private struct Compiler {
    struct Group {
        var alternatives: [[Step]] = []
        var sequence: [Step] = []
    }

    let characters: [Scalar]
    let refusal: (String) -> Error
    var at = 0
    var flags = Set<Scalar>()
    var classHeldBracket = false
    /// Where one of the pattern's ranges starts, or the character after one ends.
    var edges: Set<UInt32> = [0]

    init(_ pattern: String, _ refusal: @escaping (String) -> Error) {
        characters = Array(pattern.unicodeScalars)
        self.refusal = refusal
        addEdges(lineFeed)
        addEdges(wordRanges)
    }

    mutating func addEdges(_ ranges: [Range]) {
        for range in ranges { edges.formUnion([range.lowerBound, range.upperBound + 1]) }
    }

    mutating func takeOf(_ ranges: [Range], negated: Bool = false) -> Step {
        let ranges = merged(flags.contains("i") ? inEveryCase(ranges) : ranges)
        addEdges(ranges)
        return .take(Take(ranges: ranges, negated: negated))
    }

    mutating func one(_ c: Scalar) -> Step { takeOf([c.value...c.value]) }

    /// Reads the pattern as a whole, or gives nil and reads nothing.
    mutating func readWhole() throws -> Whole? {
        let start = at
        let quantifiers: Set<Scalar> = ["*", "+", "?", "{"]
        if !flags.contains("m"), take("^"), let first = next, !quantifiers.contains(first), !["(", "|", ")"].contains(first),
            case .take(let step) = try readOne(), let second = next, quantifiers.contains(second) {
            let (least, most) = try readCount()
            if take("$") && next == nil { return Whole(step: step, least: least, most: most) }
        }
        at = start
        classHeldBracket = false
        return nil
    }

    var next: Scalar? { at < characters.count ? characters[at] : nil }

    mutating func take(_ character: Scalar) -> Bool {
        guard next == character else { return false }
        at += 1
        return true
    }

    mutating func readFlags() throws {
        guard characters.starts(with: ["(", "?"]) else { return }
        let written = characters[2...].prefix { $0 == "i" || $0 == "m" || $0 == "s" }
        guard !written.isEmpty, written.endIndex < characters.count, characters[written.endIndex] == ")" else { return }
        flags = Set(written)
        guard flags.count == written.count else {
            throw refusal("repeated flag in prefix (?\(String(String.UnicodeScalarView(written))))")
        }
        at = written.endIndex + 1
    }

    /// Reads to the end with a list of the groups still open, never by recursion, so no nesting is too deep.
    mutating func readAlternatives() throws -> [Step] {
        var open: [Group] = []
        var current = Group()
        var last: [Step]?
        var repeated = false
        while true {
            let c = next
            if c == "*" || c == "+" || c == "?" || c == "{" {
                let (least, most) = try readCount()
                guard let steps = last else { throw refusal("nothing to repeat") }
                if repeated && (c == "+" || c == "{") { throw refusal("'\(c!)' after a quantifier") }
                last = try repeating(steps, least, most)
                repeated = true
                continue
            }
            if let steps = last {
                if !current.sequence.isEmpty { try bounded(Int64(current.sequence.count + steps.count)) }
                current.sequence += steps
            }
            last = nil
            repeated = false
            if c == nil {
                guard open.isEmpty else { throw refusal("'(' without a ')'") }
                return try either(current)
            } else if take("(") {
                if take("?") && !take(":") { throw refusal("group construct (?\(next.map(String.init) ?? "")") }
                open.append(current)
                current = Group()
            } else if take("|") {
                current.alternatives.append(current.sequence)
                current.sequence = []
            } else if take(")") {
                guard let outer = open.popLast() else { throw refusal("')' without a '('") }
                last = try either(current)
                current = outer
            } else {
                last = [try readOne()]
            }
        }
    }

    func bounded(_ steps: Int64) throws {
        if steps > maxSteps { throw refusal("more than \(maxSteps) steps once its counts are written out") }
    }

    func either(_ group: Group) throws -> [Step] {
        if group.alternatives.isEmpty { return group.sequence }
        let size = group.alternatives.reduce(group.sequence.count) { $0 + $1.count + 2 }
        try bounded(Int64(size))
        var result: [Step] = []
        result.reserveCapacity(size)
        for steps in group.alternatives {
            result.append(.orSkip(steps.count + 2))
            result += steps
            result.append(.skip(size - result.count))
        }
        return result + group.sequence
    }

    func repeating(_ steps: [Step], _ least: Int64, _ most: Int64?) throws -> [Step] {
        let length = Int64(steps.count)
        let size = least * length + (most.map { ($0 - least) * (length + 1) } ?? length + 2)
        try bounded(size)
        var result: [Step] = []
        result.reserveCapacity(Int(size))
        if !steps.isEmpty { for _ in 0..<least { result += steps } }
        guard let most = most else {
            result.append(.orSkip(steps.count + 2))
            result += steps
            result.append(.skip(-(steps.count + 1)))
            return result
        }
        for left in stride(from: Int(most - least), to: 0, by: -1) {
            result.append(.orSkip(left * (steps.count + 1)))
            result += steps
        }
        return result
    }

    /// A quantifier's bounds. A lazy one's `?` changes which match is found, never whether there is one.
    mutating func readCount() throws -> (least: Int64, most: Int64?) {
        let count: (Int64, Int64?)
        if take("*") {
            count = (0, nil)
        } else if take("+") {
            count = (1, nil)
        } else if take("?") {
            count = (0, 1)
        } else {
            count = try readBraces()
        }
        _ = take("?")
        return count
    }

    mutating func readBraces() throws -> (Int64, Int64?) {
        let bare = "bare '{' that is not a quantifier (write \\{)"
        _ = take("{")
        guard let least = try readNumber() else { throw refusal(bare) }
        let most = take(",") ? try readNumber() : least
        guard take("}") else { throw refusal(bare) }
        if let most = most, most < least { throw refusal("a count whose most is under its least") }
        return (least, most)
    }

    mutating func readNumber() throws -> Int64? {
        let start = at
        var number: Int64 = 0
        while let c = next, c >= "0", c <= "9" {
            number = min(number * 10 + Int64(c.value - 48), 1_000_000_000)
            at += 1
        }
        if at - start > 1 && characters[start] == "0" { throw refusal("a count that starts with 0") }
        return at == start ? nil : number
    }

    mutating func readOne() throws -> Step {
        let c = characters[at]
        at += 1
        switch c {
        case "^": return .assert(flags.contains("m") ? .lineStart : .start)
        case "$": return .assert(flags.contains("m") ? .lineEnd : .end)
        case ".": return takeOf(flags.contains("s") ? [] : lineFeed, negated: true)
        case "[": return try readClass()
        case "\\": return try readEscape()
        case "]" where classHeldBracket:
            throw refusal("']' after a character class that holds '[' (write \\[ and \\])")
        default: return one(c)
        }
    }

    mutating func readEscape() throws -> Step {
        switch next {
        case "b", "B":
            defer { at += 1 }
            return .assert(next == "b" ? .boundary : .notBoundary)
        case "-":
            throw refusal("\\- outside a character class")
        case "d", "w", "s":
            defer { at += 1 }
            return takeOf(try ranges(members(shorthands[next!]!)))
        case "D", "W", "S":
            defer { at += 1 }
            return takeOf(try ranges(members(shorthands[Scalar(UInt8(next!.value) + 32)]!)), negated: true)
        default:
            return one(try readEscaped())
        }
    }

    /// The character an escape stands for, after its backslash: a control, `\xHH`, or punctuation.
    mutating func readEscaped() throws -> Scalar {
        guard let c = next else { throw refusal("trailing backslash") }
        at += 1
        if let control = controls[c] { return control }
        if c == "x" {
            guard at + 1 < characters.count, let high = hexDigit(characters[at]), let low = hexDigit(characters[at + 1]) else {
                throw refusal("\\x escape must be \\xHH")
            }
            at += 2
            return Scalar(high * 16 + low)
        }
        guard punctuation.contains(c) else { throw refusal("escape \\\(c)") }
        return c
    }

    func hexDigit(_ c: Scalar) -> UInt8? {
        switch c {
        case "0"..."9": return UInt8(c.value - 48)
        case "a"..."f": return UInt8(c.value - 87)
        case "A"..."F": return UInt8(c.value - 55)
        default: return nil
        }
    }

    mutating func readClass() throws -> Step {
        let negated = take("^")
        let start = at
        var written: [Member] = []
        var holdsBracket = false
        while next != "]" || at == start {
            guard let c = next else { throw refusal("unterminated character class") }
            at += 1
            if c == "\\" {
                written += try readClassEscape()
                continue
            }
            if (c == "&" || c == "-" || c == "~") && next == c { throw refusal("\(c)\(c) inside a character class") }
            if c == "[" && next == ":" { throw refusal("POSIX class [[:…:]]") }
            holdsBracket = holdsBracket || c == "["
            written.append(Member(character: c, role: c == "-" ? .dash : c == "]" ? .neverFirst : .plain))
        }
        if holdsBracket && characters[start] == "]" {
            throw refusal("a character class that starts with ']' and holds '['")
        }
        classHeldBracket = classHeldBracket || holdsBracket
        at += 1
        return takeOf(try ranges(written), negated: negated)
    }

    mutating func readClassEscape() throws -> [Member] {
        if let c = next, let shorthand = shorthands[c] {
            at += 1
            return members(shorthand)
        }
        if take("-") { return [Member(character: "-", role: .neverFirst)] }
        return [Member(character: try readEscaped(), role: .plain)]
    }

    func ranges(_ written: [Member]) throws -> [Range] {
        var all: [Range] = []
        var i = 0
        while i < written.count {
            let low = written[i]
            if i + 2 < written.count && written[i + 1].role == .dash {
                if low.role == .neverFirst { throw refusal("a character range that starts with a first ']' or with \\-") }
                i += 2
            }
            let high = written[i].character
            guard low.character <= high else { throw refusal("a character range out of order") }
            all.append(low.character.value...high.value)
            i += 1
        }
        return all
    }
}

private func merged(_ ranges: [Range]) -> [Range] {
    var merged: [Range] = []
    for range in ranges.sorted(by: { $0.lowerBound < $1.lowerBound }) {
        if let last = merged.last, range.lowerBound <= last.upperBound + 1 {
            merged[merged.count - 1] = last.lowerBound...max(last.upperBound, range.upperBound)
        } else {
            merged.append(range)
        }
    }
    return merged
}

/// Every character that has other cases, with all of them, by Unicode's simple case folding.
private let cases: [UInt32: [UInt32]] = {
    var same: [UInt32: [UInt32]] = [:]
    for run in folding {
        for i in 0..<run[1] {
            let letter = run[0] + i * run[2]
            same[letter - run[3], default: [letter - run[3]]].append(letter)
        }
    }
    var result: [UInt32: [UInt32]] = [:]
    for letters in same.values { for letter in letters { result[letter] = letters } }
    return result
}()

private func inEveryCase(_ ranges: [Range]) -> [Range] {
    var result = ranges
    for range in ranges {
        if range.count < cases.count {
            for c in range { result += (cases[c] ?? []).map { $0...$0 } }
        } else {
            for (c, same) in cases where range.contains(c) { result += same.map { $0...$0 } }
        }
    }
    return result
}

private let lineFeed: [Range] = [0x0A...0x0A]
private let wordRanges: [Range] = [0x30...0x39, 0x41...0x5A, 0x5F...0x5F, 0x61...0x7A]

/// What an assertion asks of the character beside it, or the edge where there is none.
private enum Neighbour {
    case edge, lineFeed, word, other

    init(_ c: UInt32?) {
        guard let c = c else {
            self = .edge
            return
        }
        self = c == 0x0A ? .lineFeed : holds(wordRanges, c) ? .word : .other
    }

    var endsLine: Bool { self == .edge || self == .lineFeed }
}

private func isTrue(_ assertion: Assertion, _ before: Neighbour, _ after: Neighbour) -> Bool {
    switch assertion {
    case .start: return before == .edge
    case .end: return after == .edge
    case .lineStart: return before.endsLine
    case .lineEnd: return after.endsLine
    case .boundary: return (before == .word) != (after == .word)
    case .notBoundary: return (before == .word) == (after == .word)
    }
}

/// Every step a test could be at between two characters.
private struct State: Hashable {
    let steps: [Int]
    let before: Neighbour
}

private let unknown = -1
private let matched = -2

/// What a pattern keeps between tests. One test at a time uses it.
private struct States {
    var all: [State] = []
    var places: [State: Int] = [:]
    /// Where each kind of character leads from each state, the end of the text last.
    var next: [Int] = []
    var steps = 0
}

private final class Automaton {
    private let steps: [Step]
    /// The lowest character of each kind: the pattern tells no two characters of one kind apart.
    private let lowest: [UInt32]
    private var ascii: [Int] = []
    private let lock = NSLock()
    /// One for each test that has run at the same time as others.
    private var kept: [States] = []

    init(_ steps: [Step], _ edges: Set<UInt32>) {
        self.steps = steps
        lowest = edges.sorted()
        ascii = (0..<128).map { kind(of: $0) }
    }

    func matches(_ input: String) -> Bool {
        lock.lock()
        var states = kept.popLast() ?? States()
        lock.unlock()
        let found = run(&states, input)
        lock.lock()
        kept.append(states)
        lock.unlock()
        return found
    }

    private func run(_ states: inout States, _ input: String) -> Bool {
        var state = place(of: State(steps: [0], before: .edge), &states)
        for c in input.unicodeScalars {
            state = after(state, c.value < 128 ? ascii[Int(c.value)] : kind(of: c.value), &states)
            if state == matched { return true }
        }
        return after(state, lowest.count, &states) == matched
    }

    private func kind(of c: UInt32) -> Int {
        var low = 0
        var high = lowest.count
        while high - low > 1 {
            let middle = (low + high) / 2
            if lowest[middle] <= c { low = middle } else { high = middle }
        }
        return low
    }

    private func after(_ state: Int, _ kind: Int, _ states: inout States) -> Int {
        let next = states.next[state * (lowest.count + 1) + kind]
        return next == unknown ? advance(state, kind, &states) : next
    }

    private func place(of state: State, _ states: inout States) -> Int {
        if let place = states.places[state] { return place }
        states.places[state] = states.all.count
        states.all.append(state)
        states.next += Array(repeating: unknown, count: lowest.count + 1)
        states.steps += state.steps.count
        return states.all.count - 1
    }

    private func advance(_ state: Int, _ kind: Int, _ states: inout States) -> Int {
        let slot = state * (lowest.count + 1) + kind
        let c = kind < lowest.count ? lowest[kind] : nil
        let after = Neighbour(c)
        guard let reached = reach(states.all[state], after) else {
            states.next[slot] = matched
            return matched
        }
        let taken = reached.filter { i in
            guard let c = c, case .take(let step) = steps[i] else { return false }
            return step.takes(c)
        }
        let following = State(steps: [0] + taken.map { $0 + 1 }.sorted(), before: after)
        if states.next.count + states.steps > maxKept {
            states = States()
            return place(of: following, &states)
        }
        let next = place(of: following, &states)
        states.next[slot] = next
        return next
    }

    /// Each step that takes a character and is reached from a state, or nil where the pattern's end is.
    private func reach(_ state: State, _ after: Neighbour) -> [Int]? {
        var reached: [Int] = []
        var seen = Array(repeating: false, count: steps.count + 1)
        var pending = state.steps
        while let i = pending.popLast() {
            if seen[i] { continue }
            seen[i] = true
            if i == steps.count { return nil }
            switch steps[i] {
            case .take: reached.append(i)
            case .skip(let distance): pending.append(i + distance)
            case .orSkip(let distance):
                pending.append(i + distance)
                pending.append(i + 1)
            case .assert(let assertion): if isTrue(assertion, state.before, after) { pending.append(i + 1) }
            }
        }
        return reached
    }
}

/// Compiles a pattern to its test, or throws what `refusal` makes of what puts it outside the subset.
func compilePattern(_ pattern: String, refusal: @escaping (String) -> Error) throws -> (String) -> Bool {
    var compiler = Compiler(pattern, refusal)
    if compiler.characters.count > maxLength { throw refusal("more than \(maxLength) characters") }
    try compiler.readFlags()
    if let whole = try compiler.readWhole() { return whole.matches }
    return Automaton(try compiler.readAlternatives(), compiler.edges).matches
}
