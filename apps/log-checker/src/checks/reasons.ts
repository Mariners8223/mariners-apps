import type { Run } from "../run/load.ts";

/** Why something was not checked. Names the log when there is only one, so that nobody looks for a second. */
export function notRecorded({ robot, ds }: Run, what: string): string {
  if (robot !== null && ds !== null) return `Neither log records ${what}`;
  return `The ${robot === null ? "Driver Station" : "robot"} log does not record ${what}`;
}
