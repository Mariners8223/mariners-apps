import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { alignOffset } from "../src/run/align.ts";
import { type InputFile, loadRun } from "../src/run/load.ts";
import { type Mode, type Phase, phaseLabel } from "../src/run/phases.ts";
import { dsevents, dslog, event, record } from "./support/niWriter.ts";
import { dsLog, dsRun, robotLog, robotRun } from "./support/runs.ts";
import { WpilogWriter } from "./support/wpilogWriter.ts";

const p = (...phases: [start: number, end: number, mode: Mode][]): Phase[] =>
  phases.map(([start, end, mode]) => ({ start, end, mode }));
const shifted = (phases: Phase[], by: number) =>
  phases.map(({ start, end, mode }) => ({ start: start + by, end: end + by, mode }));
const file = (name: string, data: Uint8Array): InputFile => ({ name, data });
const close = (phases: Phase[]) =>
  phases.map(({ start, end, mode }) => ({ start: expect.closeTo(start, 4), end: expect.closeTo(end, 4), mode }));

const match = p([10, 25, "auto"], [28, 163, "teleop"]);
const START = 1_700_000_000;

/** One record every 20 ms. The robot is enabled in the given phases. */
function niLog(startUnix: number, seconds: number, phases: Phase[]): Uint8Array {
  const records = Array.from({ length: Math.round(seconds * 50) }, (_, i) => {
    const now = phases.find((phase) => i / 50 >= phase.start && i / 50 < phase.end);
    // Bit 3 is set while enabled, bit 5 is cleared in teleop.
    return record({ mask: 0x80 | (now ? 8 : 0) | (now?.mode === "teleop" ? 0 : 32) });
  });
  return dslog(startUnix, ...records);
}

describe("which file is which", () => {
  test("tells logs apart by content", async () => {
    const { run, files } = await loadRun([file("robot.wpilog", dsLog()), file("ds.wpilog", robotLog())]);
    expect(run.robot!.names("DriverStation/")).toContain("DriverStation/Enabled");
    expect(run.ds!.names("DS:/Dscomm/")).toHaveLength(2);
    expect(run.dsKind).toBe("first");
    expect(files).toEqual([
      { name: "robot.wpilog", ok: true, message: "OK, clocks lined up", kind: "ds" },
      { name: "ds.wpilog", ok: true, message: "OK", kind: "robot" },
    ]);
  });

  test("one log is enough, and none is no error", async () => {
    const robot = await robotRun(() => {});
    expect(robot).toMatchObject({ ds: null, dsKind: null, aligned: true, alignmentSure: true, matchMismatch: null });
    const ds = await dsRun(() => {});
    expect(ds).toMatchObject({ robot: null, dsKind: "first", aligned: true, alignmentSure: true });
    expect(await loadRun([])).toEqual({
      run: { robot: null, ds: null, dsKind: null, aligned: true, alignmentSure: true, matchMismatch: null },
      files: [],
    });
  });

  test("a robot log without an enabled field has no phases", async () => {
    const w = new WpilogWriter().put("NT:/AdvantageKit/SystemStats/BatteryVoltage", "double", 5, 12);
    const { run } = await loadRun([file("a.wpilog", w.build())]);
    expect(run.robot!.phases).toBeNull();
    expect(run.robot!.log.end).toBe(0);
  });

  test("bad file", async () => {
    const { run, files } = await loadRun([
      file("photo.jpg", Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4)),
      file("empty.wpilog", new Uint8Array(0)),
      file("photo.dslog", Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4)),
      file("good.wpilog", robotLog()),
    ]);
    expect(files[0]).toEqual({ name: "photo.jpg", ok: false, message: "Not a log this page can read" });
    expect(files[1]).toEqual({ name: "empty.wpilog", ok: false, message: "Not a log this page can read" });
    expect(files[2]).toEqual({ name: "photo.dslog", ok: false, message: "Not a log this page can read" });
    expect(files[3].ok).toBe(true);
    expect(run.robot).not.toBeNull();
  });

  test("a WPILOG from some other program is not taken for a robot log", async () => {
    const { run, files } = await loadRun([
      file("other.wpilog", new WpilogWriter().put("Intake/Speed", "double", 1, 2).build()),
    ]);
    expect(run.robot).toBeNull();
    expect(files[0]).toEqual({
      name: "other.wpilog",
      ok: false,
      message: "Neither an AdvantageKit log nor a Driver Station log",
    });
  });

  test("a log with nothing in it is not OK", async () => {
    const { run, files } = await loadRun([
      file("a.wpilog", new WpilogWriter().build()),
      file("b.dslog", dslog(START)),
      file("b.dsevents", dsevents(START)),
    ]);
    expect(run).toMatchObject({ robot: null, ds: null, dsKind: null });
    for (const status of files) expect(status).toMatchObject({ ok: false, message: "No data in this file" });
  });
});

