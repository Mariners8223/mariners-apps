import type { Run } from "../run/load.ts";
import { spans } from "./spans.ts";
import type { Check, CheckResult, Finding, Skipped } from "./types.ts";

/** The first spelling is the one in the robot code. */
const FIELD = /^SwerveModule\/(.+)\/(?:MagentHleath|MagnetHealth)$/i;
/** How bad each state is. Anything else, like "" before the first read, says nothing. */
const RANK: Record<string, number> = { magnet_green: 0, magnet_orange: 1, magnet_red: 2, magnet_invalid: 3 };
const NAMES = ["green", "orange", "red", "invalid"];

export const swerveCheck: Check = {
  id: "swerve",
  group: "drive",
  run({ robot }: Run): CheckResult {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    const skip = (what: string, why: string) => skipped.push({ group: "drive", what, why });
    const fields = robot?.names("SwerveModule/").filter((name) => FIELD.test(name)) ?? [];
    if (robot === null || fields.length === 0) {
      skip("Swerve encoder magnets", robot === null ? "Needs an AdvantageKit log" : "The log has no magnet fields");
      return { findings, skipped };
    }
    const { phases } = robot;
    if (phases === null) {
      skip("Swerve encoder magnets", "The robot log does not say when the robot was enabled");
      return { findings, skipped };
    }

    for (const field of fields.sort()) {
      const module = FIELD.exec(field)![1];
      const raw = robot.find(field)!;
      // Unknown states are -1, not NaN: a skipped record would let the state before it carry on.
      const known = { t: raw.t, v: raw.v.map((v) => RANK[String(v).toLowerCase()] ?? -1) };
      const states = spans(known, (v) => v >= 0, 0, phases);
      if (states.length === 0) {
        skip(`${module} swerve encoder magnet`, "Its state was never read while the robot was enabled");
        continue;
      }
      const worst = Math.max(...states.map(({ max }) => max));
      if (worst <= 0) continue;
      const periods = spans(known, (v) => v === worst, 0, phases);
      const longest = periods.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
      findings.push({
        key: `swerve.magnet.${module}`,
        group: "drive",
        severity: worst >= RANK.magnet_red ? "serious" : "warning",
        source: "robot",
        title: `${module} swerve encoder magnet is ${NAMES[worst]}`,
        detail: [],
        at: { start: longest.start, end: longest.end },
        count: periods.length,
        evidence: [{ label: `${module} magnet (0 green, 1 orange, 2 red, 3 invalid, -1 not read)`, unit: "", series: known }],
      });
    }
    return { findings, skipped };
  },
};
