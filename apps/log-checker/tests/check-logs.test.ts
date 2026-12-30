import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { healthyRobotLog, oddDsLog, oddRobotLog } from "./support/match.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/check-logs.ts", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "check-logs-"));
const robot = join(folder, "robot.wpilog");
const ds = join(folder, "ds.wpilog");
writeFileSync(robot, oddRobotLog());
mkdirSync(join(folder, "more"));
writeFileSync(join(folder, "more", "second.wpilog"), oddRobotLog());
writeFileSync(ds, oddDsLog());
writeFileSync(join(folder, "notes.txt"), "not a log");
afterAll(() => rmSync(folder, { recursive: true }));

/** Runs it the way npm does: from the app folder, with INIT_CWD naming where the command was typed. */
function run(args: string[], from = folder) {
  const out = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, INIT_CWD: from },
  });
  return { code: out.status, text: out.stdout, errors: out.stderr };
}

describe("check-logs", () => {
  test("files are one run, shown the way the page shows it", () => {
    const { code, text, errors } = run(["robot.wpilog", "ds.wpilog"]);
    expect(errors).toBe("");
    expect(code).toBe(0);
    expect(text).toContain("Robot log  robot.wpilog  OK\n");
    expect(text).toContain("Driver Station log  ds.wpilog  OK, clocks lined up\n");
    expect(text).toMatch(/\d+ serious, \d+ warnings? and \d+ notes?\n/);
    expect(text).toContain("SERIOUS  Teleop 0:42  Power  Battery dipped to 6.6 V for 0.4 s\n");
    expect(text).toContain("    Drawing most: ");
    expect(text).toContain("    6 times, first one shown\n");
    expect(text).toContain("    Happened within 2 s of: ");
    expect(text).toMatch(/Could not check\n(  .*\n)*?  Power board: /);
  });

  test("a grouped item lists all its texts, and notes are explained", () => {
    const path = join(folder, "alerts.txt");
    writeFileSync(path, healthyRobotLog((w) => {
      w.put("/RealOutputs/Alerts/warnings", "string[]", 0, ["Camera Disconnected"]);
      w.put("/RealOutputs/Alerts/warnings", "string[]", 8, []);
      w.put("/RealOutputs/Alerts/errors", "string[]", 50, [1, 2, 3, 4, 5].map((n) => `CAN device ${n} not found`));
    }));
    const { text } = run([path]);
    rmSync(path);
    expect(text).toContain("    CAN device 5 not found\n");
    expect(text).toContain("NOTE  Disabled  Code  Alert: Camera Disconnected\n");
    expect(text).toContain("A note is something small");
  });

  test("a folder has each robot log in it checked on its own", () => {
    const { code, text } = run([folder]);
    expect(code).toBe(0);
    expect(text.match(/^=== .*$/gm)).toEqual(["=== more/second.wpilog ===", "=== robot.wpilog ==="]);
    expect(text).not.toContain("clocks lined up");
    // The Driver Station log is named, so nobody thinks it was checked.
    expect(text).toContain("Not a robot log, so not checked on its own: ds.wpilog\n");
    expect(text).not.toContain("notes.txt");
  });

  test("says what is wrong with a file it cannot read", () => {
    const { code, text } = run(["notes.txt"]);
    expect(code).toBe(1);
    expect(text).toContain("Unknown file  notes.txt  Not a log this page can read\n");
    expect(text).toContain("None of these files could be read, so nothing was checked.");
  });

  test("a missing file and no files at all are explained", () => {
    expect(run(["nothing.wpilog"])).toMatchObject({ code: 1, errors: "Cannot open nothing.wpilog\n" });
    expect(run([])).toMatchObject({ code: 1, errors: expect.stringContaining("Usage:") });
  });
});
