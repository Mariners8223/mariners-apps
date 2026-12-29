import { describe, expect, test } from "vitest";
import type { FieldLog, Value } from "../src/model.ts";
import { readDsevents } from "../src/readers/niDsevents.ts";
import { readDslog } from "../src/readers/niDslog.ts";
import { dsevents, dslog, event, header, int32, lvTime, record } from "./support/niWriter.ts";

const start = 1_700_000_000.5;
const field = (log: FieldLog, name: string) => log.fields.get(`DSLog/${name}`)!;
const at = (log: FieldLog, index: number): Record<string, Value> =>
  Object.fromEntries([...log.fields].map(([name, series]) => [name.replace("DSLog/", ""), series.v[index]]));

/** Sets bits LSB-first, the order the board data is packed in. */
function pack(length: number, values: [bit: number, width: number, value: number][]): number[] {
  const out = new Array<number>(length).fill(0);
  for (const [bit, width, value] of values) {
    for (let i = 0; i < width; i++) {
      if (value & (1 << i)) out[(bit + i) >> 3] |= 1 << ((bit + i) & 7);
    }
  }
  return out;
}

describe("dslog", () => {
  test("reads one record from known bytes", () => {
    const bytes = [0x14, 0x02, 0x0c, 0x80, 0x50, 0x7f, 0x64, 0x00, 0x00, 0x00, 0, 0, 0, 0];
    const { log, startUnix } = readDslog(Uint8Array.from([...header(start), ...bytes]));
    expect(startUnix).toBeCloseTo(start, 6);
    expect(at(log, 0)).toEqual({
      TripTimeMS: 10,
      PacketLoss: 0.08,
      BatteryVoltage: 12.5,
      CPUUtilization: 40,
      CANUtilization: 50,
      Brownout: true,
      Enabled: true,
      Teleop: false,
      Currents: [],
    });
    expect([...log.fields.keys()].every((name) => name.startsWith("DSLog/"))).toBe(true);
    expect(log).toMatchObject({ start: 0, end: 0, truncated: false });
  });

  test("the header time counts from 1904-01-01 UTC", () => {
    // 2082844800 is 1970-01-01, so this is one and a half seconds later.
    const bytes = [0, 0, 0, 4, 0, 0, 0, 0, 0x7c, 0x25, 0xb0, 0x81, 0x80, 0, 0, 0, 0, 0, 0, 0];
    expect(readDslog(Uint8Array.from(bytes)).startUnix).toBe(1.5);
  });

  test("mask bits are active-low", () => {
    const { log } = readDslog(dslog(start, record({ mask: 0xff }), record({ mask: 0xd7 })));
    expect(at(log, 0)).toMatchObject({ Brownout: false, Enabled: true, Teleop: false });
    expect(at(log, 1)).toMatchObject({ Brownout: false, Enabled: false, Teleop: true });
  });

  test("records are 20 ms apart", () => {
    const { log } = readDslog(dslog(start, record(), record(), record()));
    expect(field(log, "BatteryVoltage").t).toEqual([0, 0.02, 0.04]);
    expect(log.end).toBe(0.04);
  });

  test("packet loss stays between 0 and 1", () => {
    const { log } = readDslog(dslog(start, record({ loss: 0xff }), record({ loss: 100 })));
    expect(field(log, "PacketLoss").v).toEqual([0, 1]);
  });

  test("a REV board has 24 channels", () => {
    const main = pack(27, [
      [0, 10, 800],
      [10, 10, 9],
      [32, 10, 16],
      [202, 10, 1023],
    ]);
    const boardData = [1, ...main, 16, 32, 48, 64, 99];
    const { log } = readDslog(dslog(start, record({ board: 33, boardData }), record({ can: 20 })));
    const currents = field(log, "Currents").v[0] as number[];
    expect(currents).toHaveLength(24);
    expect([currents[0], currents[1], currents[2], currents[3]]).toEqual([100, 1.125, 0, 2]);
    expect(currents.slice(19)).toEqual([127.875, 1, 2, 3, 4]);
    expect(at(log, 1)).toMatchObject({ CANUtilization: 10, Currents: [] });
  });

  test("a CTRE board has 16 channels", () => {
    const main = pack(21, [
      [0, 8, 80],
      [64, 8, 16],
      [158, 8, 255],
    ]);
    const boardData = [1, ...main, 7, 7, 7];
    const { log } = readDslog(dslog(start, record({ board: 25, boardData }), record({ can: 20 })));
    const currents = field(log, "Currents").v[0] as number[];
    expect(currents).toHaveLength(16);
    expect([currents[0], currents[1], currents[6], currents[15]]).toEqual([10, 0, 2, 31.875]);
    expect(at(log, 1)).toMatchObject({ CANUtilization: 10 });
  });

  test("a record without a board is followed directly by the next", () => {
    const { log } = readDslog(dslog(start, record(), record({ can: 20 })));
    expect(field(log, "CANUtilization").v).toEqual([0, 10]);
  });

  test("a battery above 20 V keeps the previous value", () => {
    const { log } = readDslog(dslog(start, record({ battery: 12 * 256 }), record({ battery: 0xff00 })));
    expect(field(log, "BatteryVoltage").v).toEqual([12, 12]);
  });

  test("a battery above 20 V before any good value is left out, not shown as 0 V", () => {
    const { log } = readDslog(dslog(start, record({ battery: 0xff00 }), record({ battery: 11 * 256 })));
    expect(field(log, "BatteryVoltage")).toEqual({ t: [0.02], v: [11] });
  });

  test("another version is refused", () => {
    const old = Uint8Array.from([...header(start, 3), ...record()]);
    expect(() => readDslog(old)).toThrow("unsupported Driver Station log version");
    expect(() => readDslog(new Uint8Array())).toThrow("unsupported Driver Station log version");
  });

  test("a file cut inside the header is refused", () => {
    expect(() => readDslog(Uint8Array.from(header(start).slice(0, 12)))).toThrow("too short");
  });

  test("a cut-off record is dropped and reported", () => {
    for (const board of [0, 25, 33]) {
      const whole = dslog(start, record(), record({ board }));
      const cuts = [1, record({ board }).length - 1];
      for (const cut of cuts) {
        const { log } = readDslog(whole.subarray(0, whole.length - cut));
        expect(log.truncated).toBe(true);
        expect(field(log, "BatteryVoltage").v).toHaveLength(1);
      }
      expect(readDslog(whole).log.truncated).toBe(false);
    }
  });

  test("reads a view into a larger buffer", () => {
    const file = dslog(start, record({ can: 20 }));
    const buffer = new Uint8Array(file.length + 6).fill(0xaa);
    buffer.set(file, 3);
    const { log, startUnix } = readDslog(buffer.subarray(3, 3 + file.length));
    expect(startUnix).toBeCloseTo(start, 6);
    expect(field(log, "CANUtilization").v).toEqual([10]);
    expect(log.truncated).toBe(false);
  });
});

