// The pattern language of `Matches`, compiled here rather than by NSRegularExpression, so that every port reads a
// pattern the same way and tests it in time proportional to the text's length times the pattern's steps.
//
// A compiled pattern is a list of steps, each naming the steps that may follow it by their distance. A test keeps every
// step it could be at, and moves them all on by one character at a time, so it never goes back over the text.

/// A pattern's steps once its counts are written out: `a{3}` is three. A larger one is refused.
private let maxSteps = 10_000

private typealias Scalar = Unicode.Scalar

private let punctuation = Set(".*+?()[]{}|^$\\/".unicodeScalars)
private let shorthands: [Scalar: String] = ["d": "0-9", "w": "0-9A-Za-z_", "s": " \t\n\r\u{0C}\u{0B}"]
private let controls: [Scalar: Scalar] = ["n": "\n", "r": "\r", "t": "\t", "f": "\u{0C}", "v": "\u{0B}"]

private enum Assertion {
    case start, end, lineStart, lineEnd, boundary, notBoundary
}

private enum Step {
    case take(ranges: [ClosedRange<Scalar>], negated: Bool)
    case assert(Assertion)
    case orSkip(Int)
    case skip(Int)

    static func one(_ c: Scalar) -> Step { .take(ranges: [c...c], negated: false) }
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

private func holds(_ ranges: [ClosedRange<Scalar>], _ c: Scalar) -> Bool {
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

    init(_ pattern: String, _ refusal: @escaping (String) -> Error) {
        characters = Array(pattern.unicodeScalars)
        self.refusal = refusal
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
                if !current.sequence.isEmpty { try bounded(current.sequence.count + steps.count) }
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

    func bounded(_ steps: Int) throws {
        if steps > maxSteps { throw refusal("more than \(maxSteps) steps once its counts are written out") }
    }

    func either(_ group: Group) throws -> [Step] {
        if group.alternatives.isEmpty { return group.sequence }
        let size = group.alternatives.reduce(group.sequence.count) { $0 + $1.count + 2 }
        try bounded(size)
        var result: [Step] = []
        result.reserveCapacity(size)
        for steps in group.alternatives {
            result.append(.orSkip(steps.count + 2))
            result += steps
            result.append(.skip(size - result.count))
        }
        return result + group.sequence
    }

    func repeating(_ steps: [Step], _ least: Int, _ most: Int?) throws -> [Step] {
        let optional = most.map { ($0 - least) * (steps.count + 1) } ?? steps.count + 2
        try bounded(least * steps.count + optional)
        var result: [Step] = []
        result.reserveCapacity(least * steps.count + optional)
        if !steps.isEmpty { for _ in 0..<least { result += steps } }
        guard let most = most else {
            result.append(.orSkip(steps.count + 2))
            result += steps
            result.append(.skip(-(steps.count + 1)))
            return result
        }
        for left in stride(from: most - least, to: 0, by: -1) {
            result.append(.orSkip(left * (steps.count + 1)))
            result += steps
        }
        return result
    }

    /// A quantifier's bounds. A lazy one's `?` changes which match is found, never whether there is one.
    mutating func readCount() throws -> (least: Int, most: Int?) {
        let count: (Int, Int?)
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

    mutating func readBraces() throws -> (Int, Int?) {
        let bare = "bare '{' that is not a quantifier (write \\{)"
        _ = take("{")
        guard let least = try readNumber() else { throw refusal(bare) }
        let most = take(",") ? try readNumber() : least
        guard take("}") else { throw refusal(bare) }
        if let most = most, most < least { throw refusal("a count whose most is under its least") }
        return (least, most)
    }

    mutating func readNumber() throws -> Int? {
        let start = at
        var number = 0
        while let c = next, c >= "0", c <= "9" {
            number = min(number * 10 + Int(c.value - 48), 1_000_000_000)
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
        case ".": return .take(ranges: flags.contains("s") ? [] : ["\n"..."\n"], negated: true)
        case "[": return try readClass()
        case "\\": return try readEscape()
        case "]" where classHeldBracket:
            throw refusal("']' after a character class that holds '[' (write \\[ and \\])")
        default: return .one(c)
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
            return .take(ranges: try ranges(members(shorthands[next!]!)), negated: false)
        case "D", "W", "S":
            defer { at += 1 }
            return .take(ranges: try ranges(members(shorthands[Scalar(UInt8(next!.value) + 32)]!)), negated: true)
        default:
            return .one(try readEscaped())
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
        return .take(ranges: try ranges(written), negated: negated)
    }

    mutating func readClassEscape() throws -> [Member] {
        if let c = next, let shorthand = shorthands[c] {
            at += 1
            return members(shorthand)
        }
        if take("-") { return [Member(character: "-", role: .neverFirst)] }
        return [Member(character: try readEscaped(), role: .plain)]
    }

    func ranges(_ written: [Member]) throws -> [ClosedRange<Scalar>] {
        var all: [ClosedRange<Scalar>] = []
        var i = 0
        while i < written.count {
            let low = written[i]
            if i + 2 < written.count && written[i + 1].role == .dash {
                if low.role == .neverFirst { throw refusal("a character range that starts with a first ']' or with \\-") }
                i += 2
            }
            let high = written[i].character
            guard low.character <= high else { throw refusal("a character range out of order") }
            all.append(low.character...high)
            i += 1
        }
        all.sort { $0.lowerBound < $1.lowerBound }
        var merged: [ClosedRange<Scalar>] = []
        for range in all {
            if let last = merged.last, range.lowerBound <= last.upperBound {
                merged[merged.count - 1] = last.lowerBound...max(last.upperBound, range.upperBound)
            } else {
                merged.append(range)
            }
        }
        return merged
    }
}

/// Every character's letters of the other cases, itself among them, by Unicode's simple case folding.
private let cases: [Scalar: [Scalar]] = {
    var same: [Scalar: [Scalar]] = [:]
    for run in folding {
        for i in 0..<run[1] {
            let letter = Scalar(run[0] + i * run[2])!
            let folded = Scalar(letter.value - run[3])!
            same[folded, default: [folded]].append(letter)
        }
    }
    var result: [Scalar: [Scalar]] = [:]
    for letters in same.values { for letter in letters { result[letter] = letters } }
    return result
}()

struct Matcher {
    private let steps: [Step]
    private let ignoresCase: Bool

    /// Compiles a pattern, or throws what `refusal` makes of what puts it outside the subset.
    init(_ pattern: String, refusal: @escaping (String) -> Error) throws {
        var compiler = Compiler(pattern, refusal)
        try compiler.readFlags()
        steps = try compiler.readAlternatives()
        ignoresCase = compiler.flags.contains("i")
    }

    func matches(_ input: String) -> Bool {
        var test = Test(steps: steps, text: Array(input.unicodeScalars))
        var current: [Int] = []
        var following: [Int] = []
        var at = 0
        while true {
            if test.reach(0, at, &current) { return true }
            if at == test.text.count { return false }
            let letters = ignoresCase ? cases[test.text[at]] : nil
            for i in current where takes(steps[i], test.text[at], letters) {
                if test.reach(i + 1, at + 1, &following) { return true }
            }
            swap(&current, &following)
            following.removeAll(keepingCapacity: true)
            at += 1
        }
    }

    private func takes(_ step: Step, _ c: Scalar, _ letters: [Scalar]?) -> Bool {
        guard case let .take(ranges, negated) = step else { return false }
        return (letters?.contains { holds(ranges, $0) } ?? holds(ranges, c)) != negated
    }
}

private struct Test {
    let steps: [Step]
    let text: [Scalar]
    var reachedAt: [Int]
    var pending: [Int] = []

    init(steps: [Step], text: [Scalar]) {
        self.steps = steps
        self.text = text
        reachedAt = Array(repeating: -1, count: steps.count + 1)
    }

    /// Adds each step that takes a character and is reached from `from`; true where the pattern's end is.
    mutating func reach(_ from: Int, _ at: Int, _ into: inout [Int]) -> Bool {
        pending.removeAll(keepingCapacity: true)
        pending.append(from)
        while let i = pending.popLast() {
            if reachedAt[i] == at { continue }
            reachedAt[i] = at
            if i == steps.count { return true }
            switch steps[i] {
            case .take: into.append(i)
            case .skip(let distance): pending.append(i + distance)
            case .orSkip(let distance):
                pending.append(i + distance)
                pending.append(i + 1)
            case .assert(let assertion): if isTrue(assertion, at) { pending.append(i + 1) }
            }
        }
        return false
    }

    func isTrue(_ assertion: Assertion, _ at: Int) -> Bool {
        switch assertion {
        case .start: return at == 0
        case .end: return at == text.count
        case .lineStart: return at == 0 || text[at - 1] == "\n"
        case .lineEnd: return at == text.count || text[at] == "\n"
        case .boundary: return isWord(at - 1) != isWord(at)
        case .notBoundary: return isWord(at - 1) == isWord(at)
        }
    }

    func isWord(_ at: Int) -> Bool {
        guard at >= 0 && at < text.count else { return false }
        switch text[at] {
        case "0"..."9", "A"..."Z", "_", "a"..."z": return true
        default: return false
        }
    }
}
