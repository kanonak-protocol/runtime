use kanonak_wire::{WireError, WireReader, WireWriter};

fn bytes(token: &str) -> Vec<u8> {
    (1..token.len()).step_by(2).map(|at| u8::from_str_radix(&token[at..at + 2], 16).unwrap()).collect()
}

fn hexed(kind: char, held: &[u8]) -> String {
    std::iter::once(kind.to_string()).chain(held.iter().map(|byte| format!("{byte:02x}"))).collect()
}

fn step<T>(done: Result<T, WireError>, show: impl Fn(T) -> String) -> String {
    match done {
        Ok(value) => show(value),
        Err(error) => format!("!{:?}@{}", error.kind, error.offset.map_or("-".to_owned(), |at| at.to_string())),
    }
}

fn read(reader: &mut WireReader, op: &str) -> String {
    let (name, argument) = op.split_once(':').unwrap_or((op, ""));
    match name {
        "u8" => step(reader.u8(), |v| v.to_string()),
        "u16" => step(reader.u16_be(), |v| v.to_string()),
        "u32" => step(reader.u32_be(), |v| v.to_string()),
        "uuid" => step(reader.uuid(), |v| hexed('x', v.as_bytes())),
        "bytes" => step(reader.bytes(argument.parse().unwrap()), |v| hexed('b', v)),
        "utf8" => step(reader.utf8(argument.parse().unwrap()), |v| hexed('x', v.as_bytes())),
        "sized" => step(reader.len_prefixed_bytes16(), |v| hexed('b', v)),
        "rest" => hexed('b', reader.rest()),
        "remaining" => reader.remaining().to_string(),
        "end" => step(reader.expect_end(), |()| ".".to_owned()),
        _ => panic!("no read is named {name}"),
    }
}

fn write(writer: &mut WireWriter, op: &str) -> String {
    let (name, argument) = op.split_once(':').unwrap();
    let text = || String::from_utf8(bytes(argument)).unwrap();
    let done = match name {
        "u8" => Ok(writer.u8(argument.parse().unwrap())),
        "u16" => Ok(writer.u16_be(argument.parse().unwrap())),
        "u32" => Ok(writer.u32_be(argument.parse().unwrap())),
        "uuid" => writer.uuid(&text()),
        "bytes" => Ok(writer.bytes(&bytes(argument))),
        "utf8" => Ok(writer.utf8(&text())),
        "sized" => writer.len_prefixed_bytes16(&bytes(argument)),
        "zeros" => writer.len_prefixed_bytes16(&vec![0; argument.parse().unwrap()]),
        _ => panic!("no write is named {name}"),
    };
    step(done, |_| ".".to_owned())
}

/// Each step's value, or its error's kind and offset, and what a writer holds at the end.
pub fn wired<'a>(what: &str, mut tokens: impl Iterator<Item = &'a str>) -> String {
    if what == "wire-read" {
        let held = bytes(tokens.next().unwrap());
        let mut reader = WireReader::new(&held);
        return tokens.map(|op| read(&mut reader, op)).collect::<Vec<_>>().join(" ");
    }
    let mut writer = WireWriter::new();
    let mut steps: Vec<String> = tokens.map(|op| write(&mut writer, op)).collect();
    steps.push(hexed('b', writer.as_bytes()));
    steps.join(" ")
}