describe("dsevents", () => {
  const texts = (data: Uint8Array) => readDsevents(data).map((e) => e.text);

  test("times are unix seconds", () => {
    const events = readDsevents(dsevents(start, event(start + 1.25, "a"), event(start + 2, "b")));
    expect(events.map((e) => e.text)).toEqual(["a", "b"]);
    expect(events[0].t).toBeCloseTo(start + 1.25, 6);
    expect(events[1].t).toBeCloseTo(start + 2, 6);
  });

  test("keeps the message and drops the other tagged parts", () => {
    const raw =
      "<TagVersion>1 <time> 00.123 <count> 2 <flags> 0 <Code> 44004 <location> Driver Station <stack> at x " +
      "<message> CAN frame not received <details> device 5 ";
    expect(texts(dsevents(start, event(start, raw)))).toEqual(["CAN frame not received device 5"]);
  });

  test("a tag at the very end is dropped", () => {
    expect(texts(dsevents(start, event(start, "kept <stack>"), event(start, "<count> 3")))).toEqual(["kept", ""]);
  });

  test("another version is refused", () => {
    expect(() => readDsevents(Uint8Array.from(header(start, 5)))).toThrow("unsupported Driver Station log version");
  });

  test("a header with no events gives none", () => {
    expect(readDsevents(dsevents(start))).toEqual([]);
  });

  test("damage keeps the complete events before it", () => {
    const good = event(start, "good");
    const damaged = [
      event(start, "cut").slice(0, -1),
      lvTime(start).slice(0, 7),
      [...lvTime(start), ...int32(-20)],
      [...lvTime(start), ...int32(0x7fffffff), 65],
    ];
    for (const tail of damaged) expect(texts(dsevents(start, good, tail))).toEqual(["good"]);
  });

  test("reads a view into a larger buffer", () => {
    const file = dsevents(start, event(start, "hello"));
    const buffer = new Uint8Array(file.length + 6).fill(0xaa);
    buffer.set(file, 3);
    expect(texts(buffer.subarray(3, 3 + file.length))).toEqual(["hello"]);
  });
});
