import { describe, expect, test } from "vitest";
import { ProtoSchemas } from "../src/readers/proto.ts";
import { readWpilog } from "../src/readers/wpilog.ts";
import { WpilogWriter } from "./support/wpilogWriter.ts";
import * as pb from "./support/protoWriter.ts";

const example = pb.file("test.proto", "test", [
  pb.message("Outer", [
    pb.field("Battery", 1, "double"),
    pb.field("Times", 2, ".test.Outer.Inner"),
    pb.field("Currents", 3, "double", true),
  ], [pb.message("Inner", [pb.field("tripTimeMs", 1, "double")])]),
]);

const everything = pb.file("all.proto", "test", [
  pb.message("All", [
    pb.field("flag", 1, "bool"),
    pb.field("number", 2, "double"),
    pb.field("name", 3, "string"),
    pb.field("small", 4, "int32"),
    pb.field("big", 5, "int64"),
    pb.field("zig", 6, "sint32"),
    pb.field("single", 7, "float"),
    pb.field("fixed", 8, "sfixed32"),
    pb.field("choice", 9, "enum"),
    pb.field("packed", 10, "int32", true),
    pb.field("words", 11, "string", true),
    pb.field("items", 12, ".test.Item", true),
    pb.field("missing", 13, ".test.Item"),
    pb.field("raw", 14, "bytes"),
  ]),
]);
const item = pb.file("item.proto", "test", [pb.message("Item", [pb.field("x", 1, "uint32")])]);

const control = pb.file("mrc.proto", "mrc.proto", [
  pb.message("ProtobufControlData", [pb.field("ControlWord", 1, "int32")]),
]);

/** One file holding the given schemas and one value of the field "X". */
function logOf(type: string, value: Uint8Array, schemas: [string, string, Uint8Array][]) {
  const w = new WpilogWriter();
  // Written after the value, to show that order does not matter.
  w.put("/X", type, 1, value);
  for (const [name, schemaType, schema] of schemas) w.put(name, schemaType, 2, schema);
  return readWpilog(w.build());
}

const protoSchema = (name: string, data: Uint8Array): [string, string, Uint8Array] => [
  `/.schema/proto:${name}`,
  "proto:FileDescriptorProto",
  data,
];
const structSchema = (name: string, schema: string): [string, string, Uint8Array] => [
  `NT:/AdvantageKit/.schema/struct:${name}`,
  "structschema",
  new TextEncoder().encode(schema),
];

const values = (log: ReturnType<typeof readWpilog>) =>
  Object.fromEntries([...log.fields].map(([name, series]) => [name, series.v[0]]));

describe("protobuf", () => {
  test("fields become paths", () => {
    const data = pb.concat(pb.double(1, 12.5), pb.bytes(2, pb.double(1, 7)), pb.bytes(3, pb.doubles(1.5, 2)));
    const log = logOf("proto:test.Outer", data, [protoSchema("test.proto", example)]);
    expect(values(log)).toEqual({
      "X/Battery": 12.5,
      "X/Times/tripTimeMs": 7,
      "X/Currents": [1.5, 2],
      "X/Currents/length": 2,
      "X/Currents/0": 1.5,
      "X/Currents/1": 2,
    });
    expect(log.fields.get("X/Battery")!.t).toEqual([1]);
    expect(log.undecoded.size).toBe(0);
  });

  test("every kind of value", () => {
    const data = pb.concat(
      pb.varint(1, 1),
      pb.double(2, -0.5),
      pb.string(3, "héllo"),
      pb.varint(4, -5),
      pb.varint(5, -1234567890123),
      pb.varint(6, 9), // zigzag for -5
      pb.float(7, 1.5),
      pb.fixed32(8, -2),
      pb.varint(9, 3),
      pb.bytes(10, pb.concat(pb.raw(1), pb.raw(300))),
      pb.varint(10, 2), // the same repeated field, not packed
      pb.string(11, "a"),
      pb.string(11, ""),
      pb.bytes(12, pb.varint(1, 4294967295)),
      pb.bytes(12, new Uint8Array(0)),
      pb.bytes(14, Uint8Array.of(1, 2)),
      pb.varint(99, 1), // not in the schema
    );
    const log = logOf("proto:test.All", data, [protoSchema("all.proto", everything), protoSchema("item.proto", item)]);
    expect(values(log)).toMatchObject({
      "X/flag": true,
      "X/number": -0.5,
      "X/name": "héllo",
      "X/small": -5,
      "X/big": -1234567890123,
      "X/zig": -5,
      "X/single": 1.5,
      "X/fixed": -2,
      "X/choice": 3,
      "X/packed": [1, 300, 2],
      "X/words": ["a", ""],
      "X/items/length": 2,
      "X/items/0/x": 4294967295,
      "X/items/1/x": 0,
    });
    expect([...log.fields.keys()].filter((name) => /missing|raw|99/.test(name))).toEqual([]);
  });

  test("missing fields use defaults", () => {
    const log = logOf("proto:test.All", new Uint8Array(0), [
      protoSchema("all.proto", everything),
      protoSchema("item.proto", item),
    ]);
    expect(values(log)).toMatchObject({ "X/flag": false, "X/number": 0, "X/name": "", "X/packed": [], "X/items/length": 0 });
  });

  test("control word is expanded", () => {
    const log = logOf("proto:mrc.proto.ProtobufControlData", pb.varint(1, 0b10101), [
      protoSchema("mrc.proto", control),
    ]);
    expect(values(log)).toEqual({
      "X/ControlWord/enabled": true,
      "X/ControlWord/robotMode": "Teleoperated",
      "X/ControlWord/eStop": false,
      "X/ControlWord/fmsConnected": true,
    });
  });

  test("a repeated descriptor is harmless", () => {
    const schemas = new ProtoSchemas();
    schemas.add(item);
    schemas.add(item);
    expect(schemas.decode("test.Item", pb.varint(1, 4))).toEqual([["x", 4]]);
  });

  test("broken data is rejected", () => {
    const schemas = new ProtoSchemas();
    schemas.add(item);
    expect(() => schemas.decode("test.Item", Uint8Array.of(8))).toThrow();
    expect(() => schemas.decode("test.Item", Uint8Array.of(10, 5, 1))).toThrow();
    expect(() => schemas.decode("test.Item", pb.double(1, 1))).toThrow();
  });
});

