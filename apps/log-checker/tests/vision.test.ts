import { describe, expect, test } from "vitest";
import { visionCheck } from "../src/checks/vision.ts";
import { limits } from "../src/limits.ts";
import { loadRun } from "../src/run/load.ts";
import { oddRobotLog } from "./support/match.ts";
import { robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const CAM = "Front Camera";
const connected = (w: WpilogWriter, t: number, value: boolean, cam = CAM) =>
  w.put(`/Camera/${cam}/IsConnected`, "boolean", t, value);
const poses = (w: WpilogWriter, kind: "Accepted" | "Rejected", t: number, count: number) =>
  w.put(`/RealOutputs/Vision/${CAM}/${kind} Poses`, "struct:Pose3d[]", t, new Uint8Array(56 * count));
const reasons = (w: WpilogWriter, t: number, list: string[]) =>
  w.put(`/RealOutputs/Vision/${CAM}/Rejected Reason`, "string[]", t, list);

/** One result every 0.1 s from 11 s on, the reason written only when it changes. */
function results(w: WpilogWriter, accepted: number, rejected: [string, number][]) {
  let t = 11;
  for (let i = 0; i < accepted; i++) poses(w, "Accepted", (t += 0.1), 1);
  for (const [reason, count] of rejected) {
    reasons(w, t + 0.1, [reason]);
    for (let i = 0; i < count; i++) poses(w, "Rejected", (t += 0.1), 1);
  }
}

const check = async (build: (w: WpilogWriter) => void) => visionCheck.run(await robotRun(build), limits);

describe("camera connection", () => {
  const drop = (sec: number) =>
    check((w) => {
      connected(w, 0, true);
      connected(w, 20, false);
      connected(w, 20 + sec, true);
    });

  test("0.5 s camera drop warns, 3 s is serious", async () => {
    expect((await drop(0.5)).findings).toMatchObject([
      { key: `vision.disconnect.${CAM}`, severity: "warning", title: `${CAM} disconnected for 0.5 s`, count: 1 },
    ]);
    expect((await drop(3)).findings).toMatchObject([{ severity: "serious", at: { start: 20, end: 23 } }]);
  });

  test("a drop just under 2 s does not read as 2.0 s", async () => {
    expect((await drop(1.97)).findings[0]).toMatchObject({ severity: "warning", title: `${CAM} disconnected for 1.97 s` });
  });

  test("a 2 s drop is serious whatever the rounding of its times", async () => {
    const { findings } = await check((w) => {
      connected(w, 0, true);
      connected(w, 14.4, false);
      connected(w, 16.4, true);
    });
    expect(findings).toMatchObject([{ severity: "serious", title: `${CAM} disconnected for 2.0 s` }]);
  });

  test("repeated drops are one finding with the longest", async () => {
    const { findings } = await check((w) => {
      connected(w, 0, true);
      for (const [from, to] of [[15, 15.2], [20, 23], [40, 41]]) {
        connected(w, from, false);
        connected(w, to, true);
      }
    });
    expect(findings).toMatchObject([{ severity: "serious", count: 3, at: { start: 20, end: 23 } }]);
  });

  test("never connected is serious", async () => {
    expect((await check((w) => connected(w, 0, false))).findings).toMatchObject([
      { severity: "serious", title: `${CAM} never connected`, count: 1 },
    ]);
  });

  test("down for all of a short enabled time is serious", async () => {
    const run = await robotRun(
      (w) => {
        connected(w, 0, true);
        connected(w, 5, false);
      },
      [{ start: 10, end: 11, mode: "teleop" }],
    );
    expect(visionCheck.run(run, limits).findings).toMatchObject([
      { severity: "serious", title: `${CAM} was disconnected the whole time the robot was enabled` },
    ]);
  });

  test("drop while disabled is ignored", async () => {
    const { findings } = await check((w) => {
      connected(w, 0, false);
      connected(w, 2, true);
      connected(w, 70, false);
    });
    expect(findings).toEqual([]);
  });
});

describe("rejected results", () => {
  const reasonsUsed: [string, number][] = [["High Ambiguity", 71], ["Distance from Tag", 40], ["Invalid Location", 6]];

  test("64% rejected", async () => {
    const { findings } = await check((w) => results(w, 66, reasonsUsed));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      key: `vision.rejected.${CAM}`,
      severity: "warning",
      at: null,
      count: 117,
      countText: "117 of 183 results were rejected",
      title: "Front Camera: 64% of results rejected",
      detail: ["High Ambiguity 71, Distance from Tag 40, Invalid Location 6"],
    });
  });

  test("same reason many times in a row is counted every time", async () => {
    const { findings } = await check((w) => results(w, 5, [["High Ambiguity", 30]]));
    expect(findings).toMatchObject([{ severity: "serious", count: 30, detail: ["High Ambiguity 30"] }]);
  });

  test("one loop with several poses counts each", async () => {
    const { findings } = await check((w) => {
      reasons(w, 15, ["High Ambiguity", "Invalid Location", "High Ambiguity"]);
      for (let i = 0; i < 10; i++) poses(w, "Rejected", 15 + i, 3);
    });
    expect(findings).toMatchObject([{ count: 30, detail: ["High Ambiguity 20, Invalid Location 10"] }]);
  });

  test("Spinning Too Fast is left out of the percentage but listed", async () => {
    const { findings } = await check((w) => results(w, 10, [["High Ambiguity", 30], ["Spinning Too Fast", 100]]));
    expect(findings[0]).toMatchObject({ title: `${CAM}: 75% of results rejected`, count: 30 });
    expect(findings[0].detail[0]).toBe("Spinning Too Fast 100, High Ambiguity 30");
    expect(findings[0].detail[1]).toContain("on purpose");
  });

  test("half is fine, just over half does not read as 50%", async () => {
    expect((await check((w) => results(w, 30, [["High Ambiguity", 30]]))).findings).toEqual([]);
    const { findings } = await check((w) => results(w, 149, [["High Ambiguity", 150]]));
    expect(findings[0].title).toBe(`${CAM}: 50.2% of results rejected`);
  });

  test("19 results is too few to judge", async () => {
    const { findings, skipped } = await check((w) => results(w, 0, [["High Ambiguity", 19]]));
    expect(findings).toEqual([]);
    expect(skipped).toContainEqual({
      group: "vision",
      what: `${CAM} rejected results`,
      why: "Only 19 results while enabled; it takes at least 20 to judge",
    });
  });

  test("works without reasons", async () => {
    const { findings } = await check((w) => {
      reasons(w, 0, [""]);
      for (let i = 0; i < 30; i++) poses(w, "Rejected", 15 + i, 1);
      poses(w, "Accepted", 50, 0);
    });
    expect(findings).toMatchObject([{ title: `${CAM}: 100% of results rejected`, detail: [] }]);
  });

  test("results while disabled do not count", async () => {
    const { findings } = await check((w) => {
      for (let i = 0; i < 30; i++) poses(w, "Rejected", 1 + i * 0.1, 1);
    });
    expect(findings).toEqual([]);
  });
});

