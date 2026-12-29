import { describe, expect, test } from "vitest";
import { swerveCheck } from "../src/checks/swerve.ts";
import { limits } from "../src/limits.ts";
import { dsRun, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const magnet = (w: WpilogWriter, t: number, value: string, field = "MagentHleath", module = "Front_Left") =>
  w.put(`/SwerveModule/${module}/${field}`, "string", t, value);
const check = async (build: (w: WpilogWriter) => void) => swerveCheck.run(await robotRun(build), limits);
const state = (value: string) => check((w) => magnet(w, 0, value));

describe("swerve encoder magnet", () => {
  test("magnet orange warns, red is serious, green is fine", async () => {
    expect((await state("Magnet_Orange")).findings).toMatchObject([
      {
        key: "swerve.magnet.Front_Left",
        group: "drive",
        severity: "warning",
        title: "Front_Left swerve encoder magnet is orange",
      },
    ]);
    expect((await state("Magnet_Red")).findings).toMatchObject([{ severity: "serious" }]);
    expect((await state("Magnet_Invalid")).findings).toMatchObject([{ severity: "serious" }]);
    expect((await state("Magnet_Green")).findings).toEqual([]);
  });

  test("accepts MagentHleath and MagnetHealth", async () => {
    const { findings } = await check((w) => {
      magnet(w, 0, "Magnet_Red", "MagentHleath", "A");
      magnet(w, 0, "Magnet_Red", "MagnetHealth", "B");
    });
    expect(findings.map(({ key }) => key)).toEqual(["swerve.magnet.A", "swerve.magnet.B"]);
  });

  test("one item per module with its worst state and the longest time in it", async () => {
    const { findings } = await check((w) => {
      magnet(w, 0, "");
      magnet(w, 11, "Magnet_Orange");
      magnet(w, 30, "Magnet_Red");
      magnet(w, 31, "Magnet_Green");
      magnet(w, 40, "Magnet_Red");
      magnet(w, 43, "Magnet_Green");
    });
    expect(findings).toMatchObject([{ severity: "serious", count: 2, at: { start: 40, end: 43 } }]);
    expect(findings).toHaveLength(1);
  });

  test("states while disabled are ignored", async () => {
    const { findings } = await check((w) => {
      magnet(w, 0, "Magnet_Invalid");
      magnet(w, 5, "Magnet_Green");
    });
    expect(findings).toEqual([]);
  });

  test("what could not be checked", async () => {
    expect((await check(() => {})).skipped).toMatchObject([{ group: "drive", what: "Swerve encoder magnets" }]);
    expect((await state("")).skipped).toMatchObject([{ what: "Front_Left swerve encoder magnet" }]);
    expect(swerveCheck.run(await dsRun(() => {}), limits).skipped).toMatchObject([
      { why: "Needs an AdvantageKit log" },
    ]);
  });
});
