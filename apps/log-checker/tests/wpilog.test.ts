import { describe, expect, test } from "vitest";
import { canonicalName, valueAt, type Value } from "../src/model.ts";
import { readWpilog } from "../src/readers/wpilog.ts";
import { WpilogWriter } from "./support/wpilogWriter.ts";

const writer = () => new WpilogWriter();

test("canonical names", () => {
  expect(canonicalName("NT:/AdvantageKit/Motors/A/Velocity")).toBe("Motors/A/Velocity");
  expect(canonicalName("/Motors/A/Velocity")).toBe("Motors/A/Velocity");
  expect(canonicalName("DS:/Dscomm/Status/Power/Battery")).toBe("DS:/Dscomm/Status/Power/Battery");
});

test("valueAt gives the last value at or before a time", () => {
  const series = { t: [1, 2, 2, 5], v: [10, 20, 21, 50] };
  expect(valueAt(series, 0.9)).toBeUndefined();
  expect(valueAt(series, 1)).toBe(10);
  expect(valueAt(series, 2)).toBe(21);
  expect(valueAt(series, 4.9)).toBe(21);
  expect(valueAt(series, 100)).toBe(50);
  expect(valueAt({ t: [], v: [] }, 1)).toBeUndefined();
});

test("reads every scalar and array type", () => {
  const cases: [string, Value][] = [
    ["boolean", true],
    ["int64", -1234567890123],
    ["float", 1.5],
    ["double", Math.PI],
    ["string", "héllo"],
    ["json", '{"a":1}'],
    ["boolean[]", [true, false]],
    ["int64[]", [-1, 0, 4294967296]],
    ["float[]", [0.5, -2]],
    ["double[]", [0.1, 0.2]],
    ["string[]", ["a", "", "é"]],
  ];
  const w = writer();
  for (const [type, value] of cases) w.put(type, type, 1, value);
  const log = readWpilog(w.build());
  for (const [type, value] of cases) expect(log.fields.get(type)!.v).toEqual([value]);
  expect(log.undecoded.size).toBe(0);
  expect(log.truncated).toBe(false);
});

test("times are seconds", () => {
  const log = readWpilog(writer().put("/a", "double", 1.5, 3).build());
  expect(log.fields.get("a")).toEqual({ t: [1.5], v: [3] });
});

test("start and end span the data", () => {
  const log = readWpilog(writer().put("a", "double", 2, 1).put("b", "double", 7200, 1).put("a", "double", 3, 1).build());
  expect([log.start, log.end]).toEqual([2, 7200]);
  const empty = readWpilog(writer().build());
  expect([empty.start, empty.end, empty.fields.size]).toEqual([0, 0, 0]);
});

test("entry ids above one byte", () => {
  const w = writer();
  for (let i = 0; i < 300; i++) w.put(`f${i}`, "int64", i, i);
  expect(readWpilog(w.build()).fields.get("f299")).toEqual({ t: [299], v: [299] });
});

test("reads a file that does not start at the beginning of its buffer", () => {
  const file = writer().put("a", "double", 1, 2).build();
  const padded = new Uint8Array(file.length + 3);
  padded.set(file, 3);
  expect(readWpilog(padded.subarray(3)).fields.get("a")!.v).toEqual([2]);
});

test("a name started again appends to the same series", () => {
  const log = readWpilog(writer().put("/a", "double", 1, 1).put("a", "int64", 2, 2).put("/a", "int64", 3, 3).build());
  expect(log.fields.get("a")).toEqual({ t: [1, 2, 3], v: [1, 2, 3] });
});

test("struct arrays give byte length", () => {
  const log = readWpilog(writer().put("/Poses", "struct:Pose3d[]", 1, new Uint8Array(112)).build());
  expect(log.fields.get("Poses#bytes")).toEqual({ t: [1], v: [112] });
});

test("types it cannot read are recorded", () => {
  const log = readWpilog(writer().put("/x", "proto:Thing", 1, new Uint8Array(4)).build());
  expect([...log.undecoded]).toEqual(["x"]);
  expect(log.fields.has("x")).toBe(false);
});

test("a value of the wrong size is skipped", () => {
  const log = readWpilog(
    writer()
      .put("a", "double", 1, new Uint8Array(3))
      .put("s", "string[]", 1, Uint8Array.of(255, 255, 255, 255))
      .put("a", "double", 2, 5)
      .build(),
  );
  expect(log.fields.get("a")).toEqual({ t: [2], v: [5] });
  expect(log.fields.has("s")).toBe(false);
});

describe("a cut-off file", () => {
  const whole = writer().put("a", "double", 1, 1).put("a", "double", 2, 2).build();

  test("keeps what came before", () => {
    const log = readWpilog(whole.subarray(0, whole.length - 3));
    expect(log.truncated).toBe(true);
    expect(log.fields.get("a")!.v).toEqual([1]);
  });

  test("notices a cut anywhere in the last record", () => {
    // header byte, id, size, 3 time bytes, 8 value bytes
    for (let cut = 1; cut < 14; cut++) expect(readWpilog(whole.subarray(0, whole.length - cut)).truncated).toBe(true);
  });
});

test("rejects other files", () => {
  expect(() => readWpilog(new Uint8Array(20))).toThrow("not a WPILOG file");
  expect(() => readWpilog(new Uint8Array(0))).toThrow("not a WPILOG file");
});

test("sorts records that are out of time order", () => {
  const log = readWpilog(writer().put("a", "double", 2, 20).put("a", "double", 1, 10).build());
  expect(log.fields.get("a")).toEqual({ t: [1, 2], v: [10, 20] });
});

test("skips an extra header", () => {
  const log = readWpilog(new WpilogWriter("made by a test").put("a", "double", 1, 2).build());
  expect(log.fields.get("a")).toEqual({ t: [1], v: [2] });
  expect(log.truncated).toBe(false);
});

test("data for a finished entry is ignored", () => {
  const log = readWpilog(writer().put("a", "double", 1, 1).finish("a", 2).put("a", "double", 3, 3).build());
  expect(log.fields.get("a")).toEqual({ t: [1], v: [1] });
  expect(log.end).toBe(1);
});

test("a metadata record is skipped", () => {
  const log = readWpilog(writer().put("a", "double", 1, 1).metadata("a", 2, '{"unit":"V"}').put("a", "double", 3, 3).build());
  expect(log.fields.get("a")).toEqual({ t: [1, 3], v: [1, 3] });
  expect([...log.fields.keys()]).toEqual(["a"]);
});
