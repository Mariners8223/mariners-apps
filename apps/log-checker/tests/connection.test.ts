import { describe, expect, test } from "vitest";
import { connectionCheck } from "../src/checks/connection.ts";
import { limits } from "../src/limits.ts";
import { loadRun } from "../src/run/load.ts";
import { dslog, record } from "./support/niWriter.ts";
import { dsRun, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const tcp = (w: WpilogWriter, t: number, up: boolean) =>
  w.put("DS:/Dscomm/Status/Connection/HasTcpConn", "boolean", t, up);
const delay = (w: WpilogWriter, t: number, ms: number) =>
  w.put("DS:/Dscomm/Status/Timing/PacketTime", "double", t, ms);
const check = async (build: (w: WpilogWriter) => void) => connectionCheck.run(await dsRun(build), limits);

/** A NI log: disabled for 1 s, then teleop. `set` changes single records, 50 to a second. */
async function niRun(set: (at: number) => Parameters<typeof record>[0]) {
  const records = Array.from({ length: 500 }, (_, i) => {
    const t = i / 50;
    return record({ mask: t < 1 ? 0xff & ~(1 << 3) & ~(1 << 5) : 0xff & ~(1 << 5), ...set(t) });
  });
  return (await loadRun([{ name: "a.dslog", data: dslog(1000, ...records) }])).run;
}
const niCheck = async (set: Parameters<typeof niRun>[0]) => connectionCheck.run(await niRun(set), limits);
const between = (t: number, from: number, to: number) => t >= from && t < to;

describe("lost connection", () => {
  test("lost connection", async () => {
    const { findings } = await check((w) => {
      tcp(w, 0, true);
      tcp(w, 20, false);
      tcp(w, 22.1, true);
    });
    expect(findings).toMatchObject([
      {
        key: "connection.lost",
        group: "connection",
        source: "ds",
        severity: "serious",
        title: "Lost connection to the robot for 2.1 s",
        at: { start: 20, end: 22.1 },
        count: 1,
      },
    ]);
  });

  const enabled = [{ start: 10, end: 60, mode: "teleop" as const }, { start: 80, end: 120, mode: "teleop" as const }];
  const drops = async (...periods: [number, number][]) => {
    const run = await dsRun((w) => {
      tcp(w, 0, true);
      for (const [from, to] of periods) {
        tcp(w, from, false);
        tcp(w, to, true);
      }
    }, enabled);
    return connectionCheck.run(run, limits).findings;
  };

  test("a longer time after the disable it is one note", async () => {
    expect(await drops([63, 65], [66, 74], [130, 131])).toMatchObject([
      {
        key: "connection.disabled",
        severity: "note",
        title: "Lost connection for 8.0 s while disabled",
        detail: ["Lost for 11.0 s in total", "This may just be the robot being switched off"],
        at: { start: 66, end: 74 },
        count: 3,
      },
    ]);
  });

  test("before the first enable, or for a moment, it is nothing", async () => {
    expect(await drops([3, 6], [65, 65.3])).toEqual([]);
  });

  test("a drop still going at the next enable counts from there", async () => {
    expect(await drops([65, 83])).toMatchObject([
      { key: "connection.lost", severity: "serious", title: "Lost connection to the robot for 3.0 s", at: { start: 80, end: 83 } },
    ]);
    // Back within half a second of the enable is no lost connection while enabled.
    expect(await drops([65, 80.3])).toMatchObject([{ key: "connection.disabled", at: { start: 65, end: 80.3 } }]);
  });

  test("a drop that starts while disabled is a note", async () => {
    const { findings } = await check((w) => {
      tcp(w, 0, false);
      tcp(w, 5, true);
      tcp(w, 65, false);
      tcp(w, 70, true);
    });
    expect(findings).toMatchObject([{ severity: "note", title: "Lost connection for 5.0 s while disabled" }]);
    expect(findings).toHaveLength(1);
  });

  test("a drop that disables the robot is timed in full", async () => {
    const run = await dsRun(
      (w) => {
        tcp(w, 0, true);
        tcp(w, 20, false);
        tcp(w, 25, true);
      },
      [{ start: 10, end: 20, mode: "teleop" }],
    );
    expect(connectionCheck.run(run, limits).findings).toMatchObject([
      { title: "Lost connection to the robot for 5.0 s", at: { start: 20, end: 25 } },
    ]);
  });

  test("repeats are one item with the longest; a blip is ignored", async () => {
    const { findings } = await check((w) => {
      tcp(w, 0, true);
      for (const [from, to] of [[15, 16], [20, 23], [40, 40.2]]) {
        tcp(w, from, false);
        tcp(w, to, true);
      }
    });
    expect(findings).toMatchObject([{ count: 2, at: { start: 20, end: 23 } }]);
  });

  test("the graph is named by what it draws", async () => {
    const first = await check((w) => {
      tcp(w, 0, true);
      tcp(w, 20, false);
      tcp(w, 22, true);
    });
    expect(first.findings[0].evidence).toMatchObject([{ label: "Connected", yesNo: true, series: { v: [1, 0, 1] } }]);
    const ni = await niCheck((t) => ({ loss: between(t, 3, 5) ? 25 : 0 }));
    expect(ni.findings[0].evidence).toMatchObject([{ label: "Packet loss", unit: "%" }]);
    expect(Math.max(...ni.findings[0].evidence[0].series.v)).toBe(100);
  });

  test("NI loss of 100% for 0.6 s is a lost connection, not packet loss too", async () => {
    const { findings } = await niCheck((t) => ({ loss: between(t, 3, 4.2) ? 25 : 0 }));
    expect(findings).toMatchObject([{ key: "connection.lost", title: "Lost connection to the robot for 1.2 s" }]);
    expect(findings).toHaveLength(1);
  });

  /** NI: disabled at 3 s, every packet lost from `lostAt` on. */
  const offAfterDisable = (lostAt: number) =>
    niCheck((t) => ({
      ...(t >= 3 && { mask: 0xff & ~(1 << 3) & ~(1 << 5) }),
      loss: between(t, lostAt, lostAt + 2) ? 25 : 0,
    }));

  test("NI loss that reaches 100% just after the disable it caused is reported", async () => {
    expect((await offAfterDisable(3.5)).findings).toMatchObject([
      { key: "connection.lost", title: "Lost connection to the robot for 2.0 s" },
    ]);
  });

  test("a robot switched off 5 s after disable is only a note", async () => {
    expect((await offAfterDisable(8)).findings).toMatchObject([
      { key: "connection.disabled", severity: "note", title: "Lost connection for 2.0 s while disabled" },
    ]);
  });

  test("NI loss of 100% for 0.4 s is nothing", async () => {
    expect((await niCheck((t) => ({ loss: between(t, 3, 3.4) ? 25 : 0 }))).findings).toEqual([]);
  });
});

describe("delay and packet loss", () => {
  test("80 ms delay for 1.5 s warns", async () => {
    const { findings } = await check((w) => {
      delay(w, 0, 5);
      delay(w, 20, 80);
      delay(w, 21.5, 5);
    });
    expect(findings).toMatchObject([
      { key: "connection.delay", severity: "warning", title: "Connection delay reached 80 ms", at: { start: 20, end: 21.5 } },
    ]);
  });

  test("a short delay, or one while disabled, is fine", async () => {
    const { findings } = await check((w) => {
      delay(w, 0, 90);
      delay(w, 5, 5);
      delay(w, 20, 80);
      delay(w, 20.5, 5);
    });
    expect(findings).toEqual([]);
  });

  test("no delay finding inside a lost connection", async () => {
    const { findings } = await check((w) => {
      tcp(w, 0, true);
      delay(w, 0, 5);
      tcp(w, 20, false);
      delay(w, 20, 500);
      delay(w, 25, 5);
      tcp(w, 25, true);
    });
    expect(findings).toMatchObject([{ key: "connection.lost" }]);
    expect(findings).toHaveLength(1);
  });

  test("NI packet loss of 20% for 1.5 s warns", async () => {
    const { findings } = await niCheck((t) => ({ loss: between(t, 3, 4.5) ? 5 : 0 }));
    expect(findings).toMatchObject([{ key: "connection.loss", severity: "warning", title: "Packet loss reached 20%" }]);
    expect(findings).toHaveLength(1);
  });

  test("NI trip time above 50 ms warns", async () => {
    const { findings } = await niCheck((t) => ({ trip: between(t, 3, 4.5) ? 160 : 4 }));
    expect(findings).toMatchObject([{ key: "connection.delay", title: "Connection delay reached 80 ms" }]);
  });
});

describe("what could not be checked", () => {
  test("2027 packet loss is listed as skipped", async () => {
    const { skipped } = await check((w) => {
      tcp(w, 0, true);
      delay(w, 0, 5);
    });
    expect(skipped).toMatchObject([{ group: "connection", what: "Packet loss" }]);
  });

  test("no DS log lists connection as skipped", async () => {
    expect(connectionCheck.run(await robotRun(() => {}), limits)).toEqual({
      findings: [],
      skipped: [{ group: "connection", what: "Connection", why: "Needs a Driver Station log" }],
    });
  });

  test("missing fields are listed", async () => {
    const { skipped } = await check(() => {});
    expect(skipped.map(({ what }) => what)).toEqual(["Lost connection", "Connection delay", "Packet loss"]);
  });
});
