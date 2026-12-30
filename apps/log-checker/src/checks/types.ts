import type { Limits } from "../limits.ts";
import type { Series } from "../model.ts";
import type { Run } from "../run/load.ts";
import type { Interval } from "../run/phases.ts";

export type Severity = "serious" | "warning" | "note";
export type Group = "can" | "vision" | "power" | "connection" | "code" | "drive";

export interface Evidence {
  label: string;
  unit: string;
  series: Series<number>;
  /** When each value stops counting. Without it a value holds until the next one. */
  until?: number[];
  limit?: number;
  /** Given when the finding is serious, to show both lines that were crossed. */
  seriousLimit?: number;
  /** The values are 1 for yes and 0 for no. */
  yesNo?: true;
  /** There were too many values for a graph, so some were left out. */
  thinned?: true;
}

export interface Finding {
  /**
   * The problem, like "can.usage.0". The same key means the same problem.
   *
   * `report.ts` finds the keys that start with "alert.", "console." and "vision.disconnect.", to show
   * a problem once when it is in several of them. Renaming one of these breaks that without an error.
   */
  key: string;
  group: Group;
  severity: Severity;
  source: "robot" | "ds";
  title: string;
  detail: string[];
  /** Every different text from the log, when `detail` lists only some of them. */
  allTexts?: string[];
  /** The worst case. Null: the whole match. */
  at: Interval | null;
  /** How many times it happened. */
  count: number;
  /** Says what was counted, where "5 times, worst one shown" would be wrong. */
  countText?: string;
  evidence: Evidence[];
}

export interface Skipped {
  group: Group;
  what: string;
  why: string;
}

export interface CheckResult {
  findings: Finding[];
  skipped: Skipped[];
}

export interface Check {
  id: string;
  group: Group;
  run(run: Run, limits: Limits): CheckResult;
}