describe("compressed and cut-off logs", () => {
  // Made by running xz on the made-up log that robotLog() gives.
  const packed = new Uint8Array(readFileSync(new URL("fixtures/robot.wpilogxz", import.meta.url)));

  test("unpacks by content", async () => {
    const { run, files } = await loadRun([file("a.wpilog", packed)]);
    expect(run.robot!.phases).toEqual(p([10, 60, "teleop"]));
    expect(run.robot!.log.truncated).toBe(false);
    expect(files[0].message).toBe("OK");
  });

  test("a damaged compressed file is marked", async () => {
    const { run, files } = await loadRun([file("a.wpilogxz", packed.subarray(0, packed.length - 1))]);
    expect(run.robot!.log.truncated).toBe(true);
    expect(files[0]).toEqual({ name: "a.wpilogxz", ok: true, message: "OK, cut off at the end", kind: "robot" });
  });

  test("a compressed file with nothing readable", async () => {
    const { files } = await loadRun([file("a.wpilogxz", packed.subarray(0, 20))]);
    expect(files[0]).toEqual({ name: "a.wpilogxz", ok: false, message: "No data in this file" });
  });

  test("a cut-off log keeps its last phase to the end", async () => {
    const data = robotLog((w) => w.put("/A", "double", 70, 1).put("/A", "double", 71, 1), p([10, Infinity, "teleop"]));
    const { run, files } = await loadRun([file("a.wpilog", data.subarray(0, data.length - 1))]);
    expect(run.robot!.phases).toEqual(p([10, 70, "teleop"]));
    expect(files[0].message).toBe("OK, cut off at the end");
  });
});

describe("newest file wins", () => {
  test("second robot log replaces the first", async () => {
    const { run, files } = await loadRun([
      file("a.wpilog", robotLog()),
      file("b.wpilog", robotLog(() => {}, p([5, 6, "auto"]))),
    ]);
    expect(files[0].message).toBe("Replaced by b.wpilog");
    expect(files[1].message).toBe("OK");
    expect(run.robot!.phases).toEqual(p([5, 6, "auto"]));
  });

  test("an unreadable file replaces nothing", async () => {
    const { run, files } = await loadRun([file("a.wpilog", robotLog()), file("b.wpilog", new Uint8Array(3))]);
    expect(files[0].message).toBe("OK");
    expect(run.robot).not.toBeNull();
  });

  test("old and new Driver Station logs are the same kind", async () => {
    const old = file("old.dslog", niLog(START, 1, []));
    const events = file("old.dsevents", dsevents(START, event(START, "hi")));
    const first = file("new.wpilog", dsLog());

    const newer = await loadRun([old, events, first]);
    expect(newer.run.dsKind).toBe("first");
    expect(newer.run.ds!.find("DSEvents")).toBeNull();
    expect(newer.files.map((f) => f.message)).toEqual(["Replaced by new.wpilog", "Replaced by new.wpilog", "OK"]);

    const older = await loadRun([first, old, events]);
    expect(older.run.dsKind).toBe("ni");
    expect(older.files.map((f) => f.message)).toEqual(["Replaced by old.dslog", "OK", "OK"]);
  });
});

