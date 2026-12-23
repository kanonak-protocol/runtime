from kanonak_wire import WireError, WireReader, WireWriter


def held_bytes(value):
    return "b" + bytes(value).hex()


def held_text(value):
    return "x" + value.encode("utf-8").hex()


def taken(argument):
    return bytes.fromhex(argument[1:])


READS = {
    "u8": lambda r, _: str(r.u8()),
    "u16": lambda r, _: str(r.u16_be()),
    "u32": lambda r, _: str(r.u32_be()),
    "uuid": lambda r, _: held_text(r.uuid()),
    "bytes": lambda r, n: held_bytes(r.bytes(int(n))),
    "utf8": lambda r, n: held_text(r.utf8(int(n))),
    "sized": lambda r, _: held_bytes(r.len_prefixed_bytes16()),
    "rest": lambda r, _: held_bytes(r.rest()),
    "remaining": lambda r, _: str(r.remaining()),
    "end": lambda r, _: r.expect_end() or ".",
}
WRITES = {
    "u8": lambda w, n: w.u8(int(n)),
    "u16": lambda w, n: w.u16_be(int(n)),
    "u32": lambda w, n: w.u32_be(int(n)),
    "uuid": lambda w, held: w.uuid(taken(held).decode("utf-8")),
    "bytes": lambda w, held: w.bytes(taken(held)),
    "utf8": lambda w, held: w.utf8(taken(held).decode("utf-8")),
    "sized": lambda w, held: w.len_prefixed_bytes16(taken(held)),
    "zeros": lambda w, n: w.len_prefixed_bytes16(bytes(int(n))),
}


def step(run, on, op):
    name, _, argument = op.partition(":")
    try:
        done = run[name](on, argument)
    except WireError as error:
        return f"!{error.kind}@{'-' if error.offset is None else error.offset}"
    return done if run is READS else "."


def wired(what, tokens):
    """Each step's value, or its error's kind and offset, and what a writer holds at the end."""
    if what == "wire-read":
        reader = WireReader(taken(tokens[0]))
        return " ".join(step(READS, reader, op) for op in tokens[1:])
    writer = WireWriter()
    steps = [step(WRITES, writer, op) for op in tokens]
    return " ".join([*steps, held_bytes(writer.to_bytes())])
