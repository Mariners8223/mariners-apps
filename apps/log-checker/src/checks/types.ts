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
  limit?: number;
  /** The values are 1 for yes and 0 for no. */
  yesNo?: true;
}

export interface Finding {
  /** The problem, like "can.usage.0". The same key means the same problem. */
  key: string;
  group: Group;
  severity: Severity;
  source: "robot" | "ds";
  title: string;
  detail: string[];
  /** The worst case. Null: the whole match. */
  at: Interval | null;
  /** How many times it happened. */
  count: number;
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
