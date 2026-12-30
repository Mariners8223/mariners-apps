import { describe, expect, test, vi } from "vitest";
import { allChecks } from "../src/checks/index.ts";
import type { Check, Finding, Skipped } from "../src/checks/types.ts";
import { buildReport } from "../src/report.ts";
import { loadRun, type Run } from "../src/run/load.ts";
import type { Phase } from "../src/run/phases.ts";
import { dsLog, dsRun, robotLog, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

// The robot is teleop enabled from 10 to 60 unless a test says otherwise.
const empty = await robotRun(() => {});

function finding(over: Partial<Finding> & { key: string }): Finding {
  return {
    group: "power",
    severity: "warning",
    source: "robot",
    title: over.key,
    detail: [],
    at: { start: 20, end: 21 },
    count: 1,
    evidence: [],
    ...over,
  };
}

function fake(findings: Finding[], skipped: Skipped[] = []): Check {
  return { id: "fake", group: "power", run: () => ({ findings, skipped }) };
}

const report = (findings: Finding[], run: Run = empty) => buildReport(run, [fake(findings)]);
const titles = (run: Run) => buildReport(run).items.map((item) => item.title);

async function bothRuns(robot: Uint8Array, ds: Uint8Array): Promise<Run> {
  const files = [
    { name: "robot.wpilog", data: robot },
    { name: "ds.wpilog", data: ds },
  ];
  return (await loadRun(files)).run;
}

const at = (start: number, end = start) => ({ start, end });

describe("order", () => {
  test("serious first, then warning, then note; by time inside each; whole match last", () => {
    const { items } = report([
      finding({ key: "note", severity: "note", at: at(11) }),
      finding({ key: "warning whole", at: null }),
      finding({ key: "warning late", at: at(40) }),
      finding({ key: "serious late", severity: "serious", at: at(50) }),
      finding({ key: "warning early", at: at(12) }),
      finding({ key: "serious early", severity: "serious", at: at(30) }),
    ]);
    expect(items.map((i) => i.title)).toEqual([
      "serious early",
      "serious late",
      "warning early",
      "warning late",
      "warning whole",
      "note",
    ]);
    expect(items.map((i) => i.id)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("when names the phase of the start, or the whole match", () => {
    const { items } = report([finding({ key: "a", at: at(52, 55) }), finding({ key: "b", at: null })]);
    expect(items.map((i) => i.when)).toEqual(["Teleop 0:42", "Whole match"]);
  });

  test("when uses the phases of the finding's own log", async () => {
    const run = await bothRuns(robotLog(), dsLog());
    const ds = { ...run.ds!, phases: [{ start: 20, end: 60, mode: "auto" as const }] };
    const { items } = report([finding({ key: "a", source: "ds", at: at(23) })], { ...run, ds });
    expect(items[0].when).toBe("Auto 0:03");
  });

  test("a log that does not say when it was enabled gives the time into the log", () => {
    const robot = { ...empty.robot!, phases: null };
    const { items } = report([finding({ key: "a", at: at(62) })], { ...empty, robot });
    expect(items[0].when).toBe("1:02 into the log");
  });
});

describe("one problem, one item", () => {
  test("same key from both logs becomes one item: the more serious one, with the larger count", () => {
    const { items } = report([
      finding({ key: "x", source: "robot", count: 5, title: "milder" }),
      finding({ key: "x", source: "ds", severity: "serious", count: 3, title: "worse" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: "worse", severity: "serious", source: "ds", count: 5 });
  });

  const camera = (w: WpilogWriter, name: string, drops: boolean) => {
    w.put(`/Camera/${name}/IsConnected`, "boolean", 0, true);
    if (drops) w.put(`/Camera/${name}/IsConnected`, "boolean", 20, false);
    w.put(`/Camera/${name}/IsConnected`, "boolean", 25, true);
  };
  const alerts = (w: WpilogWriter, ...texts: string[]) => {
    w.put("/RealOutputs/Alerts/warnings", "string[]", 20, texts);
    w.put("/RealOutputs/Alerts/warnings", "string[]", 25, []);
  };

  test("camera drop hides its own Disconnected alert", async () => {
    const run = await robotRun((w) => {
      camera(w, "Front Camera", true);
      alerts(w, "Front Camera Disconnected");
      // Printed to the console too, so that copy goes with the alert.
      w.put("/RealOutputs/Console", "string", 20, "Error at frc.Vision.periodic(Vision.java:149): Front Camera Disconnected");
    });
    expect(titles(run)).toEqual(["Front Camera disconnected for 5.0 s"]);
  });

  test("a camera alert without a drop of that camera stays", async () => {
    const run = await robotRun((w) => {
      camera(w, "Front Camera", false);
      alerts(w, "Front Camera Disconnected");
    });
    expect(titles(run)).toEqual(["Alert: Front Camera Disconnected"]);
  });

  test("an alert for several numbered cameras is hidden only when each has its own item", async () => {
    const names = ["Camera 0", "Camera 1", "Camera 2", "Camera 3"];
    const run = (dropping: string[]) =>
      robotRun((w) => {
        for (const name of names) camera(w, name, dropping.includes(name));
        alerts(w, ...names.map((name) => `${name} Disconnected`));
      });
    expect(titles(await run(names)).filter((t) => t.startsWith("Alert"))).toEqual([]);
    // The fourth is past what the alert's details list.
    expect(titles(await run(names.slice(0, 3))).filter((t) => t.startsWith("Alert"))).toHaveLength(1);
  });

  test("the drop takes the alert's severity when that is higher", async () => {
    const run = await robotRun((w) => {
      // Short drops, so only warnings by themselves.
      for (const name of ["Camera 0", "Camera 1"]) {
        w.put(`/Camera/${name}/IsConnected`, "boolean", 0, true);
        w.put(`/Camera/${name}/IsConnected`, "boolean", 20, false);
        w.put(`/Camera/${name}/IsConnected`, "boolean", 21, true);
      }
      w.put("/RealOutputs/Alerts/errors", "string[]", 20, ["Camera 0 Disconnected", "Camera 1 Disconnected"]);
    });
    expect(buildReport(run).items.map((i) => [i.key, i.severity])).toEqual([
      ["vision.disconnect.Camera 0", "serious"],
      ["vision.disconnect.Camera 1", "serious"],
    ]);
  });

  test("a milder alert does not lower the drop's severity", async () => {
    const run = await robotRun((w) => {
      camera(w, "Front Camera", true);
      alerts(w, "Front Camera Disconnected");
    });
    expect(buildReport(run).items.map((i) => i.severity)).toEqual(["serious"]);
  });

  test("alert lists that cannot be read leave the alerts in the report", () => {
    const log = vi.spyOn(globalThis.console, "error").mockImplementation(() => {});
    const robot = {
      ...empty.robot!,
      names(): string[] {
        throw new Error("bad alerts");
      },
    };
    const { items } = report(
      [finding({ key: "vision.disconnect.Front" }), finding({ key: "alert.Front Disconnected" })],
      { ...empty, robot },
    );
    expect(items).toHaveLength(2);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: "bad alerts" }));
    log.mockRestore();
  });

  const alert = finding({ key: "alert.Motor # stalled", severity: "serious", detail: ["kept"] });
  const console = (key: string, count: number) => finding({ key: `console.${key}`, source: "ds", count });
  const RAISED = "Error at frc.Motor.report(Motor.java:#): ";

  test("a console error with exactly an alert's text is folded into it", () => {
    const { items } = report([alert, console(`${RAISED}Motor # stalled`, 2), console("Motor # stalled\n", 1)]);
    expect(items.map((i) => i.key)).toEqual(["alert.Motor # stalled"]);
    expect(items[0].detail).toEqual(["kept", "Also in the console 3 times"]);
    expect(items[0].count).toBe(1);
    expect(alert.detail).toEqual(["kept"]);
  });

  test("folded once says 1 time", () => {
    const { items } = report([alert, console("Motor # stalled", 1)]);
    expect(items[0].detail).toContain("Also in the console 1 time");
  });

  test("a console error that says more than the alert stays", () => {
    const more = [
      "java.lang.NullPointerException while handling Motor # stalled",
      `${RAISED}Motor # stalled again`,
      "Error at the arm: Motor # stalled",
    ];
    const { items } = report([alert, ...more.map((text) => console(text, 1))]);
    expect(items).toHaveLength(4);
    expect(items[0].detail).toEqual(["kept"]);
  });

  test("a one-word alert swallows nothing", () => {
    const { items } = report([finding({ key: "alert.Error" }), console(`${RAISED}Error reading the gyro`, 1)]);
    expect(items).toHaveLength(2);
  });

  test("a console error during the match is not folded into an alert that was gone before the enable", async () => {
    // The motor code prints the text with every failure, and clears the alert at the next success.
    const text = "Error setting current limits for Front Left motor";
    const run = await robotRun((w) => {
      w.put("/RealOutputs/Alerts/errors", "string[]", 0.02, [text]);
      w.put("/RealOutputs/Alerts/errors", "string[]", 1, []);
      for (const t of [0.02, 60, 80, 100]) {
        w.put("/RealOutputs/Console", "string", t, `Error at frc.Motor.report(Motor.java:3): ${text}`);
      }
    }, [{ start: 10, end: 120, mode: "teleop" }]);
    const { items } = buildReport(run);
    expect(items).toMatchObject([
      { severity: "warning", title: `Console error: ${text}`, count: 4, at: at(60) },
      { severity: "note", title: `Alert: ${text}`, detail: ["It was gone before the robot was first enabled"] },
    ]);
    expect(items).toHaveLength(2);
  });

  test("a console error and an alert that both came only before the enable are one note", async () => {
    const run = await robotRun((w) => {
      w.put("/RealOutputs/Alerts/errors", "string[]", 0.02, ["Gyro failed"]);
      w.put("/RealOutputs/Alerts/errors", "string[]", 1, []);
      w.put("/RealOutputs/Console", "string", 0.02, "Error at frc.Gyro.report(Gyro.java:3): Gyro failed");
    });
    expect(buildReport(run).items).toMatchObject([
      { severity: "note", detail: ["It was gone before the robot was first enabled", "Also in the console 1 time"] },
    ]);
  });

  test("an alert printed to the console appears once", async () => {
    const run = await bothRuns(
      robotLog((w) => w.put("/RealOutputs/Alerts/errors", "string[]", 20, ["Gyro 1 failed"])),
      dsLog((w) => {
        w.put("DS:/Dscomm/Console/ErrorInfo/IsError", "boolean", 21, true);
        w.put("DS:/Dscomm/Console/ErrorInfo/Details", "string", 21, "Gyro 2 failed");
      }),
    );
    const { items } = buildReport(run);
    expect(items.map((i) => i.title)).toEqual(["Alert: Gyro 1 failed"]);
    expect(items[0].detail).toContain("Also in the console 1 time");
  });
});

describe("links", () => {
  const dip = finding({ key: "dip", severity: "serious", at: at(20), title: "Battery dipped to 6.6 V for 0.4 s" });
  const other = (start: number, source: Finding["source"] = "robot") =>
    finding({ key: `other ${start} ${source}`, source, at: at(start) });
  const related = (findings: Finding[], run = empty) => report(findings, run).items.map((i) => i.related);

  test("nearby items point at each other", () => {
    const [first, second] = related([dip, other(22)]);
    expect(second[0].text).toBe("Happened within 2 s of: Battery dipped to 6.6 V for 0.4 s");
    expect(second[0].id).toBe(0);
    expect(first).toEqual([{ id: 1, text: "Happened within 2 s of: other 22 robot" }]);
  });

  test("items further apart are not linked", () => {
    expect(related([dip, other(22.1)])).toEqual([[], []]);
  });

  test("whole-match items are never linked", () => {
    const whole = (key: string) => finding({ key, at: null });
    expect(related([dip, whole("a"), whole("b")])).toEqual([[], [], []]);
  });

  test("robot and DS items are linked only when run.alignmentSure", () => {
    const findings = [dip, other(21, "ds"), other(21)];
    expect(related(findings).map((r) => r.length)).toEqual([2, 2, 2]);
    expect(related(findings, { ...empty, alignmentSure: false }).map((r) => r.map((x) => x.id))).toEqual([
      [2],
      [],
      [0],
    ]);
  });
});

describe("the time a graph covers", () => {
  const shown = (over: Partial<Finding>, run?: Run) => report([finding({ key: "a", ...over })], run).items[0].shown;

  test("5 s either side, or the whole log", () => {
    expect(shown({ at: at(20, 21) })).toEqual({ start: 15, end: 26 });
    expect(shown({ at: null })).toEqual({ start: 0, end: 60 });
  });

  test("never outside the log, where no value is known", () => {
    expect(shown({ at: at(2, 58) })).toEqual({ start: 0, end: 60 });
  });
});

describe("evidence", () => {
  const series = { t: [0, 8, 14, 15, 18, 26, 27], v: [1, 2, 3, NaN, 4, 5, 6] };
  const evidence = [{ label: "x", unit: "V", series, limit: 3 }];

  test("is cut to 5 s either side, with the value in force at the start", () => {
    const { items } = report([finding({ key: "a", at: at(20, 21), evidence })]);
    // The value written at 14 still holds at 15; the NaN after it is not a value.
    expect(items[0].evidence).toEqual([{ label: "x", unit: "V", series: { t: [15, 18, 26], v: [3, 4, 5] }, limit: 3 }]);
  });

  test("a value written at the very start of the window is not doubled", () => {
    const { items } = report([finding({ key: "a", at: at(19, 21), evidence })]);
    expect(items[0].evidence[0].series.t).toEqual([14, 18, 26]);
  });

  test("nothing is held into a window that starts after the log ended", async () => {
    const run = await bothRuns(robotLog(undefined, [{ start: 10, end: 20, mode: "teleop" }]), dsLog(undefined, [
      { start: 10, end: 20, mode: "teleop" },
      { start: 40, end: 60, mode: "teleop" },
    ]));
    // The robot log ends at 20.
    const lined = { ...run, aligned: true, alignmentSure: true };
    const { items } = report([
      finding({ key: "far", at: at(50, 51), evidence: [{ label: "x", unit: "V", series: { t: [0], v: [12] } }] }),
      finding({ key: "near", at: at(22, 23), evidence: [{ label: "x", unit: "V", series: { t: [0], v: [12] } }] }),
    ], lined);
    const [near, far] = items;
    expect(near).toMatchObject({ logEnd: 20, shown: { start: 17, end: 23 } });
    expect(near.evidence[0].series).toEqual({ t: [17], v: [12] });
    expect(far.evidence[0].series.t).toEqual([]);
    // Only the other log knows the phase by then.
    expect(far.when).toBe("Teleop 0:10");
  });

  test("a summary is not cut or thinned", () => {
    const summary = { label: "x", unit: "%", series: { t: [10, 20], v: [40, 60] }, until: [15, 25] };
    expect(report([finding({ key: "a", at: null, evidence: [summary] })]).items[0].evidence).toEqual([summary]);
  });

  test("whole-match items keep all of it", () => {
    const { items } = report([finding({ key: "a", at: null, evidence })]);
    expect(items[0].evidence[0].series.t).toEqual([0, 8, 14, 18, 26, 27]);
  });

  test("thinning keeps the value at the window start, the last point and the dip", () => {
    // 5000 changes from 100 s to 110 s, after one value written long before.
    const t = [3, ...Array.from({ length: 5000 }, (_, i) => 100 + i / 500)];
    // The first and last values are not extremes, so only their place keeps them.
    const v = t.map((_, i) => (i === 0 || i === 5000 ? 11.35 : i === 2503 ? 6 : 11 + (i % 7) / 10));
    const { items } = report([
      finding({ key: "a", at: at(102, 108), evidence: [{ label: "x", unit: "V", series: { t, v } }] }),
    ]);
    const out = items[0].evidence[0].series;
    expect(out.t.length).toBeLessThanOrEqual(2000);
    expect([out.t[0], out.v[0]]).toEqual([97, 11.35]);
    expect([out.t.at(-1), out.v.at(-1)]).toEqual([t.at(-1), v.at(-1)]);
    expect(out.v[out.t.indexOf(t[2503])]).toBe(6);
    expect(items[0].evidence[0].thinned).toBe(true);
    expect(out.t).toEqual([...new Set(out.t)].sort((a, b) => a - b));
  });

  test("thinning keeps what each slice ends on, which holds until the next change", () => {
    const t = Array.from({ length: 5000 }, (_, i) => i);
    // Every ten points: lowest and highest in the middle, another value at the end.
    const v = t.map((i) => (i % 10 === 3 ? 0 : i % 10 === 4 ? 9 : i % 10 === 9 ? 7 : 5));
    const { items } = report([finding({ key: "a", at: null, evidence: [{ label: "x", unit: "", series: { t, v } }] })]);
    const out = items[0].evidence[0].series;
    expect(out.t.slice(0, 4)).toEqual([0, 3, 4, 9]);
    expect(out.v.slice(0, 4)).toEqual([5, 0, 9, 7]);
    expect(out.t).toHaveLength(2000);
  });

  test("a normal window at 50 values a second keeps every value", () => {
    const t = Array.from({ length: 60 * 50 }, (_, i) => i / 50);
    const v = t.map((_, i) => 12 + (i % 7) / 10);
    // 5 s before, 10 s of it, and 5 s after.
    const made = finding({ key: "a", at: at(20, 30), evidence: [{ label: "x", unit: "V", series: { t, v } }] });
    const [evidence] = report([made]).items[0].evidence;
    expect(evidence.series).toEqual({ t: t.slice(750, 1751), v: v.slice(750, 1751) });
    expect(evidence.thinned).toBeUndefined();
  });

  test("at most 2000 points, keeping dips and peaks", () => {
    const t = Array.from({ length: 25_000 }, (_, i) => i / 100);
    const v = t.map((_, i) => (i === 1234 ? -7 : i === 4321 ? 99 : i % 3));
    const { items } = report([
      finding({ key: "a", at: null, evidence: [{ label: "x", unit: "", series: { t, v } }] }),
    ]);
    const out = items[0].evidence[0].series;
    expect(out.t.length).toBeLessThanOrEqual(2000);
    expect(out.t.length).toBeGreaterThan(1000);
    expect(out.t).toEqual([...out.t].sort((a, b) => a - b));
    expect(out.v).toContain(-7);
    expect(out.v).toContain(99);
  });

  test("the report is plain data that can leave a web worker", () => {
    const made = report([finding({ key: "a", evidence })]);
    expect(structuredClone(made)).toEqual(made);
  });
});

describe("checks", () => {
  const boom: Check = {
    id: "boom",
    group: "can",
    run() {
      throw new Error("bad data");
    },
  };

  test("a crashing check is listed as skipped and the rest still report", () => {
    const log = vi.spyOn(globalThis.console, "error").mockImplementation(() => {});
    const r = buildReport(empty, [boom, fake([finding({ key: "a" })])]);
    expect(r.skipped).toContainEqual({ group: "can", what: "boom", why: "This check failed on this log" });
    expect(r.items).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: "bad data" }));
    log.mockRestore();
  });

  test("the same skipped entry from two checks appears once", () => {
    const skipped: Skipped = { group: "power", what: "x", why: "y" };
    expect(buildReport(empty, [fake([], [skipped]), fake([], [{ ...skipped }])]).skipped).toEqual([skipped]);
  });

  test("every check is run by default", () => {
    expect(new Set(allChecks.map((c) => c.id)).size).toBe(11);
    const runs = allChecks.map((check) => vi.spyOn(check, "run"));
    buildReport(empty);
    for (const run of runs) expect(run).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});

describe("messages", () => {
  const messages = (run: Run) => buildReport(run, []).messages;
  const NEVER = "The robot was never enabled in this log, so most checks had nothing to look at.";
  const matches = (robot: number, ds: number) =>
    bothRuns(
      robotLog((w) => w.put("/DriverStation/MatchNumber", "int64", 1, robot)),
      dsLog((w) => w.put("DS:/Dscomm/Control/Robot/MatchInfo/MatchNumber", "int64", 1, ds)),
    );

  test("a good pair of logs needs none", async () => {
    const run = await bothRuns(robotLog(), dsLog());
    const r = buildReport(run, []);
    expect(r.messages).toEqual([]);
    expect(r.aligned).toBe(true);
  });

  test("one shared moment", () => {
    expect(messages({ ...empty, alignmentSure: false })).toContain(
      "The two logs' clocks were lined up from a single moment, so nothing is linked between them.",
    );
  });

  test("a robot log that misses part of the enabled time", async () => {
    const auto: Phase = { start: 10, end: 25, mode: "auto" };
    const match = (end: number): Phase[] => [auto, { start: 28, end, mode: "teleop" }];
    const until = (end: number) =>
      bothRuns(robotLog((w) => w.put("/SystemStats/BatteryVoltage", "double", end, 12), match(Infinity)), dsLog(undefined, match(163)));
    const text = (sec: number) =>
      `The robot log covers only ${sec} s of the 150 s the robot was enabled. Motors, vision and alerts were not checked for the rest.`;
    expect(messages(await until(70))).toContain(text(57));
    expect(messages(await until(160.5))).toContain(text(148));
    // Up to 2 s is not worth a message, and without lined up clocks nobody can tell.
    expect(messages(await until(161))).toEqual([]);
    expect(messages({ ...(await until(70)), aligned: false }).join()).not.toContain("covers only");
  });

  test("clocks not aligned", () => {
    const run = { ...empty, aligned: false, alignmentSure: false };
    expect(messages(run)).toEqual(["Couldn't line up the two logs' clocks, so nothing is linked between them."]);
    expect(buildReport(run, []).aligned).toBe(false);
  });

  test("different matches", async () => {
    expect(messages(await matches(12, 14))).toEqual([
      "These logs are from different matches (robot: 12, Driver Station: 14), so nothing is linked between them.",
    ]);
  });

  test("never enabled", async () => {
    expect(messages(await robotRun(() => {}, []))).toEqual([NEVER]);
    expect(messages(await bothRuns(robotLog(undefined, []), dsLog(undefined, [])))).toContain(NEVER);
  });

  test("never enabled in one log of two names that log", async () => {
    const run = await bothRuns(robotLog(undefined, []), dsLog());
    expect(messages(run)).toContain(
      "The robot log never shows the robot enabled, so checks that need that had nothing to look at.",
    );
    expect(messages(run)).not.toContain(NEVER);
  });

  test("never enabled in one log while the other does not say names the log", async () => {
    const run = await bothRuns(robotLog(undefined, []), dsLog());
    // Without a shared moment the clocks are not lined up, which is another message.
    const lined = { ...run, aligned: true, alignmentSure: true };
    expect(messages({ ...lined, ds: { ...run.ds!, phases: null } })).toEqual([
      "The robot was never enabled in the robot log, so most checks had nothing to look at.",
      "The Driver Station log doesn't say when the robot was enabled, so most checks could not run.",
    ]);
  });

  test("no enabled data", async () => {
    const robot = { ...empty.robot!, phases: null };
    expect(messages({ ...empty, robot })).toEqual([
      "This log doesn't say when the robot was enabled, so most checks could not run.",
    ]);
    const run = await bothRuns(robotLog(), dsLog());
    expect(messages({ ...run, ds: { ...run.ds!, phases: null } })).toEqual([
      "The Driver Station log doesn't say when the robot was enabled, so most checks could not run.",
    ]);
  });

  test("cut-off log", async () => {
    const data = robotLog((w) => w.put("/SystemStats/BatteryVoltage", "double", 1, 12));
    const { run } = await loadRun([{ name: "robot.wpilog", data: data.subarray(0, data.length - 3) }]);
    expect(messages(run)).toContain("The robot log is cut off at the end. Everything before that was checked.");
    const ds = await dsRun(() => {});
    ds.ds!.log.truncated = true;
    expect(messages(ds)).toContain("The Driver Station log is cut off at the end. Everything before that was checked.");
  });
});
