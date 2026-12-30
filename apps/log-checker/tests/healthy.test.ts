import { describe, expect, test } from "vitest";
import { buildReport } from "../src/report.ts";
import { loadRun } from "../src/run/load.ts";
import { healthyMatch } from "./support/healthyMatch.ts";

describe.each([2026, 2027] as const)("an ordinary healthy match of %s", (year) => {
  const files = healthyMatch(year);

  test("both logs together give notes only", async () => {
    const { run, files: statuses } = await loadRun(files);
    expect(statuses.map(({ message }) => message)).toContain("OK, clocks lined up");
    const { items, messages, skipped } = buildReport(run);
    expect(messages).toEqual([]);
    expect(items.map(({ severity, title }) => `${severity}: ${title}`)).toEqual([
      "note: Alert: Front Camera Disconnected",
      "note: Alert: Back Camera Disconnected",
      "note: Console error: PhotonVision coprocessor at path /photonvision/Front Camera not found on NetworkTables",
      "note: Lost connection for 25.0 s while disabled",
    ]);
    // The checks did have something to look at.
    const unchecked = skipped.map(({ what }) => what).join();
    expect(unchecked).not.toMatch(/battery|brownout|CAN|camera|alerts|current draw|slow loops|console errors|lost connection|delay/i);
  });

  test("each log on its own gives no warning either", async () => {
    for (const some of [files.slice(0, 1), files.slice(1)]) {
      const { items } = buildReport((await loadRun(some)).run);
      expect(items.filter(({ severity }) => severity !== "note").map(({ title }) => title)).toEqual([]);
    }
  });
});