describe("times and modes", () => {
  test("times start at zero on the robot log, DS shifted to match", async () => {
    const robot = robotLog((w) => w.put("/Motors/A/Temperature", "double", 620, 40), shifted(match, 500), 500);
    const ds = dsLog((w) => w.put("DS:/Dscomm/X", "double", 9000, 1), shifted(match, 9100), 9000);
    const { run } = await loadRun([file("r.wpilog", robot), file("d.wpilog", ds)]);
    expect(run).toMatchObject({ aligned: true, alignmentSure: true });
    expect(run.robot!.log).toMatchObject({ start: 0, end: 163 });
    expect(run.robot!.find("Motors/A/Temperature")!.t).toEqual([120]);
    expect(run.robot!.phases).toEqual(match);
    expect(run.ds!.phases).toEqual(close(match));
    expect(run.ds!.log.start).toBeCloseTo(-100, 4);
    expect(run.ds!.log.end).toBeCloseTo(163, 4);
    expect(run.ds!.find("DS:/Dscomm/X")!.t[0]).toBeCloseTo(-100, 4);
  });

  test("a DS log that cannot be matched keeps its own clock", async () => {
    const robot = robotLog(() => {}, p([10, 20, "teleop"]));
    const ds = dsLog(() => {}, shifted(p([10, 20, "teleop"], [30, 40, "teleop"], [50, 60, "teleop"]), 1000), 1000);
    const { run, files } = await loadRun([file("r.wpilog", robot), file("d.wpilog", ds)]);
    expect(run).toMatchObject({ aligned: false, alignmentSure: false });
    expect(run.ds!.log).toMatchObject({ start: 0, end: 60 });
    expect(run.ds!.phases![0]).toEqual({ start: 10, end: 20, mode: "teleop" });
    expect(files[1]).toEqual({ name: "d.wpilog", ok: true, message: "OK, but the clocks could not be lined up", kind: "ds" });
  });

  test("modes: 2027 RobotMode text", async () => {
    const all = p([1, 2, "auto"], [2, 5, "teleop"], [6, 7, "test"]);
    expect((await robotRun(() => {}, all)).robot!.phases).toEqual(all);
    expect((await dsRun(() => {}, all)).ds!.phases).toEqual(all);
    const w = new WpilogWriter().put("/DriverStation/Enabled", "boolean", 0, true);
    w.put("/DriverStation/RobotMode", "string", 0, "Test").put("/DriverStation/RobotMode", "string", 3, "tele");
    w.put("/DriverStation/Enabled", "boolean", 4, false);
    const { run } = await loadRun([file("a.wpilog", w.build())]);
    expect(run.robot!.phases).toEqual(p([0, 3, "test"], [3, 4, "teleop"]));
  });

  test("modes: older Autonomous and Test booleans, through NetworkTables", async () => {
    const at = "NT:/AdvantageKit/DriverStation/";
    const w = new WpilogWriter()
      .put(`${at}Autonomous`, "boolean", 100, false)
      // Nothing is written before the first enable.
      .put(`${at}Autonomous`, "boolean", 101, true)
      .put(`${at}Enabled`, "boolean", 101, true)
      .put(`${at}Autonomous`, "boolean", 105, false)
      .put(`${at}Enabled`, "boolean", 107, false)
      .put(`${at}Test`, "boolean", 108, true)
      .put(`${at}Enabled`, "boolean", 109, true)
      .put(`${at}Enabled`, "boolean", 110, false);
    const { run } = await loadRun([file("a.wpilog", w.build())]);
    expect(run.robot!.phases).toEqual(p([1, 5, "auto"], [5, 7, "teleop"], [9, 10, "test"]));
  });

  test("modes: NI Teleop", async () => {
    const { run } = await loadRun([file("a.dslog", niLog(START, 8, p([1, 3, "auto"], [4, 6, "teleop"])))]);
    expect(run.dsKind).toBe("ni");
    expect(run.ds!.phases).toEqual(close(p([1, 3, "auto"], [4, 6, "teleop"])));
  });

  test("no mode field counts as teleop", async () => {
    const w = new WpilogWriter().put("/DriverStation/Enabled", "boolean", 0, false);
    w.put("/DriverStation/Enabled", "boolean", 3, true).put("/DriverStation/Enabled", "boolean", 4, false);
    const { run } = await loadRun([file("a.wpilog", w.build())]);
    expect(run.robot!.phases).toEqual(p([3, 4, "teleop"]));
  });

  test("a robot that was never enabled has an empty list, not null", async () => {
    expect((await robotRun(() => {}, [])).robot!.phases).toEqual([]);
  });

  test("robot code restarted mid-match", async () => {
    // The new program starts at DS time 80 and needs a moment to hear that it is enabled.
    const robot = robotLog(() => {}, p([5.4, 88, "teleop"]), 5);
    const { run, files } = await loadRun([file("r.wpilog", robot), file("d.wpilog", dsLog(() => {}, match))]);
    // Only the last disable is in both logs, so this is likely but not certain.
    expect(run).toMatchObject({ aligned: true, alignmentSure: false });
    expect(files[1]).toEqual({ name: "d.wpilog", ok: true, message: "OK, clocks probably lined up", kind: "ds" });
    expect(run.ds!.phases).toEqual(close(shifted(match, -80)));
  });

  const load = async (robot: Uint8Array, ds: Uint8Array) =>
    (await loadRun([file("r.wpilog", robot), file("d.wpilog", ds)])).run;

  test("one shared disable is not enough when the logs disagree about the rest", async () => {
    const run = await load(robotLog(() => {}, p([0.5, 60, "teleop"])), dsLog(() => {}, p([110, 120, "teleop"])));
    expect(run.aligned).toBe(false);
  });

  test("a shared auto is not enough when the teleops differ", async () => {
    const robot = robotLog(() => {}, p([10, 25, "auto"], [28, 100, "teleop"]));
    const ds = dsLog(() => {}, p([10, 25, "auto"], [40, 200, "teleop"]));
    expect((await load(robot, ds)).aligned).toBe(false);
  });

  test("a brief disable that only the robot log shows", async () => {
    const robot = robotLog(() => {}, p([10, 25, "auto"], [28, 80, "teleop"], [81, 163, "teleop"]));
    const run = await load(robot, dsLog(() => {}, shifted(match, 50)));
    expect(run.aligned).toBe(true);
    expect(run.ds!.phases).toEqual(close(match));
  });

  test("robot code restarted mid-match and a brief disable later", async () => {
    // Only one of the three moments in the robot log is in the DS log too: too little to be sure.
    const robot = p([0.4, 40, "teleop"], [41, 83, "teleop"]);
    expect((await load(robotLog(() => {}, robot), dsLog(() => {}, match))).aligned).toBe(false);

    // Another enable after the match settles it.
    const run = await load(
      robotLog(() => {}, [...robot, ...p([120, 150, "test"])]),
      dsLog(() => {}, [...match, ...p([200, 230, "test"])]),
    );
    expect(run.aligned).toBe(true);
    expect(run.ds!.phases![1]).toEqual(close(p([-52, 83, "teleop"]))[0]);
  });
});

