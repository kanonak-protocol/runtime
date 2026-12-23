import sys
from pathlib import Path

for library in ("kanonak-canonical", "kanonak-expression"):
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / library / "python"))

import kanonak_canonical as canonical
import kanonak_expression as expression


def text(token):
    return bytes.fromhex(token[1:]).decode("utf-8")


def encode(value):
    return "=" + value.encode("utf-8").hex()


class Reader:
    def __init__(self, tokens):
        self.tokens = iter(tokens)

    def token(self):
        return next(self.tokens)

    def many(self, read):
        return [read() for _ in range(int(self.token()))]

    def statements(self):
        return self.many(lambda: canonical.Statement(text(self.token()), self.value()))

    def value(self):
        kind = self.token()
        if kind == "l":
            carrier, lexical = canonical.carrier_of(text(self.token())), text(self.token())
            return canonical.RawScalar(lexical) if carrier is None else canonical.TypedScalar(carrier, lexical)
        if kind == "w":
            return canonical.RawScalar(text(self.token()))
        if kind == "r":
            return canonical.Reference(text(self.token()))
        if kind == "e":
            name = self.token()
            return canonical.Embedded(None if name == "-" else text(name), self.statements())
        if kind == "i":
            return canonical.KList(self.many(self.value))
        raise TypeError(f"no value starts with {kind}")


def result(line):
    reader = Reader(line.split(" "))
    what = reader.token()
    if what == "matches":
        test = expression.compile_matches(text(reader.token()))
        return encode("".join(reader.many(lambda: "1" if test(text(reader.token())) else "0")))
    if what == "lexical":
        return encode(canonical.canonical_scalar_lexical(canonical.Carrier(reader.token()), text(reader.token())))
    package = canonical.Package(reader.many(lambda: canonical.Subject(text(reader.token()), reader.statements())))
    return f"{encode(canonical.canonical_form(package))} {canonical.canonical_hash(package)}"


def outcome(line):
    try:
        return result(line)
    except Exception as error:
        return "!" if type(error) in (ValueError, expression.ExpressionError) else f"?{type(error).__name__}"


lines = Path(sys.argv[1]).read_text("utf-8").splitlines()
Path(sys.argv[2]).write_text("".join(outcome(line) + "\n" for line in lines), "utf-8")
