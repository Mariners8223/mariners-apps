import { describe, expect, test } from "vitest";
import { batteryCheck } from "../src/checks/battery.ts";
import { limits } from "../src/limits.ts";
import { loadRun, type Run } from "../src/run/load.ts";
import type { Phase } from "../src/run/phases.ts";
import { flagAfterVoltage, lateBrownout } from "./support/match.ts";
import { dsLog, dsRun, robotLog, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const VOLTS = "/SystemStats/BatteryVoltage";
const DS_VOLTS = "DS:/Dscomm/Status/Power/Battery";
const check = (run: Run) => batteryCheck.run(run, limits);
const findings = async (build: (w: WpilogWriter) => void) => check(await robotRun(build)).findings;

/** 12.6 V, but `volts` from `from` for `sec` seconds. */
function dip(volts: number, sec = 0.4, from = 20) {
  return (w: WpilogWriter) => {
    w.put(VOLTS, "double", 0, 12.6);
    w.put(VOLTS, "double", from, volts);
    w.put(VOLTS, "double", from + sec, 12.6);
  };
}

describe("dips", () => {
  test("dip to 6.6 V", async () => {
    expect(await findings(dip(6.6))).toMatchObject([
      {
        key: "battery.dip",
        group: "power",
        source: "robot",
        severity: "serious",
        title: "Battery dipped to 6.6 V for 0.4 s",
        count: 1,
        at: { start: 20, end: 20.4 },
      },
    ]);
  });

  test("dip to 7.7 V warns", async () => {
    const [warning] = await findings(dip(7.7));
    expect(warning.severity).toBe("warning");
    expect(warning.evidence[0].seriousLimit).toBeUndefined();
    const [serious] = await findings(dip(6.6));
    expect(serious.evidence[0]).toMatchObject({ limit: 8, seriousLimit: 7 });
  });

  test("8.8 V is fine", async () => {
    expect(await findings(dip(8.8))).toEqual([]);
  });

  test("a dip while disabled is ignored", async () => {
    expect(await findings(dip(6, 1, 2))).toEqual([]);
  });

  test.each(["/SystemStats/Faults/Brownout", "/SystemStats/BrownedOut"])("%s is serious even at 7.5 V", async (flag) => {
    const f = await findings((w) => {
      dip(7.5)(w);
      w.put(flag, "boolean", 0, false);
      w.put(flag, "boolean", 20.1, true);
      w.put(flag, "boolean", 20.2, false);
    });
    expect(f).toMatchObject([{ severity: "serious", count: 1, title: "Battery dipped to 7.5 V for 0.4 s" }]);
  });

  test("a brownout flag in the last record of the log still counts", async () => {
    const run = await robotRun(
      (w) => {
        w.put("/SystemStats/BrownedOut", "boolean", 0, false);
        w.put("/SystemStats/BrownedOut", "boolean", 20, true);
      },
      [{ start: 10, end: Infinity, mode: "teleop" }],
    );
    expect(check(run).findings).toMatchObject([{ severity: "serious", title: "Brownout" }]);
  });

  test("names the three motors drawing most", async () => {
    const f = await findings((w) => {
      dip(6.6)(w);
      for (const [name, amps] of [["Arm/D", 5], ["Drive/B", 30], ["A", 40], ["Drive/C", 20]] as const) {
        w.put(`/Motors/${name}/CurrentDraw`, "double", 0, 1);
        w.put(`/Motors/${name}/CurrentDraw`, "double", 19.9, amps);
      }
    });
    expect(f[0].detail).toContain("Drawing most: A 40 A, B 30 A, C 20 A");
    expect(f[0].evidence.map(({ label }) => label)).toEqual(["Battery", "A", "B", "C"]);
  });

  const motor = (w: WpilogWriter, name: string, samples: [number, number][]) => {
    for (const [t, amps] of samples) w.put(`/Motors/${name}/CurrentDraw`, "double", t, amps);
  };

  test("takes each motor's highest current around the dip, as current is logged less often", async () => {
    const f = await findings((w) => {
      dip(6.6, 0.02)(w);
      // The peak is read 0.04 s after the low, after the dip is over.
      motor(w, "Shooter", [[0, 1], [19.94, 4], [20.04, 36], [20.14, 7]]);
      motor(w, "Kicker", [[0, 1], [19.92, 20], [20.02, 2]]);
      motor(w, "Arm", [[0, 1], [19.5, 90], [19.7, 3], [20.15, 80]]);
    });
    expect(f[0].detail).toContain("Drawing most: Shooter 36 A, Kicker 20 A, Arm 3 A");
  });

  test("a current that started holding before the dip counts", async () => {
    const f = await findings((w) => {
      dip(6.6)(w);
      motor(w, "Shooter", [[0, 30]]);
    });
    expect(f[0].detail).toContain("Drawing most: Shooter 30 A");
  });

  test("many dips become one item with the worst one", async () => {
    const f = await findings((w) => {
      [7.5, 7.6, 6.2, 7.7, 7.8].forEach((volts, i) => dip(volts, 0.5, 20 + 5 * i)(w));
    });
    expect(f).toMatchObject([{ count: 5, severity: "serious", at: { start: 30, end: 30.5 } }]);
  });

  test("dips less than a second apart count as one", async () => {
    // Three pulses 0.5 s apart, then one well after them.
    const f = await findings((w) => {
      [[20, 7.5], [20.6, 6.2], [21.2, 7.4], [30, 7.6]].forEach(([from, volts]) => dip(volts, 0.1, from)(w));
    });
    // The title and time are still the worst single dip.
    expect(f).toMatchObject([{ count: 2, title: "Battery dipped to 6.2 V for 0.1 s", at: { start: 20.6, end: 20.7 } }]);
  });

  test("dips exactly a second apart count separately", async () => {
    const f = await findings((w) => {
      dip(7.5, 0.1, 20)(w);
      dip(7.5, 0.1, 21.1)(w);
    });
    expect(f).toMatchObject([{ count: 2 }]);
  });

  test("the brownout wording counts the same events", async () => {
    const f = await findings((w) => {
      [20, 20.6, 30].forEach((from) => dip(7.5, 0.1, from)(w));
      w.put("/SystemStats/BrownedOut", "boolean", 0, false);
      for (const from of [20, 20.6]) {
        w.put("/SystemStats/BrownedOut", "boolean", from, true);
        w.put("/SystemStats/BrownedOut", "boolean", from + 0.05, false);
      }
    });
    expect(f[0].count).toBe(2);
    expect(f[0].detail).toContain("The brownout flag came on in 1 of 2");
  });

  test("NaN and infinite values are skipped", async () => {
    const f = await findings((w) => {
      dip(7.5)(w);
      w.put(VOLTS, "double", 30, NaN);
      w.put(VOLTS, "double", 31, -Infinity);
      w.put(VOLTS, "double", 32, 12.6);
    });
    expect(f).toMatchObject([{ count: 1, severity: "warning", title: "Battery dipped to 7.5 V for 0.4 s" }]);
  });
});

describe("before the first enable", () => {
  test("12.1 V before first enable warns", async () => {
    expect(await findings((w) => w.put(VOLTS, "double", 0, 12.1))).toMatchObject([
      { key: "battery.resting", severity: "warning", title: "Battery was at 12.1 V before first enable", at: { start: 5, end: 10 } },
    ]);
  });

  test("a voltage just under the limit is not rounded up to it", async () => {
    expect(await findings((w) => w.put(VOLTS, "double", 0, 12.27))).toMatchObject([
      { title: "Battery was at 12.27 V before first enable" },
    ]);
  });

  test("uses the time-weighted median of the last 5 s", async () => {
    const f = await findings((w) => {
      w.put(VOLTS, "double", 0, 12.0);
      w.put(VOLTS, "double", 6, 12.5);
      w.put(VOLTS, "double", 9.8, 11);
      w.put(VOLTS, "double", 9.9, 11.1);
    });
    expect(f).toEqual([]);
  });

  test.each([0, 0.5])("is listed as skipped when the first enable is at %s s", async (start) => {
    const run = await robotRun((w) => w.put(VOLTS, "double", 0, 12.1), [{ start, end: 60, mode: "teleop" }]);
    const result = check(run);
    expect(result.findings).toEqual([]);
    expect(result.skipped).toContainEqual(expect.objectContaining({ group: "power", what: "Battery before first enable" }));
  });

  test("is listed as skipped without voltage before the first enable", async () => {
    const result = check(await robotRun((w) => w.put(VOLTS, "double", 20, 12.1)));
    expect(result.findings).toEqual([]);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ what: "Battery before first enable", why: "No voltage was recorded before the first enable" }),
    );
  });
});

