import { describe, expect, test } from "vitest";
import { alertsCheck, codeCheck, consoleCheck, loopsCheck } from "../src/checks/code.ts";
import { connectionCheck } from "../src/checks/connection.ts";
import { limits } from "../src/limits.ts";
import { loadRun } from "../src/run/load.ts";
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

  test("no loop times are listed as skipped", async () => {
    expect(loopsCheck.run(await robotRun(() => {}), limits).skipped).toMatchObject([{ what: "Slow loops" }]);
  });
});

describe("alerts", () => {
  const check = async (build: (w: WpilogWriter) => void) => alertsCheck.run(await robotRun(build), limits);

  test("errors alert is serious, warnings alert warns, infos is ignored", async () => {
    const { findings } = await check((w) => {
      alerts(w, "Alerts/errors", 1, ["Gyro gone"]);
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
    const run = await robotRun((w) => consoleText(w, 1, trace));
    expect(consoleCheck.run(run, limits).findings).toMatchObject([
      {
        source: "robot",
        title: "Console error: Failed to open the file",
        detail: ["Error at frc.Robot.x(Robot.java:3): Failed to open the file"],
        count: 1,
        at: { start: 1, end: 1 },
      },
    ]);
  });

  test("the DS log wins when it has console data, else the robot log is used", async () => {
    const robot = { name: "r.wpilog", data: robotLog((w) => consoleText(w, 1, "java.lang.Exception: robot side")) };
    const both = async (build: (w: WpilogWriter) => void) =>
      consoleCheck.run((await loadRun([robot, { name: "d.wpilog", data: dsLog(build) }])).run, limits).findings;
    expect(await both((w) => error(w, 15, "ds side"))).toMatchObject([{ source: "ds" }]);
    expect(await both(() => {})).toMatchObject([{ source: "robot" }]);
  });

  test("no console anywhere is skipped", async () => {
    expect((await check(() => {})).skipped).toMatchObject([{ group: "code", what: "Console errors" }]);
  });
});
