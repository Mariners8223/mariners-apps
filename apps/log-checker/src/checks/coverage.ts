import type { Run } from "../run/load.ts";
import type { Interval } from "../run/phases.ts";
import { without } from "./spans.ts";

/**
 * The enabled time in the DS log that the robot log says nothing about, because its power was gone or
 * the code restarted. All of it when the clocks are not lined up: then nobody can tell which part.
 */
export function uncovered({ robot, ds, aligned }: Run): Interval[] {
  if (robot === null || !ds?.phases) return [];
  return aligned ? without(ds.phases, [robot.log]) : ds.phases;
}

/** Says why an item in uncovered time comes from the DS log. */
export function whyFromDs({ robot, aligned }: Run, at: Interval): string {
  let why = "the two logs' clocks could not be lined up";
  if (aligned) why = at.start < robot!.log.start ? "the robot log had not started" : "the robot log had ended";
  return `From the Driver Station log, because ${why}`;
}

/**
 * When the robot was first enabled, in the time of the given log. The other log counts too: after a
 * restart during a match, the robot log's own first enable is not the first one.
 */
export function firstEnable(run: Run, source: "robot" | "ds"): number | undefined {
  const logs = run.aligned ? [run.robot, run.ds] : [run[source]];
  const starts = logs.flatMap((log) => log?.phases?.[0]?.start ?? []);
  return starts.length > 0 ? Math.min(...starts) : undefined;
}

export function totalSec(periods: Interval[]): number {
  return periods.reduce((sum, { start, end }) => sum + end - start, 0);
}