describe("the worst case", () => {
  const FLAG = "/SystemStats/BrownedOut";

  test("is a dip that earned the severity, not a deeper one without a brownout", async () => {
    const f = await findings((w) => {
      dip(7.5, 0.4, 20)(w);
      dip(7.2, 0.4, 30)(w);
      w.put(FLAG, "boolean", 0, false);
      w.put(FLAG, "boolean", 20.1, true);
      w.put(FLAG, "boolean", 20.2, false);
    });
    expect(f).toMatchObject([
      { severity: "serious", title: "Battery dipped to 7.5 V for 0.4 s", at: { start: 20, end: 20.4 }, count: 2 },
    ]);
  });

  test.each([
    [6.96, "serious", "6.96"],
    [6.999, "serious", "6.99"],
    [7.96, "warning", "7.96"],
  ])("%s V is not rounded up to its limit", async (volts, severity, shown) => {
    expect(await findings(dip(volts))).toMatchObject([{ severity, title: `Battery dipped to ${shown} V for 0.4 s` }]);
  });
});

describe("the time the robot log does not cover", () => {
  const MATCH: Phase[] = [{ start: 10, end: 25, mode: "auto" }, { start: 28, end: 163, mode: "teleop" }];
  const DS_FLAG = "DS:/Dscomm/Status/Robot/StatusWord/brownout";

  /** Both logs see 12.5 V, but the DS log 5.2 V and a brownout from `sag` for 0.7 s. */
  async function pair(robotPhases: Phase[], robotEnd: number, sag: number, robotFlag: boolean) {
    const robot = robotLog((w) => {
      w.put(VOLTS, "double", 0, 12.5);
      w.put(VOLTS, "double", robotEnd, 12.5);
      if (robotFlag) w.put("/SystemStats/Faults/Brownout", "boolean", 0, false);
    }, robotPhases);
    const ds = dsLog((w) => {
      w.put(DS_VOLTS, "double", 0, 12.5);
      w.put(DS_VOLTS, "double", sag, 5.2);
      w.put(DS_VOLTS, "double", sag + 0.7, 12.5);
      w.put(DS_FLAG, "boolean", 0, false);
      w.put(DS_FLAG, "boolean", sag, true);
      w.put(DS_FLAG, "boolean", sag + 0.7, false);
    }, MATCH);
    return (await loadRun([{ name: "robot.wpilog", data: robot }, { name: "ds.wpilog", data: ds }])).run;
  }
  const SAG = { key: "battery.dip.ds", source: "ds", severity: "serious", title: "Battery dipped to 5.2 V for 0.7 s", count: 1 };

  test.each([true, false])("a sag just after the robot log ended is found, own brownout flag %s", async (flag) => {
    const run = await pair([MATCH[0], { ...MATCH[1], end: Infinity }], 100, 100.3, flag);
    expect(run.alignmentSure).toBe(true);
    const { findings } = check(run);
    expect(findings).toMatchObject([SAG]);
    expect(findings[0].detail).toContain("From the Driver Station log, because the robot log had ended");
  });

  test.each([true, false])("a sag before a restarted robot log began is found, own brownout flag %s", async (flag) => {
    // The restarted code hears that it is enabled 1 s into its log, 105 s into the match.
    const run = await pair([{ start: 1, end: 58, mode: "teleop" }], 60, 90, flag);
    expect(run).toMatchObject({ aligned: true, alignmentSure: false });
    const { findings } = check(run);
    expect(findings).toMatchObject([SAG]);
    expect(findings[0].detail).toContain("From the Driver Station log, because the robot log had not started");
  });

  test.each([true, false])("a robot log that covers everything gives nothing extra, own brownout flag %s", async (flag) => {
    const { findings } = check(await pair(MATCH, 170, 90, flag));
    // Without its own flag the robot log's item takes the one from the DS log, as before.
    expect(findings.map(({ key }) => key)).toEqual(flag ? [] : ["battery.dip"]);
  });

  test("clocks that cannot be lined up: all of the DS log is checked", async () => {
    const run = await pair([{ start: 10, end: 14, mode: "auto" }], 20, 90, true);
    expect(run.aligned).toBe(false);
    const { findings } = check(run);
    expect(findings).toMatchObject([SAG]);
    expect(findings[0].detail).toContain("From the Driver Station log, because the two logs' clocks could not be lined up");
  });

  test("a DS brownout that only a single moment lines up shows the DS log's voltage", async () => {
    const run = await pair([{ start: 1, end: 58, mode: "teleop" }], 60, 120, false);
    expect(check(run).findings).toMatchObject([{ key: "battery.brownout", title: "Battery dipped to 5.2 V for 0.7 s" }]);
  });

  test("the resting battery comes from the first log that has it", async () => {
    const run = await pair([{ start: 1, end: 58, mode: "teleop" }], 60, 200, true);
    run.ds!.find(DS_VOLTS)!.v[0] = 12.1;
    const { findings, skipped } = check(run);
    expect(findings).toMatchObject([{ key: "battery.resting", source: "ds" }]);
    expect(skipped).toEqual([]);
  });
});