describe("the graph of rejected results", () => {
  const drawn = async (build: (w: WpilogWriter) => void) => {
    const { evidence } = (await check(build)).findings[0];
    expect(evidence).toHaveLength(1);
    return evidence[0];
  };

  test("agrees with the title on the made-up match", async () => {
    const { run } = await loadRun([{ name: "robot.wpilog", data: oddRobotLog() }]);
    const found = visionCheck.run(run, limits).findings.find(({ key }) => key === `vision.rejected.${CAM}`)!;
    const { series, unit, limit } = found.evidence[0];
    const average = series.v.reduce((sum, v) => sum + v, 0) / series.v.length;
    expect(Math.abs(average - Number.parseFloat(found.title.split(": ")[1]))).toBeLessThan(3);
    expect({ unit, limit }).toEqual({ unit: "%", limit: 50 });
  });

  test("leaves out expected reasons, as the title does", async () => {
    const line = await drawn((w) => results(w, 10, [["High Ambiguity", 30], ["Spinning Too Fast", 100]]));
    // All that count are before 15 s. After that every result was rejected on purpose, so there is no share.
    expect(line.series).toEqual({ t: [10], v: [75] });
  });

  test("has no line where there were no results", async () => {
    const line = await drawn((w) => {
      for (let i = 0; i < 30; i++) poses(w, "Rejected", 11 + i * 0.1, 1);
      for (let i = 0; i < 30; i++) poses(w, i < 10 ? "Accepted" : "Rejected", 41 + i * 0.1, 1);
    });
    expect(line.series.t).toEqual([10, 40]);
    expect(line.until).toEqual([15, 45]);
    expect(line.series.v).toEqual([100, expect.closeTo(66.67, 1)]);
  });
});

describe("what could not be checked", () => {
  test("no camera fields is listed as skipped", async () => {
    expect(await check(() => {})).toEqual({
      findings: [],
      skipped: [{ group: "vision", what: "Cameras", why: "The log has no camera or vision fields" }],
    });
  });

  test("a camera with only one kind of data lists the other", async () => {
    const onlyConnection = await check((w) => connected(w, 0, true));
    expect(onlyConnection.skipped).toMatchObject([{ what: `${CAM} rejected results` }]);
    const onlyResults = await check((w) => results(w, 30, []));
    expect(onlyResults.skipped).toMatchObject([{ what: `${CAM} connection` }]);
  });

  test("no enabled field gives nothing", async () => {
    const run = await robotRun((w) => connected(w, 0, false));
    run.robot!.phases = null;
    expect(visionCheck.run(run, limits).findings).toEqual([]);
  });
});