describe("struct", () => {
  const bytes = (length: number, write: (v: DataView) => void) => {
    const out = new Uint8Array(length);
    write(new DataView(out.buffer));
    return out;
  };

  test("bit fields and nesting", () => {
    const data = bytes(9, (v) => {
      v.setUint8(0, 0b10);
      v.setFloat64(1, 2.5, true);
    });
    const log = logOf("struct:Outer", data, [
      structSchema("Outer", "Flags flags; double x"),
      structSchema("Flags", "bool brownout:1; bool watchdog:1;"),
    ]);
    expect(values(log)).toEqual({ "X/flags/brownout": false, "X/flags/watchdog": true, "X/x": 2.5 });
    expect(log.undecoded.size).toBe(0);
  });

  test("bit fields share their storage", () => {
    const log = logOf("struct:S", Uint8Array.of(0b11101, 0xff, 0x01, 7), [
      structSchema("S", "bool a:1; uint8 b:4; uint16 c:9; uint8 d"),
    ]);
    expect(values(log)).toEqual({ "X/a": true, "X/b": 14, "X/c": 511, "X/d": 7 });
  });

  test("numbers, enums, text and arrays", () => {
    const data = bytes(1 + 8 + 4 + 4 + 4 + 3, (v) => {
      v.setInt8(0, 2);
      v.setBigInt64(1, -3n, true);
      v.setInt16(9, -4, true);
      v.setInt16(11, 5, true);
      v.setFloat32(13, 1.5, true);
      v.setUint32(17, 4294967295, true);
      new Uint8Array(v.buffer).set(new TextEncoder().encode("é"), 21);
    });
    const log = logOf("struct:S", data, [
      structSchema("S", "enum {off=0, on = 2} int8 mode; int64 big; int16 pair[2]; float32 f; uint32 u; char name[3]"),
    ]);
    expect(values(log)).toEqual({
      "X/mode": "on",
      "X/big": -3,
      "X/pair": [-4, 5],
      "X/pair/length": 2,
      "X/pair/0": -4,
      "X/pair/1": 5,
      "X/f": 1.5,
      "X/u": 4294967295,
      "X/name": "é",
    });
  });

  test("arrays of structs inside a struct", () => {
    const log = logOf("struct:S", Uint8Array.of(1, 2), [structSchema("S", "P p[2]"), structSchema("P", "uint8 v")]);
    expect(values(log)).toEqual({ "X/p/length": 2, "X/p/0/v": 1, "X/p/1/v": 2 });
  });
});

describe("what cannot be read", () => {
  test("unknown schema is recorded", () => {
    for (const type of ["proto:test.Nothing", "struct:Nothing"]) {
      const log = logOf(type, new Uint8Array(4), []);
      expect([...log.undecoded]).toEqual(["X"]);
      expect(log.fields.size).toBe(0);
    }
  });

  test("a missing dependency, a self-reference and a wrong size", () => {
    for (const schema of ["Other o", "S s", "double x", "what is this"]) {
      const log = logOf("struct:S", new Uint8Array(4), [structSchema("S", schema)]);
      expect([...log.undecoded]).toEqual(["X"]);
    }
  });

  test("a broken descriptor does not stop the file", () => {
    const log = logOf("proto:test.Item", pb.varint(1, 4), [
      protoSchema("bad.proto", Uint8Array.of(10, 99)),
      protoSchema("item.proto", item),
    ]);
    expect(values(log)).toEqual({ "X/x": 4 });
    expect(log.undecoded.size).toBe(0);
  });
});