describe("match numbers", () => {
  const withNumbers = (name: string, numbers: number[]) => (w: WpilogWriter) =>
    numbers.forEach((n, i) => w.put(name, "int64", i, n));
  const load = (robot: number[], ds: number[]) =>
    loadRun([
      file("r.wpilog", robotLog(withNumbers("/DriverStation/MatchNumber", robot), match)),
      file("d.wpilog", dsLog(withNumbers("DS:/Dscomm/Control/Robot/MatchInfo/MatchNumber", ds), shifted(match, 100))),
    ]);
  const linedUp = { aligned: true, alignmentSure: true, matchMismatch: null };

  test("logs from different matches are not lined up", async () => {
    const { run, files } = await load([0, 12], [0, 13, 14]);
    expect(run).toMatchObject({ aligned: false, alignmentSure: false, matchMismatch: { robot: 12, ds: 14 } });
    expect(run.ds!.log.start).toBe(0);
    expect(run.ds!.phases).toEqual(shifted(match, 100));
    expect(files[1]).toEqual({ name: "d.wpilog", ok: true, message: "Match 14, but the robot log is match 12", kind: "ds" });
  });

  test("one shared number is enough", async () => {
    expect((await load([12], [12])).run).toMatchObject(linedUp);
    expect((await load([11, 12], [12, 13])).run).toMatchObject(linedUp);
  });

  test("a missing number or zero says nothing", async () => {
    expect((await load([12], [])).run).toMatchObject(linedUp);
    expect((await load([], [12])).run).toMatchObject(linedUp);
    expect((await load([0], [12])).run).toMatchObject(linedUp);
    expect((await load([12], [0])).run).toMatchObject(linedUp);
  });

  test("the older Driver Station says it in its messages", async () => {
    const loadNi = (text: string) =>
      loadRun([
        file("r.wpilog", robotLog(withNumbers("/DriverStation/MatchNumber", [12]), match)),
        file("d.dslog", niLog(START, 170, match)),
        file("d.dsevents", dsevents(START, event(START + 1, text))),
      ]);
    const other = await loadNi("FMS Connected:   Qualification - 14:1, Field Time: 26/3/7 15:4:33");
    expect(other.run).toMatchObject({ dsKind: "ni", aligned: false, matchMismatch: { robot: 12, ds: 14 } });
    expect(other.files[1].message).toBe("Match 14, but the robot log is match 12");
    expect((await loadNi("FMS Connected:   Qualification - 12:1, Field Time: 26/3/7")).run).toMatchObject(linedUp);
    expect((await loadNi("Joystick 3 - 14 buttons")).run).toMatchObject(linedUp);
  });
});

