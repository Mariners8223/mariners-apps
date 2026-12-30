import { describe, expect, test } from "vitest";
import { canCheck } from "../src/checks/can.ts";
import { limits } from "../src/limits.ts";
import { loadRun, type Run } from "../src/run/load.ts";
import { dsLog, dsRun, robotLog, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const CAN = "/SystemStats/Network/CAN0";
const DS_CAN = "DS:/Dscomm/Status/Resources/CanBusUtilizations/0";
const check = (run: Run) => canCheck.run(run, limits);

/** Port 0 idles at 40% and is at `pct` from `from` for `sec` seconds. */
function busy(pct: number, sec: number, from = 20) {
  return (w: WpilogWriter) => {
    w.put(`${CAN}/Utilization`, "double", 0, 40);
    w.put(`${CAN}/Utilization`, "double", from, pct);
    w.put(`${CAN}/Utilization`, "double", from + sec, 40);
  };
}

describe("usage", () => {
  test("CAN 75% for 1 s warns", async () => {
    expect(check(await robotRun(busy(75, 1))).findings).toMatchObject([
      {
        key: "can.usage.0",
        group: "can",
        source: "robot",
        severity: "warning",
        title: "CAN port 0 usage reached 75%",
        at: { start: 20, end: 21 },
        count: 1,
      },
    ]);
  });

  test("CAN 95% for 1 s is serious", async () => {
    expect(check(await robotRun(busy(95, 1))).findings).toMatchObject([{ severity: "serious" }]);
  });

  test("CAN 95% for 0.2 s is ignored", async () => {
    expect(check(await robotRun(busy(95, 0.2))).findings).toEqual([]);
  });

  test("CAN 95% while disabled is ignored", async () => {
    expect(check(await robotRun(busy(95, 3, 2))).findings).toEqual([]);
  });

  test("a value that holds from before the enable counts from the enable on", async () => {
    const run = await robotRun((w) => w.put(`${CAN}/Utilization`, "double", 1, 80));
    expect(check(run).findings).toMatchObject([{ at: { start: 10, end: 60 } }]);
  });

  test("repeats become one item with the worst case", async () => {
    const run = await robotRun((w) => {
      busy(75, 1, 20)(w);
      busy(85, 1, 30)(w);
      busy(72, 1, 40)(w);
    });
    expect(check(run).findings).toMatchObject([{ count: 3, at: { start: 30, end: 31 } }]);
  });
});

describe("odd values and worst cases", () => {
  test("NaN and Infinity never become the reported peak", async () => {
    const run = await robotRun((w) => {
      busy(75, 2)(w);
      w.put(`${CAN}/Utilization`, "double", 20.5, Infinity);
      w.put(`${CAN}/Utilization`, "double", 21, NaN);
    });
    const [finding] = check(run).findings;
    expect(finding).toMatchObject({ severity: "warning", title: "CAN port 0 usage reached 75%" });
    expect(finding.evidence[0].series.v.every(Number.isFinite)).toBe(true);
  });

  test("a serious item shows the period that made it serious, not a higher short spike", async () => {
    const run = await robotRun((w) => {
      busy(92, 1, 20)(w);
      busy(75, 1, 30)(w);
      w.put(`${CAN}/Utilization`, "double", 30.5, 99);
      w.put(`${CAN}/Utilization`, "double", 30.7, 75);
    });
    expect(check(run).findings).toMatchObject([
      { severity: "serious", title: "CAN port 0 usage reached 92%", at: { start: 20, end: 21 }, count: 2 },
    ]);
  });

  test("usage without error, interface or fault fields lists CAN errors as skipped", async () => {
    expect(check(await robotRun(busy(40, 1))).skipped).toEqual([
      { group: "can", what: "CAN errors", why: "The robot log does not record them" },
    ]);
  });

  test.each(["RX/Errors", "InterfaceUp"])("with %s, CAN errors are not skipped", async (field) => {
    const run = await robotRun((w) => {
      busy(40, 1)(w);
      w.put(`${CAN}/${field}`, "int64", 0, 0);
    });
    expect(check(run).skipped).toEqual([]);
  });
});

describe("errors and faults", () => {
  const used = (w: WpilogWriter) => w.put(`${CAN}/Utilization`, "double", 0, 40);

  test("rising CAN error count warns, with how many", async () => {
    const run = await robotRun((w) => {
      used(w);
      w.put(`${CAN}/RX/Errors`, "int64", 0, 5);
      w.put(`${CAN}/RX/Errors`, "int64", 5, 7); // disabled, not counted
      w.put(`${CAN}/RX/Errors`, "int64", 20, 10);
      w.put(`${CAN}/TX/Errors`, "int64", 0, 0);
      w.put(`${CAN}/TX/Errors`, "int64", 30, 9);
    });
    expect(check(run).findings).toMatchObject([
      { key: "can.errors.0", severity: "warning", title: "CAN port 0 errors went up by 12", count: 2, at: { start: 30, end: 30 } },
    ]);
    // 12 is the sum of both jumps, so the general "worst one shown" would be wrong.
    expect(check(run).findings[0].countText).toBe("It went up 2 times. The biggest jump, by 9, is shown");
  });

  test("rising fault count warns, with how many", async () => {
    const run = await robotRun((w) => {
      w.put("/SystemStats/FaultCounts/CANBusDown", "int64", 0, 1);
      w.put("/SystemStats/FaultCounts/CANBusDown", "int64", 20, 3);
    });
    expect(check(run).findings).toMatchObject([
      { key: "can.faults.CANBusDown", severity: "warning", title: "CAN bus down fault count went up by 2", count: 1 },
    ]);
  });

  test("port going down is serious", async () => {
    const run = await robotRun((w) => {
      used(w);
      w.put(`${CAN}/InterfaceUp`, "boolean", 0, true);
      w.put(`${CAN}/InterfaceUp`, "boolean", 20, false);
      w.put(`${CAN}/InterfaceUp`, "boolean", 23, true);
    });
    expect(check(run).findings).toMatchObject([
      { key: "can.down.0", severity: "serious", title: "CAN port 0 went down", count: 1, at: { start: 20, end: 23 } },
    ]);
  });

  test("a port that was never up, or has no traffic, is ignored", async () => {
    const run = await robotRun((w) => {
      used(w);
      w.put(`${CAN}/InterfaceUp`, "boolean", 0, false);
      w.put("/SystemStats/Network/CAN1/Utilization", "double", 0, 0);
      w.put("/SystemStats/Network/CAN1/InterfaceUp", "boolean", 0, true);
      w.put("/SystemStats/Network/CAN1/InterfaceUp", "boolean", 20, false);
    });
    expect(check(run).findings).toEqual([]);
  });
});

describe("sources", () => {
  const both = async (robot: (w: WpilogWriter) => void) => {
    const files = [
      { name: "robot.wpilog", data: robotLog(robot) },
      { name: "ds.wpilog", data: dsLog((w) => w.put(DS_CAN, "double", 0, 80)) },
    ];
    return (await loadRun(files)).run;
  };

  test("DS log is not used when the robot log has CAN data", async () => {
    expect(check(await both(busy(40, 1))).findings).toEqual([]);
  });

  test("DS log is used only when the robot log has no CAN data", async () => {
    expect(check(await both(() => {})).findings).toMatchObject([{ key: "can.usage.0", source: "ds" }]);
  });

  test("a DS log alone gives usage and says errors are not checked", async () => {
    const result = check(await dsRun((w) => w.put(DS_CAN, "double", 0, 80)));
    expect(result.findings).toMatchObject([{ source: "ds", title: "CAN port 0 usage reached 80%" }]);
    expect(result.skipped).toEqual([{ group: "can", what: "CAN errors", why: "Needs an AdvantageKit log" }]);
  });

  test("no CAN data is listed as skipped", async () => {
    const result = check(await robotRun(() => {}));
    expect(result.findings).toEqual([]);
    expect(result.skipped.map(({ what }) => what)).toEqual(["CAN usage", "CAN errors"]);
  });
});
