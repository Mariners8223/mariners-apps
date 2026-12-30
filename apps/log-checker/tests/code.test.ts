import { describe, expect, test } from "vitest";
import { alertsCheck, alertTexts, codeCheck, consoleCheck, loopsCheck } from "../src/checks/code.ts";
import { connectionCheck } from "../src/checks/connection.ts";
import { limits } from "../src/limits.ts";
import { buildReport } from "../src/report.ts";
import { loadRun } from "../src/run/load.ts";
import type { Phase } from "../src/run/phases.ts";
import { dsevents, dslog, event, record } from "./support/niWriter.ts";
import { dsLog, dsRun, robotLog, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const ready = (w: WpilogWriter, t: number, value: boolean) =>
  w.put("DS:/Dscomm/Status/Robot/HasUserCodeReady", "boolean", t, value);
const tcp = (w: WpilogWriter, t: number, up: boolean) =>
  w.put("DS:/Dscomm/Status/Connection/HasTcpConn", "boolean", t, up);
const crash = (w: WpilogWriter, t: number, details: string) => {
  w.put("DS:/Dscomm/Console/ProgramCrashInfo/Details", "string", t, details);
  w.put("DS:/Dscomm/Console/ProgramCrashInfo/Location", "string", t, "Robot.java:12");
};
const error = (w: WpilogWriter, t: number, details: string, isError = true) => {
  w.put("DS:/Dscomm/Console/ErrorInfo/IsError", "boolean", t, isError);
  w.put("DS:/Dscomm/Console/ErrorInfo/Details", "string", t, details);
};
const cycle = (w: WpilogWriter, t: number, ms: number) =>
  w.put("/RealOutputs/LoggedRobot/FullCycleMS", "double", t, ms);
const alerts = (w: WpilogWriter, path: string, t: number, list: string[]) =>
  w.put(`/RealOutputs/${path}`, "string[]", t, list);
const consoleText = (w: WpilogWriter, t: number, text: string) => w.put("/RealOutputs/Console", "string", t, text);

/** A NI log with teleop from the start, and these messages `t` seconds in. */
async function niRun(...messages: [number, string][]) {
  const records = Array.from({ length: 500 }, () => record({ mask: 0xff & ~(1 << 5) }));
  return (
    await loadRun([
      { name: "a.dslog", data: dslog(1000, ...records) },
      { name: "a.dsevents", data: dsevents(1000, ...messages.map(([t, text]) => event(1000 + t, text))) },
    ])
  ).run;
}

describe("robot code stopped", () => {
  const check = async (build: (w: WpilogWriter) => void) => codeCheck.run(await dsRun(build), limits);

  test("a crash record is serious and shows its text", async () => {
    const { findings } = await check((w) => crash(w, 70, "java.lang.NullPointerException: no arm"));
    expect(findings).toMatchObject([
      {
        key: "code.crash",
        group: "code",
        source: "ds",
        severity: "serious",
        title: "Robot code crashed",
        detail: ["java.lang.NullPointerException: no arm", "At Robot.java:12"],
        at: { start: 70, end: 70 },
        count: 1,
      },
    ]);
  });

  test("robot code not ready while enabled is serious", async () => {
    const { findings } = await check((w) => {
      ready(w, 0, true);
      ready(w, 20, false);
      ready(w, 23, true);
    });
    expect(findings).toMatchObject([
      {
        key: "code.crash",
        severity: "serious",
        title: "Robot code was not ready while enabled for 3.0 s",
        at: { start: 20, end: 23 },
      },
    ]);
  });

  test("not ready while disabled, or while the connection is lost, is ignored", async () => {
    const { findings } = await check((w) => {
      tcp(w, 0, true);
      ready(w, 0, false);
      ready(w, 9, true);
      tcp(w, 20, false);
      ready(w, 20, false);
      ready(w, 25, true);
      tcp(w, 25, true);
    });
    expect(findings).toEqual([]);
  });

  /** Enabled 10 to 60 s, the connection lost from 20 to 25 s, the code not ready for `notReady`. */
  const aroundDrop = (...notReady: [number, number]) =>
    check((w) => {
      tcp(w, 0, true);
      ready(w, 0, true);
      tcp(w, 20, false);
      tcp(w, 25, true);
      ready(w, notReady[0], false);
      ready(w, notReady[1], true);
    });

  test("code that is ready again just after the connection belongs to the lost connection", async () => {
    expect((await aroundDrop(20, 25.3)).findings).toEqual([]);
    expect((await aroundDrop(25.3, 25.6)).findings).toEqual([]);
  });

  test("code that stops being ready just before the connection is lost belongs to it", async () => {
    expect((await aroundDrop(19.7, 25)).findings).toEqual([]);
    expect((await aroundDrop(19.4, 19.7)).findings).toEqual([]);
  });

  test("code not ready long before the connection drops is reported, up to 1 s before the drop", async () => {
    const run = await dsRun((w) => {
      tcp(w, 0, true);
      ready(w, 0, true);
      ready(w, 15, false);
      tcp(w, 45, false);
      tcp(w, 50, true);
      ready(w, 50.3, true);
    });
    expect(codeCheck.run(run, limits).findings).toMatchObject([
      {
        key: "code.crash",
        title: "Robot code was not ready while enabled for 29.0 s",
        at: { start: 15, end: 44 },
        count: 1,
      },
    ]);
    expect(connectionCheck.run(run, limits).findings).toMatchObject([{ key: "connection.lost" }]);
  });

  test("code not ready with a healthy connection is still reported", async () => {
    expect((await aroundDrop(30, 33)).findings).toMatchObject([
      { title: "Robot code was not ready while enabled for 3.0 s", count: 1 },
    ]);
  });

  test("a blip too short to be a lost connection does not hide code that is not ready", async () => {
    const { findings } = await check((w) => {
      tcp(w, 0, true);
      ready(w, 0, true);
      ready(w, 20, false);
      tcp(w, 30, false);
      tcp(w, 30.1, true);
      ready(w, 40, true);
    });
    expect(findings).toMatchObject([{ key: "code.crash" }]);
  });

  test("two crashes far apart count as two", async () => {
    const { findings } = await check((w) => {
      crash(w, 20, "boom");
      crash(w, 40, "boom");
    });
    expect(findings).toMatchObject([{ count: 2, at: { start: 20, end: 20 } }]);
  });

  test("a crash is reported without knowing when the robot was enabled", async () => {
    const run = await dsRun((w) => crash(w, 30, "boom"));
    run.ds!.phases = null;
    expect(codeCheck.run(run, limits).findings).toMatchObject([{ title: "Robot code crashed" }]);
  });

  test("not ready close to a crash is part of the crash", async () => {
    const { findings } = await check((w) => {
      ready(w, 0, true);
      crash(w, 30, "boom");
      ready(w, 30.5, false);
    });
    expect(findings).toMatchObject([{ title: "Robot code crashed", count: 1 }]);
    expect(findings).toHaveLength(1);
  });

  test("NI events show a crash, its two messages counted once", async () => {
    const run = await niRun(
      [3, "ERROR Unhandled exception: java.lang.RuntimeException"],
      [3.1, "The Robot program has quit unexpectedly"],
      [4, "********** Robot program starting **********"],
    );
    expect(codeCheck.run(run, limits).findings).toMatchObject([{ severity: "serious", count: 1 }]);
    expect(consoleCheck.run(run, limits).findings).toEqual([]);
  });

  test("without a DS log, or without its events, it is skipped", async () => {
    expect(codeCheck.run(await robotRun(() => {}), limits).skipped).toMatchObject([
      { group: "code", what: "Robot code stopped", why: "Needs a Driver Station log" },
    ]);
    const { run } = await loadRun([{ name: "a.dslog", data: dslog(1000, record()) }]);
    expect(codeCheck.run(run, limits).skipped.map(({ what }) => what)).toEqual(["Robot code crashes", "Robot code ready"]);
  });
});

describe("slow loops", () => {
  const loops = async (slow: number) => {
    const run = await robotRun((w) => {
      cycle(w, 1, 900);
      for (let i = 0; i < 100; i++) cycle(w, 11 + i * 0.02, i < slow ? 30 + i : 10 + (i % 3));
    });
    return loopsCheck.run(run, limits);
  };

  test("10% of loops above 25 ms warns, with the worst time", async () => {
    expect((await loops(10)).findings).toMatchObject([
      {
        key: "code.loops",
        severity: "warning",
        title: "10% of loops took longer than 25 ms",
        detail: ["The slowest took 39 ms, at Teleop 0:01"],
        at: null,
        count: 10,
        countText: "10 of 100 loops were too slow",
      },
    ]);
  });

  test("the graph is the share the title is about, with gaps", async () => {
    const run = await robotRun(
      (w) => {
        for (let i = 0; i < 70 * 50; i++) {
          const t = i / 50;
          // No loops at all from 15 s to 20 s. Slow ones while disabled do not count.
          if (t >= 15 && t < 20) continue;
          const slow = t < 10 || (t < 15 ? i % 5 === 0 : i % 10 === 0);
          cycle(w, t, t === 52 ? 140 : slow ? 30 : 10 + (i % 3));
        }
      },
      [{ start: 10, end: 25, mode: "auto" }, { start: 28, end: 58, mode: "teleop" }],
    );
    const [finding] = loopsCheck.run(run, limits).findings;
    expect(finding.detail).toEqual(["The slowest took 140 ms, at Teleop 0:24"]);
    const [line] = finding.evidence;
    expect(line).toMatchObject({ label: "Loops over 25 ms", unit: "%", limit: 5 });
    expect(line.series.t).toEqual([10, 20, 28, 33, 38, 43, 48, 53]);
    expect(line.until).toEqual([15, 25, 33, 38, 43, 48, 53, 58]);
    expect(line.series.v).toEqual([20, ...Array(7).fill(10)].map((v) => expect.closeTo(v, 0)));
    const average = line.series.v.reduce((sum, v) => sum + v, 0) / line.series.v.length;
    expect(Math.abs(average - Number.parseFloat(finding.title))).toBeLessThan(1);
  });

  test("2% is fine", async () => {
    expect((await loops(2)).findings).toEqual([]);
  });

  test("5% is fine, 6% is not", async () => {
    expect((await loops(5)).findings).toEqual([]);
    expect((await loops(6)).findings[0].title).toBe("6% of loops took longer than 25 ms");
  });

  test("without loop times, says how many overrun warnings the console has", async () => {
    const run = await robotRun((w) => {
      const console = "/RealOutputs/Console";
      w.put(console, "string", 5, "CommandScheduler loop overrun\nCommandScheduler loop overrun");
      w.put(console, "string", 20, "Warning at frc.Robot(Robot.java:1): Loop time of 0.02s overrun\n\tbuttons.run(): 0.1s");
      w.put(console, "string", 30, "nothing wrong");
    });
    expect(loopsCheck.run(run, limits).skipped).toEqual([
      {
        group: "code",
        what: "Slow loops",
        why: "The robot log does not record loop times, but its console has 3 loop overrun warnings",
      },
    ]);
  });

  test("one overrun warning is not called warnings", async () => {
    const run = await robotRun((w) => w.put("/RealOutputs/Console", "string", 20, "CommandScheduler loop overrun"));
    expect(loopsCheck.run(run, limits).skipped[0].why).toMatch(/has 1 loop overrun warning$/);
  });

  test("loop times only while disabled are listed as skipped", async () => {
    const run = await robotRun((w) => cycle(w, 1, 900));
    expect(loopsCheck.run(run, limits)).toEqual({
      findings: [],
      skipped: [{ group: "code", what: "Slow loops", why: "No loop times were recorded while the robot was enabled" }],
    });
  });

  test("no loop times are listed as skipped", async () => {
    expect(loopsCheck.run(await robotRun(() => {}), limits).skipped).toMatchObject([{ what: "Slow loops" }]);
  });
});

describe("alerts", () => {
  const check = async (build: (w: WpilogWriter) => void) => alertsCheck.run(await robotRun(build), limits);

  test("errors alert is serious, warnings alert warns, infos is ignored", async () => {
    const { findings } = await check((w) => {
      alerts(w, "Alerts/errors", 11, ["Gyro gone"]);
      alerts(w, "AlertGroups/Vision/warnings", 70, ["Camera slow"]);
      alerts(w, "Alerts/infos", 1, ["Hello"]);
    });
    expect(findings).toMatchObject([
      { key: "alert.Gyro gone", severity: "serious", title: "Alert: Gyro gone", count: 1 },
      { key: "alert.Camera slow", severity: "warning", at: { start: 70, end: 70 } },
    ]);
    expect(findings).toHaveLength(2);
  });

  test("counts appearances and shows the longest", async () => {
    const { findings } = await check((w) => {
      for (const [from, to] of [[15, 16], [20, 25], [30, 31]]) {
        alerts(w, "Alerts/warnings", from, ["Low"]);
        alerts(w, "Alerts/warnings", to, []);
      }
    });
    expect(findings).toMatchObject([{ count: 3, at: { start: 20, end: 25 } }]);
  });

  test("in both lists is serious, at a time it was an error", async () => {
    const { findings } = await check((w) => {
      alerts(w, "Alerts/warnings", 15, ["Hot"]);
      alerts(w, "Alerts/warnings", 30, []);
      alerts(w, "Alerts/errors", 40, ["Hot"]);
      alerts(w, "Alerts/errors", 41, []);
    });
    expect(findings).toMatchObject([{ severity: "serious", count: 2, at: { start: 40, end: 41 } }]);
  });

  test("a text that moves from warnings to errors is timed as an error", async () => {
    const { findings } = await check((w) => {
      alerts(w, "Alerts/warnings", 15, ["Hot"]);
      alerts(w, "Alerts/warnings", 30, []);
      alerts(w, "Alerts/errors", 30, ["Hot"]);
      alerts(w, "Alerts/errors", 31, []);
    });
    expect(findings).toMatchObject([{ severity: "serious", count: 1, at: { start: 30, end: 31 } }]);
  });

  test("numbers are ignored when grouping, and both texts are listed", async () => {
    const { findings } = await check((w) => alerts(w, "Alerts/errors", 15, ["Motor 1 lost", "Motor 2 lost"]));
    expect(findings).toMatchObject([{ count: 2, detail: ["Motor 1 lost", "Motor 2 lost"] }]);
    expect(findings).toHaveLength(1);
  });

  /** Enabled from 10 s on. The alert is on during `periods`. */
  const shownFor = (list: "errors" | "warnings", ...periods: [number, number][]) => (w: WpilogWriter) => {
    for (const [from, to] of periods) {
      alerts(w, `Alerts/${list}`, from, ["Camera Disconnected"]);
      alerts(w, `Alerts/${list}`, to, []);
    }
  };
  const GONE = "It was gone before the robot was first enabled";

  test.each(["errors", "warnings"] as const)("%s that cleared before the first enable are a note", async (list) => {
    const { findings } = await check(shownFor(list, [0, 8]));
    expect(findings).toMatchObject([{ severity: "note", detail: [GONE], at: { start: 0, end: 8 } }]);
  });

  test("an alert still on at the enable, or on again later, keeps its severity", async () => {
    expect((await check(shownFor("errors", [0, 10.5]))).findings).toMatchObject([{ severity: "serious", detail: [] }]);
    // The time shown is one that earned the severity, not the longer one at the start.
    expect((await check(shownFor("warnings", [0, 8], [20, 22]))).findings).toMatchObject([
      { severity: "warning", count: 2, detail: [], at: { start: 20, end: 22 } },
    ]);
  });

  test("an error at the start that is only a warning later is a warning", async () => {
    const { findings } = await check((w) => {
      shownFor("errors", [0, 8])(w);
      shownFor("warnings", [20, 22])(w);
    });
    expect(findings).toMatchObject([{ severity: "warning", at: { start: 20, end: 22 } }]);
  });

  test("without any enable an alert keeps its severity", async () => {
    const run = await robotRun(shownFor("errors", [0, 8]), []);
    expect(alertsCheck.run(run, limits).findings).toMatchObject([{ severity: "serious" }]);
  });

  test("after a restart during a match, the first enable is the one in the DS log", async () => {
    const auto: Phase = { start: 10, end: 25, mode: "auto" };
    // The robot log starts 60 s into the match and hears that it is enabled after 5 s.
    const files = [
      { name: "r.wpilog", data: robotLog(shownFor("warnings", [0, 4]), [{ start: 5, end: 103, mode: "teleop" }]) },
      { name: "d.wpilog", data: dsLog(undefined, [auto, { start: 65, end: 163, mode: "teleop" }]) },
    ];
    const { run } = await loadRun(files);
    expect(run.aligned).toBe(true);
    expect(alertsCheck.run(run, limits).findings).toMatchObject([{ severity: "warning" }]);
  });

  test("groups up to 2026 are read when they say they hold alerts", async () => {
    const { findings } = await check((w) => {
      alerts(w, "Alerts/errors", 0, []);
      w.put("/RealOutputs/PhotonAlerts/.type", "string", 0, "Alerts");
      alerts(w, "PhotonAlerts/errors", 20, ["Camera not found"]);
      alerts(w, "Something/errors", 20, ["Not an alert"]);
    });
    expect(findings).toMatchObject([{ key: "alert.Camera not found", severity: "serious" }]);
    expect(findings).toHaveLength(1);
    const run = await robotRun((w) => {
      w.put("/RealOutputs/PhotonAlerts/.type", "string", 0, "Alerts");
      alerts(w, "PhotonAlerts/warnings", 20, ["Front Disconnected"]);
    });
    expect(alertTexts(run.robot!)).toEqual(["Front Disconnected"]);
  });

  test("the list shows three texts of a group, the opened item all of them", async () => {
    const all = [1, 2, 3, 4, 5, 6, 7].map((n) => `CAN device ${n} not found`);
    const { findings } = await check((w) => alerts(w, "Alerts/errors", 15, all));
    expect(findings).toMatchObject([{ detail: [...all.slice(0, 3), "and 4 more"], allTexts: all }]);
    expect((await check((w) => alerts(w, "Alerts/errors", 15, all.slice(0, 3)))).findings[0].allTexts).toBeUndefined();
  });

  test("a log without alert lists is skipped", async () => {
    expect((await check(() => {})).skipped).toMatchObject([{ group: "code", what: "Your code's alerts" }]);
    expect((await dsRunAlerts()).skipped).toMatchObject([{ why: "Needs an AdvantageKit log" }]);
  });
  const dsRunAlerts = async () => alertsCheck.run(await dsRun(() => {}), limits);
});

describe("console errors", () => {
  const check = async (build: (w: WpilogWriter) => void) => consoleCheck.run(await dsRun(build), limits);

  test("identical console errors", async () => {
    const { findings } = await check((w) => {
      for (let i = 0; i < 12; i++) error(w, 15 + i, "Loop overrun");
      error(w, 40, "Just a warning", false);
    });
    expect(findings[0]).toMatchObject({ severity: "warning", count: 12, key: "console.Loop overrun" });
    expect(findings).toHaveLength(1);
  });

  test("a long text is cut, with the whole of it in the detail", async () => {
    const long = `Failed ${"very ".repeat(40)}badly`;
    const { findings } = await check((w) => error(w, 15, `${long}\nsecond line`));
    expect(findings[0].title.length).toBeLessThan(120);
    expect(findings[0].title).toContain("...");
    expect(findings[0].detail).toEqual([`${long}\nsecond line`]);
  });

  test("an error that the crash text only mentions is still reported", async () => {
    const { findings } = await check((w) => {
      error(w, 29, "CAN timeout");
      crash(w, 30, "java.lang.IllegalStateException: arm lost after CAN timeout");
      error(w, 30, "Error at frc.Robot.x(Robot.java:3): Unhandled exception: java.lang.IllegalStateException: arm lost after CAN timeout\n\tat y");
    });
    expect(findings).toMatchObject([{ title: "Console error: CAN timeout" }]);
    expect(findings).toHaveLength(1);
  });

  test("two messages at the same moment each keep their own error mark", async () => {
    const { findings } = await check((w) => {
      error(w, 30, "Elevator motor gone");
      error(w, 30, "just a warning", false);
    });
    expect(findings).toMatchObject([{ title: "Console error: Elevator motor gone" }]);
    expect(findings).toHaveLength(1);
  });

  test("errors only before the first enable are a note, but a log that could not be saved is not", async () => {
    const { findings } = await check((w) => {
      error(w, 2, "Radio is slow");
      error(w, 3, "[AdvantageKit] Failed to open output log file.");
      error(w, 4, "Motor 1 busy");
      error(w, 20, "Motor 2 busy");
      error(w, 21, "Motor 3 busy");
    });
    expect(findings).toMatchObject([
      { severity: "note", detail: ["It only came before the robot was first enabled"] },
      { severity: "warning", at: { start: 3, end: 3 } },
      { severity: "warning", at: { start: 20, end: 20 }, countText: "3 times, 1 of them before the robot was first enabled" },
    ]);
  });

  test("a crash text is not reported twice", async () => {
    const { findings } = await check((w) => {
      crash(w, 30, "java.lang.NullPointerException");
      error(w, 30, "Unhandled exception: java.lang.NullPointerException");
    });
    expect(findings).toEqual([]);
  });

  test("an earlier error with the text of a later crash is still reported", async () => {
    const { findings } = await check((w) => {
      error(w, 15, "java.lang.NullPointerException");
      crash(w, 30, "java.lang.NullPointerException");
      error(w, 31, "java.lang.NullPointerException");
    });
    expect(findings).toMatchObject([{ count: 1, at: { start: 15, end: 15 } }]);
  });

  test("numbers, their signs and object hashes are ignored when grouping", async () => {
    const { findings } = await check((w) => {
      error(w, 15, "Motor 3 at -2.5 V, frc.robot.Arm@4e50df2e");
      error(w, 16, "Motor 12 at 4 V, frc.robot.Arm@1b6d3586");
    });
    expect(findings).toMatchObject([
      { count: 2, detail: ["Motor 3 at -2.5 V, frc.robot.Arm@4e50df2e", "Motor 12 at 4 V, frc.robot.Arm@1b6d3586"] },
    ]);
    expect(findings).toHaveLength(1);
  });

  test("messages that do not say whether they are errors are listed as skipped", async () => {
    const { findings, skipped } = await check((w) => w.put("DS:/Dscomm/Console/ErrorInfo/Details", "string", 15, "bad"));
    expect(findings).toEqual([]);
    expect(skipped).toEqual([
      {
        group: "code",
        what: "Console errors",
        why: "The Driver Station log does not record which messages are errors",
      },
    ]);
  });

  test("NI events that are errors", async () => {
    const run = await niRun(
      [2, "Error at frc.Robot.x(Robot.java:3): bad"],
      [3, "Warning: fine"],
      [4, "a java.io.IOEXCEPTION happened"],
    );
    expect(consoleCheck.run(run, limits).findings).toHaveLength(2);
  });

  test("without a DS log the robot log is used, a stack trace being one error", async () => {
    const trace = [
      "Error at frc.Robot.x(Robot.java:3): Failed to open the file",
      "\tat frc.Robot.x(Robot.java:3)",
      "Caused by: java.io.IOException",
      "\t... 3 more",
      "Warning at y: slow",
    ].join("\n");
    const run = await robotRun((w) => consoleText(w, 11, trace));
    expect(consoleCheck.run(run, limits).findings).toMatchObject([
      {
        source: "robot",
        title: "Console error: Failed to open the file",
        detail: ["Error at frc.Robot.x(Robot.java:3): Failed to open the file"],
        count: 1,
        at: { start: 11, end: 11 },
      },
    ]);
  });

  describe("with both logs", () => {
    const RAISED = "Error at frc.robot.X.y(X.java:3): ";
    const both = async (robot: (w: WpilogWriter) => void, ds: (w: WpilogWriter) => void, match = 1) => {
      const files = [
        { name: "r.wpilog", data: robotLog((w) => (w.put("/DriverStation/MatchNumber", "int64", 0, 1), robot(w))) },
        { name: "d.wpilog", data: dsLog((w) => (w.put("DS:/Dscomm/Control/Robot/MatchInfo/MatchNumber", "int64", 0, match), ds(w))) },
      ];
      return buildReport((await loadRun(files)).run, [consoleCheck, codeCheck]).items;
    };

    test("an error that only the robot log has stays when a DS log is added", async () => {
      const own = (w: WpilogWriter) => consoleText(w, 30, `${RAISED}Elevator sensor gone`);
      const expected = [{ source: "robot", title: "Console error: Elevator sensor gone" }];
      expect(await both(own, (w) => error(w, 15, "hi", false))).toMatchObject(expected);
      expect(await both(own, (w) => error(w, 15, "hi", false), 2)).toMatchObject(expected);
    });

    test("the same text in both is one item, also with its stack trace in the DS log", async () => {
      const items = await both(
        (w) => [30, 40].forEach((t) => consoleText(w, t, `${RAISED}Sensor 3 gone\n\tat frc.robot.X.y(X.java:3)\n`)),
        (w) => error(w, 30, "Sensor 3 gone\n\tat frc.robot.X.y(X.java:3)"),
      );
      expect(items).toMatchObject([{ source: "ds", count: 2 }]);
      expect(items).toHaveLength(1);
    });

    test("a crash printed in the robot log is part of the crash", async () => {
      const items = await both(
        (w) => consoleText(w, 30.2, `${RAISED}Unhandled exception: java.lang.Error: boom\n\tat x`),
        (w) => crash(w, 30, "java.lang.Error: boom"),
      );
      expect(items.map(({ key }) => key)).toEqual(["code.crash"]);
    });
  });

  test("no console anywhere is skipped", async () => {
    expect((await check(() => {})).skipped).toMatchObject([{ group: "code", what: "Console errors" }]);
  });
});
