import type { Run } from "../run/load.ts";
import type { Check, CheckResult, Group, Skipped } from "./types.ts";

const DSCOMM = "DS:/Dscomm/";
/** The parts of the 2027 log that other checks read, and what a reader misses without them. */
const PARTS: [name: string, group: Group, holds: string][] = [
  ["Status", "connection", "the battery, CAN, the connection and whether the robot code runs"],
  ["Control", "connection", "when the robot was enabled"],
  ["Console/ErrorInfo", "code", "the console errors"],
  ["Console/ProgramCrashInfo", "code", "the robot code crashes"],
  ["Console", "code", "the console messages"],
];

/** Finds nothing itself. It lists what is in the DS log but was not, or not surely, understood. */
export const driverStationCheck: Check = {
  id: "driverStation",
  group: "code",
  run({ ds }: Run): CheckResult {
    const skipped: Skipped[] = [];
    if (ds === null) return { findings: [], skipped };
    const { undecoded, fields } = ds.log;

    for (const name of undecoded) {
      const field = name.startsWith(DSCOMM) ? name.slice(DSCOMM.length) : "";
      const part = PARTS.find(([start]) => field === start || field.startsWith(`${start}/`));
      // Lists of structures are never read. Only their size is kept.
      if (part === undefined || fields.has(`${name}#bytes`)) continue;
      const [, group, holds] = part;
      const some = ds.names(`${name}/`).some((other) => !other.endsWith("#bytes"));
      const why = `This page could not read ${some ? "all of it" : "it"}. It holds ${holds}`;
      skipped.push({ group, what: `${field} in the Driver Station log`, why });
    }

    const alerts = `${DSCOMM}Alerts`;
    if (ds.names(alerts).length > 0 || [...undecoded].some((name) => name.startsWith(alerts))) {
      const why = "The log has them, but this page does not read them yet";
      skipped.push({ group: "code", what: "Driver Station alerts", why });
    }
    if (ds.find("DSEvents")) {
      skipped.push({
        group: "code",
        what: "Some errors and crashes in the .dsevents file",
        why: "We have never seen a real one, so this page guesses how errors and crashes are worded and can miss some",
      });
    }
    return { findings: [], skipped };
  },
};
