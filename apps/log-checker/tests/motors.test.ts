import { describe, expect, test } from "vitest";
import { batteryCheck } from "../src/checks/battery.ts";
import { partnerGroup } from "../src/checks/motorNames.ts";
import { motorsCheck } from "../src/checks/motors.ts";
import { limits } from "../src/limits.ts";
import { dsRun, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const DRIVES = ["Front_Left", "Front_Right", "Back_Left", "Back_Right"].map((c) => `Drivebase/${c} Drive Motor`);
const FL = DRIVES[0];

const put = (w: WpilogWriter, motor: string, field: string, t: number, value: number) =>
  w.put(`/Motors/${motor}/${field}`, "double", t, value);

/** A healthy motor: its supply voltage wiggles all the time, also when idle. */
function alive(w: WpilogWriter, motor: string, from = 0, to = 60) {
  put(w, motor, "CurrentDraw", from, 0.1);
  for (let i = 0; from + i * 0.1 < to; i++) put(w, motor, "VoltageInput", from + i * 0.1, 12 + (i % 2) * 0.01);
}

const check = async (build: (w: WpilogWriter) => void) => motorsCheck.run(await robotRun(build), limits);
const found = async (build: (w: WpilogWriter) => void) => (await check(build)).findings;

test("partner groups drop sides and numbers", () => {
  for (const name of DRIVES) expect(partnerGroup(name)).toBe("Drivebase/Drive Motor");
  expect(partnerGroup("FrontLeftDrive")).toBe("Drive");
  expect(partnerGroup("Shooter Follower Motor 1")).toBe("Shooter Follower Motor");
  expect(partnerGroup("Rear Feedback Motor")).toBe("Feedback Motor");
});

describe("total current", () => {
  const draw = (amps: number, sec: number) =>
    found((w) => {
      for (const motor of DRIVES) {
        put(w, motor, "CurrentDraw", 0, 1);
        put(w, motor, "CurrentDraw", 20, amps / 4);
        put(w, motor, "CurrentDraw", 20 + sec, 1);
      }
    });

  test("total 200 A for 1.5 s warns", async () => {
    expect((await draw(200, 1.5)).filter((f) => f.key === "motor.total")).toMatchObject([
      { group: "power", severity: "warning", title: "Total motor current reached 200 A", at: { start: 20, end: 21.5 } },
    ]);
  });

  test("short or low peaks are fine, and just over does not read as 180", async () => {
    expect((await draw(200, 0.8)).filter((f) => f.key === "motor.total")).toEqual([]);
    expect((await draw(180, 2)).filter((f) => f.key === "motor.total")).toEqual([]);
    expect((await draw(180.2, 2)).find((f) => f.key === "motor.total")!.title).toBe(
      "Total motor current reached 180.2 A",
    );
  });
});

describe("partners", () => {
  const power = (watts: number[]) =>
    found((w) =>
      watts.forEach((value, i) => {
        alive(w, DRIVES[i]);
        put(w, DRIVES[i], "PowerDraw", 0, value);
      }),
    );

  test("one drive motor at twice the power of its three partners warns", async () => {
    expect(await power([200, 100, 100, 100])).toMatchObject([
      {
        key: `motor.partner.${FL}`,
        severity: "warning",
        title: "Front_Left Drive Motor used 2.0 times the power of its partners",
        detail: ["200 W on average; the middle of the 4 Drive Motor motors is 100 W"],
      },
    ]);
  });

  test("the graph shows averages of the motor and of the middle of its group, with gaps while disabled", async () => {
    const run = await robotRun(
      (w) =>
        [200, 90, 100, 110].forEach((value, i) => {
          alive(w, DRIVES[i]);
          put(w, DRIVES[i], "PowerDraw", 0, value);
          // Half of the second stretch of 5 s at no power for the first motor.
          if (i === 0) for (const [t, watts] of [[15, 0], [17.5, 200]]) put(w, DRIVES[i], "PowerDraw", t, watts);
        }),
      [{ start: 10, end: 25, mode: "auto" }, { start: 28, end: 38, mode: "teleop" }],
    );
    const { evidence } = motorsCheck.run(run, limits).findings.find(({ key }) => key === `motor.partner.${FL}`)!;
    expect(evidence).toEqual([
      {
        label: "Front_Left Drive Motor",
        unit: "W",
        series: { t: [10, 15, 20, 28, 33], v: [200, 100, 200, 200, 200] },
        until: [15, 20, 25, 33, 38],
      },
      {
        label: "Middle of the 4 Drive Motor motors",
        unit: "W",
        // With the first motor at 100 the middle of 90, 100, 100 and 110 is 100, else that of 90, 100, 110 and 200.
        series: { t: [10, 15, 20, 28, 33], v: [105, 100, 105, 105, 105] },
        until: [15, 20, 25, 33, 38],
      },
    ]);
  });

  test("the average is over time, not records", async () => {
    const findings = await found((w) => {
      for (const motor of DRIVES) {
        alive(w, motor);
        put(w, motor, "PowerDraw", 0, 100);
      }
      // Many records in one second must not outweigh the other 49.
      for (let i = 0; i < 100; i++) put(w, FL, "PowerDraw", 20 + i * 0.01, 900 + i);
      put(w, FL, "PowerDraw", 21, 100);
    });
    expect(findings).toEqual([]);
  });

  test("idle motors and two motors are not flagged", async () => {
    expect(await power([10, 1, 1, 1])).toEqual([]);
    expect(await power([200, 100])).toEqual([]);
  });

  test("two motors are not a group, and that is listed", async () => {
    const { skipped } = await check((w) => {
      for (const motor of DRIVES.slice(0, 2)) {
        alive(w, motor);
        put(w, motor, "PowerDraw", 0, 100);
      }
    });
    expect(skipped.map((s) => s.what)).toContain("Motors working harder than their partners");
  });

  test("a motor that never answered does not pull the median down", async () => {
    const findings = await found((w) => {
      for (const [i, value] of [130, 100, 100].entries()) {
        alive(w, DRIVES[i]);
        put(w, DRIVES[i], "PowerDraw", 0, value);
      }
      for (const field of ["CurrentDraw", "PowerDraw"]) put(w, DRIVES[3], field, 0, 0);
    });
    expect(findings).toEqual([]);
  });
});

describe("temperature", () => {
  const heat = (celsius: number) =>
    found((w) => {
      alive(w, FL);
      put(w, FL, "Temperature", 0, 30);
      put(w, FL, "Temperature", 20, celsius);
      put(w, FL, "Temperature", 30, 30);
    });

  test("75 C warns, 95 C is serious", async () => {
    expect(await heat(75)).toMatchObject([
      { key: `motor.hot.${FL}`, severity: "warning", title: "Front_Left Drive Motor reached 75 C" },
    ]);
    expect(await heat(95)).toMatchObject([{ severity: "serious", at: { start: 20, end: 30 } }]);
    expect(await heat(70)).toEqual([]);
    expect((await heat(90.2))[0].title).toBe("Front_Left Drive Motor reached 90.2 C");
  });

  test("NaN and infinite are never the peak", async () => {
    for (const bad of [NaN, Infinity]) expect(await heat(bad)).toEqual([]);
  });
});

describe("frozen values", () => {
  /** A working motor, as far as the frozen check can tell. */
  const running = (w: WpilogWriter, from = 0) => put(w, FL, "VoltageOutput", from, 6);

  /** FL stops changing from 20 s to 23 s. */
  const stall = (w: WpilogWriter) => {
    running(w);
    alive(w, FL, 0, 20.05);
    for (let i = 0; i < 370; i++) put(w, FL, "VoltageInput", 23 + i * 0.1, 11 + (i % 2) * 0.01);
    alive(w, DRIVES[1]);
  };

  test("frozen motor", async () => {
    const f = await found(stall);
    expect(f).toMatchObject([{ key: `motor.frozen.${FL}`, severity: "warning", count: 1, at: { start: 20, end: 23 } }]);
    expect(f[0].title).toBe("Front_Left Drive Motor values froze for 3.0 s, it may have disconnected");
  });

  test("stays frozen to the end of the enabled time", async () => {
    const f = await found((w) => {
      running(w);
      alive(w, FL, 0, 50.05);
      alive(w, DRIVES[1]);
    });
    expect(f).toMatchObject([{ at: { start: 50, end: 60 } }]);
  });

  test("a record that repeats the value is not a change", async () => {
    const f = await found((w) => {
      running(w);
      alive(w, FL, 0, 50.05);
      for (let i = 0; i < 100; i++) put(w, FL, "VoltageInput", 50.1 + i * 0.1, 12);
      alive(w, DRIVES[1]);
    });
    expect(f).toHaveLength(1);
  });

  // A real TalonFX at rest on a steady battery can hold every value for 20 s.
  test("a stopped motor that holds still is not frozen", async () => {
    const f = await found((w) => {
      put(w, FL, "VoltageOutput", 0, 0);
      put(w, FL, "CurrentOutput", 0, -0.4);
      alive(w, FL, 0, 20);
      alive(w, DRIVES[1]);
    });
    expect(f).toEqual([]);
  });

  test("current alone shows a motor was working", async () => {
    const f = await found((w) => {
      put(w, FL, "CurrentOutput", 0, -12);
      alive(w, FL, 0, 50.05);
      alive(w, DRIVES[1]);
    });
    expect(f).toHaveLength(1);
  });

  test("a supply that reads 0 V and stays there is frozen", async () => {
    const f = await found((w) => {
      alive(w, FL, 0, 50.05);
      put(w, FL, "VoltageInput", 50.1, 0);
      alive(w, DRIVES[1]);
    });
    expect(f).toMatchObject([{ at: { start: 50.1, end: 60 } }]);
  });

  test("still while disabled is fine", async () => {
    const f = await found((w) => {
      running(w, 10);
      alive(w, FL, 10, 60);
      alive(w, DRIVES[1]);
    });
    expect(f).toEqual([]);
  });

  test("everything frozen together is not a motor problem", async () => {
    const f = await found((w) => {
      running(w);
      for (const motor of DRIVES.slice(0, 2)) {
        alive(w, motor, 0, 20);
        alive(w, motor, 30, 60);
      }
    });
    expect(f).toEqual([]);
  });

  test("a motor that never logged anything is listed as skipped, not frozen", async () => {
    const { findings, skipped } = await check((w) => {
      put(w, FL, "CurrentDraw", 0, 0);
      alive(w, DRIVES[1]);
      alive(w, DRIVES[2]);
    });
    expect(findings).toEqual([]);
    expect(skipped).toContainEqual({
      group: "drive",
      what: "Front_Left Drive Motor",
      why: "It only ever logged zeros, so there is nothing to check. It may not be connected",
    });
  });
});

describe("a motor without power", () => {
  const dead = (w: WpilogWriter) => {
    for (const field of ["CurrentDraw", "VoltageInput", "PowerDraw", "Temperature"]) put(w, FL, field, 0, 0);
  };
  const SILENT = {
    key: `motor.silent.${FL}`,
    group: "drive",
    severity: "warning",
    title: "Front_Left Drive Motor read 0 V the whole time the robot was enabled, it may not be connected",
    detail: ["Other motors did have power"],
    at: null,
    count: 1,
  };

  test("0 V for all enabled time warns while others show voltage, and is not also listed as unchecked", async () => {
    const { findings, skipped } = await check((w) => {
      dead(w);
      alive(w, DRIVES[1]);
      alive(w, DRIVES[2]);
    });
    expect(findings).toMatchObject([SILENT]);
    expect(findings).toHaveLength(1);
    expect(skipped.map(({ what }) => what)).not.toContain("Front_Left Drive Motor");
  });

  test("one that lost its power before the enable is not called frozen too, or compared with its partners", async () => {
    const findings = await found((w) => {
      alive(w, FL, 0, 5);
      put(w, FL, "VoltageInput", 5, 0);
      put(w, FL, "PowerDraw", 0, 0);
      for (const [i, value] of [130, 100, 100].entries()) {
        alive(w, DRIVES[i + 1]);
        put(w, DRIVES[i + 1], "PowerDraw", 0, value);
      }
    });
    expect(findings).toMatchObject([SILENT]);
    expect(findings).toHaveLength(1);
  });

  test("no motor with voltage, or some voltage while enabled, is no warning", async () => {
    expect(await found(dead)).toEqual([]);
    const some = await found((w) => {
      dead(w);
      put(w, FL, "VoltageInput", 59, 12);
      alive(w, DRIVES[1]);
    });
    expect(some.filter(({ key }) => key.startsWith("motor.silent"))).toEqual([]);
  });
});

describe("current that is not a number", () => {
  // The robot code divides by the supply voltage, so a Spark that drops out logs infinite current.
  const dropsOut = (w: WpilogWriter) => {
    for (const motor of DRIVES) {
      alive(w, motor);
      put(w, motor, "CurrentDraw", 0, 10);
      put(w, motor, "PowerDraw", 0, 100);
    }
    put(w, FL, "CurrentDraw", 0, 170);
    put(w, FL, "PowerDraw", 0, 900);
    put(w, FL, "CurrentDraw", 10.5, Infinity);
    put(w, FL, "PowerDraw", 10.5, NaN);
  };

  test("counts as 0 in the total and among partners", async () => {
    // The old values would be 200 A in total, and nine times the power of its partners.
    expect((await found(dropsOut)).map(({ key }) => key)).toEqual([]);
  });

  test("does not leave a dead motor under Drawing most", async () => {
    const run = await robotRun((w) => {
      dropsOut(w);
      w.put("/SystemStats/BatteryVoltage", "double", 0, 12.6);
      w.put("/SystemStats/BatteryVoltage", "double", 40, 6.5);
      w.put("/SystemStats/BatteryVoltage", "double", 41, 12.6);
    });
    const [dip] = batteryCheck.run(run, limits).findings;
    expect(dip.detail[0]).toMatch(/^Drawing most: /);
    expect(dip.detail[0]).not.toContain("Front_Left");
    // Also not when there is room for it.
    const two = await robotRun((w) => {
      w.put("/SystemStats/BatteryVoltage", "double", 0, 6.5);
      put(w, FL, "CurrentDraw", 0, Infinity);
      put(w, DRIVES[1], "CurrentDraw", 0, 10);
    });
    expect(batteryCheck.run(two, limits).findings[0].detail).toEqual(["Drawing most: Front_Right Drive Motor 10 A"]);
  });
});

describe("faults", () => {
  const faults = (...values: [number, string][]) =>
    check((w) => {
      alive(w, FL);
      for (const [t, value] of values) w.put(`/Motors/${FL}/CurrentFaults`, "string", t, value);
    });

  test("CurrentFaults changing from kOk to kCANDisconnected warns", async () => {
    const { findings } = await faults([0, "kOk"], [20, "kCANDisconnected"], [25, "Ok"]);
    expect(findings).toMatchObject([
      {
        key: `motor.fault.${FL}`,
        severity: "warning",
        title: "Front_Left Drive Motor reported kCANDisconnected",
        at: { start: 20, end: 25 },
        count: 1,
      },
    ]);
  });

  test("a fault is counted each time it is new, not each enable", async () => {
    const run = await robotRun(
      (w) => {
        alive(w, FL);
        for (const [t, value] of [[0, "kTimeout"], [42, "kOk"], [45, "kTimeout"]] as const) {
          w.put(`/Motors/${FL}/CurrentFaults`, "string", t, value);
        }
      },
      [{ start: 10, end: 20, mode: "auto" }, { start: 30, end: 60, mode: "teleop" }],
    );
    expect(motorsCheck.run(run, limits).findings).toMatchObject([{ count: 2 }]);
  });

  test("a fault while disabled is ignored", async () => {
    expect((await faults([0, "kCANDisconnected"], [5, "kOk"])).findings).toEqual([]);
  });

  test("no fault text at all is listed as skipped", async () => {
    expect((await faults([0, ""])).skipped.map((s) => s.what)).toContain("Motor fault messages");
    expect((await faults([0, "kOk"])).skipped.map((s) => s.what)).not.toContain("Motor fault messages");
  });
});

describe("what could not be checked", () => {
  const BOARD = "Power board";

  test("very short current spikes are listed only when motor currents were logged", async () => {
    const SPIKES = {
      group: "power",
      what: "Very short current spikes",
      why: "The motors report their current only about 10 times a second, so a very short spike can be missed",
    };
    expect((await check((w) => alive(w, FL))).skipped).toContainEqual(SPIKES);
    expect((await check(() => {})).skipped).not.toContainEqual(SPIKES);
  });

  test("missing disconnect data and power board are listed as skipped", async () => {
    const { skipped } = await check((w) => alive(w, FL));
    expect(skipped).toContainEqual(expect.objectContaining({ what: "Motor disconnects" }));
    expect(skipped).toContainEqual({ group: "power", what: BOARD, why: "The robot code does not log it" });
    // One motor: nothing to compare it with.
    expect(skipped.map((s) => s.what)).toEqual(
      expect.arrayContaining(["Frozen motor values", "Motor temperature", "Motors working harder than their partners"]),
    );
  });

  test("a logged power board is still not checked", async () => {
    const { skipped } = await check((w) => w.put("/PowerDistribution/TotalCurrent", "double", 0, 3));
    expect(skipped).toContainEqual({ group: "power", what: BOARD, why: "This page does not check it yet" });
  });

  test("without a robot log nothing is said about the robot code", async () => {
    const { skipped } = motorsCheck.run(await dsRun(() => {}), limits);
    expect(skipped).toContainEqual({ group: "power", what: BOARD, why: "Needs an AdvantageKit log" });
  });

  test("no motor fields at all", async () => {
    const { skipped } = await check(() => {});
    expect(skipped.map((s) => s.what)).toEqual([BOARD, "Motors"]);
  });
});