describe("alignOffset", () => {
  const none = { start: -Infinity, end: Infinity };

  test("aligns two matching phases", () => {
    expect(alignOffset(match, p([110, 125, "auto"], [128, 263, "teleop"]))?.offset).toBeCloseTo(-100, 2);
  });

  test("is sure only with two or more shared moments", () => {
    expect(alignOffset(match, shifted(match, 100))?.sure).toBe(true);
    const spans = { robot: { start: 0, end: 63 }, ds: { start: 0, end: 170 } };
    expect(alignOffset(p([-Infinity, 63, "teleop"]), match, spans)?.sure).toBe(false);
    expect(alignOffset(p([-Infinity, 5, "auto"], [8, Infinity, "teleop"]), match, spans)).toEqual({ offset: -20, sure: true });
  });

  test("a mode change is one moment, not two", () => {
    const robot = p([-Infinity, 15, "auto"], [15, Infinity, "teleop"]);
    const spans = { robot: { start: 0, end: 60 }, ds: { start: 0, end: 170 } };
    expect(alignOffset(robot, p([10, 25, "auto"], [25, 163, "teleop"]), spans)).toEqual({ offset: -10, sure: false });
  });

  test("takes the median of the differences", () => {
    const ds = p([110.02, 125.04, "auto"], [128.02, 263.02, "teleop"]);
    expect(alignOffset(match, ds)?.offset).toBeCloseTo(-100.02, 5);
  });

  test("aligns when the robot log covers only part of the match", () => {
    const robot: Phase[] = [{ start: none.start, end: 63, mode: "teleop" }];
    expect(alignOffset(robot, match, { robot: { start: 0, end: 63 }, ds: { start: 0, end: 170 } })?.offset).toBeCloseTo(-100, 5);
  });

  test("a mode change without a disable matches one with a short gap", () => {
    const robot = p([10, 25, "auto"], [25, 100, "teleop"]);
    expect(alignOffset(robot, p([110, 125, "auto"], [125.02, 200, "teleop"]))?.offset).toBeCloseTo(-100, 1);
  });

  test("extra practice before the match does not matter", () => {
    const ds = p([10, 17, "teleop"], [300, 315, "auto"], [318, 453, "teleop"], [600, 607, "test"]);
    expect(alignOffset(match, ds)?.offset).toBeCloseTo(-290, 5);
  });

  test("no confident match", () => {
    const three = p([10, 20, "teleop"], [30, 40, "teleop"], [50, 60, "teleop"]);
    expect(alignOffset(three, p([5, 15, "teleop"]))).toBeNull();
    expect(alignOffset(p([5, 15, "teleop"]), three)).toBeNull();
  });

  test("unrelated practice sessions", () => {
    const robot = p([12, 47, "teleop"], [80, 171, "teleop"]);
    const ds = p([20, 41, "teleop"], [74, 139, "teleop"], [190, 302, "teleop"], [340, 385, "teleop"]);
    expect(alignOffset(robot, ds)).toBeNull();
    // Even when one phase is the same length in both.
    expect(alignOffset(robot, p([20, 55, "teleop"], [74, 139, "teleop"], [190, 302, "teleop"]))).toBeNull();
  });

  test("time outside either log is not a contradiction", () => {
    const spans = { robot: { start: 0, end: 170 }, ds: { start: 100, end: 400 } };
    const ds = p([110, 125, "auto"], [128, 263, "teleop"], [300, 390, "teleop"]);
    expect(alignOffset(match, ds, spans)?.offset).toBeCloseTo(-100, 5);
    // The same logs, but now the robot log covers the last phase without showing it.
    expect(alignOffset(match, ds, { ...spans, robot: { start: 0, end: 400 } })).toBeNull();
  });

  test("the logs must share enabled time in the same mode", () => {
    // Offset -70 matches the only end, but the logs do not overlap there.
    const spans = { robot: { start: 10, end: 60 }, ds: { start: 70, end: 80 } };
    expect(alignOffset(p([-Infinity, 10, "teleop"]), p([-Infinity, 80, "teleop"]), spans)).toBeNull();
  });

  test("needs a matching end, the same mode and half of the shorter list", () => {
    expect(alignOffset(p([10, 40, "teleop"]), p([10, Infinity, "teleop"]))).toBeNull();
    expect(alignOffset(p([10, 40, "teleop"]), p([10, 40, "auto"]))).toBeNull();
    expect(alignOffset(p([10, 40, "teleop"], [50, 57, "auto"]), p([10, 40, "teleop"], [70, 99, "auto"]))).toBeNull();
    // Agrees all along, but only one of three moments is in both.
    const restarted = p([-Infinity, 40, "teleop"], [41, 83, "teleop"]);
    const spans = { robot: { start: 0, end: 83 }, ds: { start: 0, end: 170 } };
    expect(alignOffset(restarted, match, spans)).toBeNull();
    expect(alignOffset([], match)).toBeNull();
  });

  test("one moment cannot be matched twice", () => {
    // The robot log flickers three times where the DS log has one short disable.
    const robot = p([-Infinity, 50, "teleop"], [50.1, 50.2, "teleop"], [50.3, 50.4, "teleop"], [50.5, Infinity, "teleop"]);
    const ds = p([-Infinity, 50, "teleop"], [50.1, 150, "teleop"], [200, 215, "auto"], [300, 315, "auto"]);
    expect(alignOffset(robot, ds, { robot: { start: 0, end: 100 }, ds: { start: 0, end: 320 } })).toBeNull();
  });
});

