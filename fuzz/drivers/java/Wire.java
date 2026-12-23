import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.kanonak.wire.WireError;
import org.kanonak.wire.WireReader;
import org.kanonak.wire.WireWriter;

final class Wire {
    private static String bytes(byte[] held) { return "b" + HexFormat.of().formatHex(held); }

    private static String bytes(ByteBuffer view) {
        byte[] held = new byte[view.remaining()];
        view.get(held);
        return bytes(held);
    }

    private static String text(String held) { return "x" + HexFormat.of().formatHex(held.getBytes(StandardCharsets.UTF_8)); }

    private static byte[] taken(String token) { return HexFormat.of().parseHex(token.substring(1)); }

    private static String step(Supplier<String> run) {
        try {
            return run.get();
        } catch (WireError e) {
            return "!" + e.kind + "@" + (e.offset == null ? "-" : e.offset);
        }
    }

    private static String read(WireReader reader, String op) {
        String[] parts = op.split(":");
        return switch (parts[0]) {
            case "u8" -> String.valueOf(reader.u8());
            case "u16" -> String.valueOf(reader.u16be());
            case "u32" -> String.valueOf(reader.u32be());
            case "uuid" -> text(reader.uuid());
            case "bytes" -> bytes(reader.bytes(Integer.parseInt(parts[1])));
            case "utf8" -> text(reader.utf8(Integer.parseInt(parts[1])));
            case "sized" -> bytes(reader.lenPrefixedBytes16());
            case "rest" -> bytes(reader.rest());
            case "remaining" -> String.valueOf(reader.remaining());
            case "end" -> {
                reader.expectEnd();
                yield ".";
            }
            default -> throw new IllegalStateException("no read is named " + op);
        };
    }

    private static String write(WireWriter writer, String op) {
        String[] parts = op.split(":");
        switch (parts[0]) {
            case "u8" -> writer.u8(Integer.parseInt(parts[1]));
            case "u16" -> writer.u16be(Integer.parseInt(parts[1]));
            case "u32" -> writer.u32be(Long.parseLong(parts[1]));
            case "uuid" -> writer.uuid(new String(taken(parts[1]), StandardCharsets.UTF_8));
            case "bytes" -> writer.bytes(taken(parts[1]));
            case "utf8" -> writer.utf8(new String(taken(parts[1]), StandardCharsets.UTF_8));
            case "sized" -> writer.lenPrefixedBytes16(taken(parts[1]));
            case "zeros" -> writer.lenPrefixedBytes16(new byte[Integer.parseInt(parts[1])]);
            default -> throw new IllegalStateException("no write is named " + op);
        }
        return ".";
    }

    /** Each step's value, or its error's kind and offset, and what a writer holds at the end. */
    static String wired(String what, String[] tokens) {
        if (what.equals("wire-read")) {
            WireReader reader = new WireReader(taken(tokens[1]));
            return Stream.of(tokens).skip(2).map(op -> step(() -> read(reader, op))).collect(Collectors.joining(" "));
        }
        WireWriter writer = new WireWriter();
        String steps = Stream.of(tokens).skip(1).map(op -> step(() -> write(writer, op))).collect(Collectors.joining(" "));
        return steps + " " + bytes(writer.toBytes());
    }
}
