import struct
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

    def term(self):
        token = self.token()
        kind = token[0]
        if kind == "x":
            return text(token)
        if kind == "d":
            return struct.unpack(">d", bytes.fromhex(token[1:]))[0]
        if kind in "tf":
            return kind == "t"
        if kind == "l":
            return self.many(self.term)
        if kind == "r":
            return expression.Ref(text(self.token()))
        if kind == "n":
            return {"type": text(self.token()), **dict(self.many(lambda: (text(self.token()), self.term())))}
        raise TypeError(f"no term starts with {token}")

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


def hexed(value):
    return "x" + value.encode("utf-8").hex()


def written(value):
    if isinstance(value, str):
        return hexed(value)
    if isinstance(value, list):
        return " ".join(["l", str(len(value)), *map(written, value)])
    if isinstance(value, expression.Ref):
        return f"r {hexed(value.ref)}"
    return "nan" if value != value else "d" + struct.pack(">d", value).hex()


def reference(uri):
    return "-" if uri is None else hexed(uri)


def traced(trace):
    children = trace.children or []
    head = [hexed(trace.type), written(trace.value), reference(trace.left_ref), reference(trace.right_ref), str(len(children))]
    return " ".join([*head, *map(traced, children)])


VARIABLE = "kanonak.org/transformations/VarRef"
SAME = "example.org/host/Same"


class Disagreement(Exception):
    pass


def attempt(run):
    try:
        return run()
    except expression.ExpressionError:
        return None


def evaluated(reader):
    bound = dict(reader.many(lambda: (text(reader.token()), reader.term())))
    reached = lambda: dict(reader.many(lambda: (text(reader.token()), reader.many(lambda: text(reader.token())))))
    closures = dict(reader.many(lambda: (text(reader.token()), reached())))
    tree = reader.term()

    def variable(node):
        if node["type"] != VARIABLE or node.get("varName") not in bound:
            raise expression.ExpressionError("the host has no such leaf")
        return bound[node["varName"]]

    def resolve(node, context, again):
        if node["type"] != SAME:
            return variable(node)
        if not isinstance(node.get("of"), dict):
            raise expression.ExpressionError("Same is missing of")
        return again(node["of"], context)

    def resolve_ref(node, context):
        value = variable(node)
        if not isinstance(value, expression.Ref):
            raise expression.ExpressionError("the variable is no reference")
        return value.ref

    options = expression.EvalOptions(closures=closures, resolve_ref=resolve_ref)
    value = attempt(lambda: expression.evaluate(tree, None, resolve, options))
    trace = attempt(lambda: expression.explain(tree, None, resolve, options))
    if (value is None) != (trace is None):
        raise Disagreement
    if trace is None:
        return "!"
    if written(value) != written(trace.value) or attempt(lambda: expression.align(tree, trace)) is None:
        raise Disagreement
    return encode(traced(trace))


def result(line):
    reader = Reader(line.split(" "))
    what = reader.token()
    if what == "matches":
        test = expression.compile_matches(text(reader.token()))
        return encode("".join(reader.many(lambda: "1" if test(text(reader.token())) else "0")))
    if what == "lexical":
        return encode(canonical.canonical_scalar_lexical(canonical.Carrier(reader.token()), text(reader.token())))
    if what in ("evaluate", "near"):
        return evaluated(reader)
    if what == "concat":
        return encode(written(expression.concat(reader.many(lambda: expression.ConcatPart(text(reader.token()), reader.term())))))
    if what == "normalize":
        kind = text(reader.token())
        return encode(expression.normalize(text(reader.token()), kind))
    package = canonical.Package(reader.many(lambda: canonical.Subject(text(reader.token()), reader.statements())))
    return f"{encode(canonical.canonical_form(package))} {canonical.canonical_hash(package)}"


def outcome(line):
    try:
        return result(line)
    except Exception as error:
        refusal = ValueError if line.startswith(("lexical ", "form ")) else expression.ExpressionError
        return "!" if type(error) is refusal else f"?{type(error).__name__}"


lines = Path(sys.argv[1]).read_text("utf-8").splitlines()
Path(sys.argv[2]).write_text("".join(outcome(line) + "\n" for line in lines), "utf-8")