test("labels", () => {
  expect(phaseLabel([{ start: 10, end: 60, mode: "teleop" }], 52)).toBe("Teleop 0:42");
  const phases = p([10, 25, "auto"], [25, 163, "teleop"], [200, 210, "test"]);
  expect(phaseLabel(phases, 9.9)).toBe("Disabled");
  expect(phaseLabel(phases, 12.5)).toBe("Auto 0:02");
  expect(phaseLabel(phases, 25)).toBe("Teleop 0:00");
  expect(phaseLabel(phases, 163)).toBe("Teleop 2:18");
  expect(phaseLabel(phases, 163.1)).toBe("Disabled");
  expect(phaseLabel(phases, 205)).toBe("Test 0:05");
  // 60.1 - 18.1 is a hair under 42.
  expect(phaseLabel(p([18.1, 90, "teleop"]), 60.1)).toBe("Teleop 0:42");
});

describe("find", () => {
  test("gives the first name present, ignoring case and _", async () => {
    const { robot } = await robotRun((w) => {
      w.put("/Motors/Front_Left Drive/CurrentDraw", "double", 1, 30).put("/Motors/B/CurrentDraw", "double", 1, 5);
    });
    expect(robot!.find("Nothing", "motors/frontleft drive/currentdraw", "Motors/B/CurrentDraw")!.v).toEqual([30]);
    expect(robot!.find("Nothing")).toBeNull();
    expect(robot!.names("motors/")).toEqual(["Motors/Front_Left Drive/CurrentDraw", "Motors/B/CurrentDraw"]);
  });
});