describe("sources", () => {
  test("a DS log alone is used, with its own enabled time", async () => {
    const run = await dsRun((w) => {
      w.put(DS_VOLTS, "double", 0, 12.6);
      w.put(DS_VOLTS, "double", 20, 6.5);
      w.put(DS_VOLTS, "double", 21, 12.6);
    });
    expect(check(run).findings).toMatchObject([{ source: "ds", severity: "serious" }]);
  });

  test("the robot log wins over the DS log", async () => {
    const files = [
      { name: "robot.wpilog", data: robotLog((w) => w.put(VOLTS, "double", 0, 12.6)) },
      { name: "ds.wpilog", data: dsLog((w) => w.put(DS_VOLTS, "double", 0, 6)) },
    ];
    expect(check((await loadRun(files)).run).findings).toEqual([]);
  });

  const FLAG = "/SystemStats/BrownedOut";
  const brownout = (w: WpilogWriter) => {
    w.put(FLAG, "boolean", 0, false);
    w.put(FLAG, "boolean", 20, true);
    w.put(FLAG, "boolean", 21, false);
  };
  const dsVolts = (w: WpilogWriter) => {
    w.put(DS_VOLTS, "double", 0, 12.6);
    w.put(DS_VOLTS, "double", 30, 7.5);
    w.put(DS_VOLTS, "double", 31, 12.6);
  };
  const both = async (robot: (w: WpilogWriter) => void) => {
    const files = [
      { name: "robot.wpilog", data: robotLog(robot) },
      { name: "ds.wpilog", data: dsLog(dsVolts) },
    ];
    return (await loadRun(files)).run;
  };

  test.each([
    ["no", brownout],
    ["only unusable", (w: WpilogWriter) => (brownout(w), w.put(VOLTS, "double", 0, 0), w.put(VOLTS, "double", 5, NaN))],
  ])("a robot log with %s voltage leaves voltage to the DS log and keeps its brownout flag", async (_, robot) => {
    const run = await both(robot);
    expect(run.alignmentSure).toBe(true);
    const result = check(run);
    expect(result.findings).toMatchObject([{ key: "battery.dip", source: "ds", severity: "serious", count: 2 }]);
    expect(result.skipped).toEqual([]);
  });

  test("a brownout after the robot log ended comes from the DS log and names no motors", async () => {
    const run = (await loadRun(lateBrownout(47.98))).run;
    expect(run.alignmentSure).toBe(true);
    const brownouts = (run: Run) => check(run).findings.filter(({ key }) => key !== "battery.resting");
    expect(brownouts(run)).toMatchObject([
      {
        key: "battery.dip.ds",
        source: "ds",
        title: "Brownout for 2.0 s",
        at: { start: 51, end: 53 },
        detail: ["The brownout flag came on in 1 of 1", "From the Driver Station log, because the robot log had ended"],
      },
    ]);

    // The same brownout while the robot log still ran does name them, and is not reported twice.
    const during = brownouts((await loadRun(lateBrownout(56))).run);
    expect(during).toMatchObject([{ key: "battery.dip", source: "robot" }]);
    expect(during[0].detail.join()).toContain("Drawing most: Left Motor 40 A");
  });

  test("a flag after the log with the voltage ended has no voltage", async () => {
    const run = (await loadRun(flagAfterVoltage(47.98))).run;
    expect(run.alignmentSure).toBe(true);
    expect(check(run).findings).toMatchObject([{ key: "battery.dip", source: "ds", title: "Brownout for 2.0 s" }]);
  });

  test("a flag from a log that cannot be lined up is reported on its own", async () => {
    const run = await both(brownout);
    run.alignmentSure = false;
    expect(check(run).findings).toMatchObject([
      { key: "battery.dip", source: "ds", severity: "warning", count: 1, at: { start: 30, end: 31 } },
      { key: "battery.brownout", source: "robot", severity: "serious", title: "Brownout for 1.0 s" },
    ]);
  });

  test("brownouts are reported when no log has voltage", async () => {
    const result = check(await robotRun(brownout));
    expect(result.findings).toMatchObject([{ severity: "serious", title: "Brownout for 1.0 s" }]);
    expect(result.skipped).toMatchObject([{ group: "power", what: "Battery voltage" }]);
  });

  test("a log with voltage and no brownout flag lists brownouts as skipped and still reports dips", async () => {
    const result = check(await robotRun(dip(7.5)));
    expect(result.findings).toMatchObject([{ key: "battery.dip" }]);
    expect(result.skipped).toEqual([{ group: "power", what: "Brownouts", why: "The robot log does not record a usable brownout flag" }]);
  });

  test("a log with voltage and a brownout flag skips neither", async () => {
    const run = await robotRun((w) => {
      dip(7.5)(w);
      brownout(w);
    });
    expect(check(run).skipped).toEqual([]);
  });

  test("no voltage is listed as skipped", async () => {
    const { skipped } = check(await robotRun(() => {}));
    expect(skipped.map(({ what }) => what)).toEqual(["Battery voltage", "Brownouts"]);
  });

  test("a log without enabled data gives nothing", async () => {
    const run = await robotRun((w) => w.put(VOLTS, "double", 0, 6));
    run.robot!.phases = null;
    expect(check(run).findings).toEqual([]);
  });
});