describe("NI events", () => {
  const events = dsevents(START + 1, event(START + 1, "Code start"), event(START + 5.5, "No Robot Code"));

  test("become run times through the .dslog start", async () => {
    const { run, files } = await loadRun([
      file("a.DSEVENTS", events),
      file("a.DSLOG", niLog(START, 10, p([4, 8, "teleop"]))),
      file("r.wpilog", robotLog(() => {}, p([20, 24, "teleop"]))),
    ]);
    expect(run.aligned).toBe(true);
    const found = run.ds!.find<string>("DSEvents")!;
    expect(found.v).toEqual(["Code start", "No Robot Code"]);
    expect(found.t).toEqual([expect.closeTo(17, 3), expect.closeTo(21.5, 3)]);
    expect(files.map((f) => f.message)).toEqual(["OK", "OK, clocks lined up", "OK"]);
  });

  test("dsevents without dslog still loads its messages", async () => {
    const { run, files } = await loadRun([file("a.dsevents", events)]);
    expect(run).toMatchObject({ dsKind: "ni", aligned: true, robot: null });
    expect(run.ds!.phases).toBeNull();
    expect(run.ds!.names("")).toEqual(["DSEvents"]);
    expect(run.ds!.find("DSEvents")).toEqual({ t: [0, 4.5], v: ["Code start", "No Robot Code"] });
    expect(run.ds!.log).toMatchObject({ start: 0, end: 4.5 });
    expect(files[0]).toEqual({ name: "a.dsevents", ok: true, message: "OK", kind: "ds" });
  });

  test("events alone cannot be lined up with a robot log", async () => {
    const { run, files } = await loadRun([file("r.wpilog", robotLog()), file("a.dsevents", events)]);
    expect(run.aligned).toBe(false);
    expect(files[1].message).toBe("OK, but the clocks could not be lined up");
  });

  test("events of another run are left out", async () => {
    const { run, files } = await loadRun([
      file("a.dsevents", events),
      file("b.dslog", niLog(START + 3600, 10, [])),
    ]);
    expect(run.ds!.find("DSEvents")).toBeNull();
    expect(files[0]).toEqual({
      name: "a.dsevents",
      ok: false,
      message: "Not from the same run as b.dslog",
      kind: "ds",
    });
  });
});

describe("a file that does not fit in memory", () => {
  // Stands in for a browser without room: the error is the one Chromium gives.
  const failing = (error: Error) => {
    const data = robotLog();
    Object.defineProperty(data, "buffer", { get: () => { throw error; } });
    return file("big.wpilog", data);
  };

  test("is called too large, and the other file still loads", async () => {
    const { files } = await loadRun([failing(new RangeError("Array buffer allocation failed")), file("ds.wpilog", dsLog())]);
    expect(files).toEqual([
      { name: "big.wpilog", ok: false, message: "Too large for this browser to open" },
      { name: "ds.wpilog", ok: true, message: "OK", kind: "ds" },
    ]);
  });

  test("is not mixed up with a damaged file, which gives a RangeError too", async () => {
    const { files } = await loadRun([failing(new RangeError("Offset is outside the bounds of the DataView"))]);
    expect(files[0].message).toBe("Not a log this page can read");
  });
});
