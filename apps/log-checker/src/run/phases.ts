import { type FieldLog, type Series, valueAt } from "../model.ts";

export interface Interval {
  start: number;
  end: number;
}

export type Mode = "auto" | "teleop" | "test";

/** A period in which the robot was enabled in one mode. */
export interface Phase extends Interval {
  mode: Mode;
}

type ModeAt = (t: number) => Mode;

const FIRST_DS = "DS:/Dscomm/Control/Robot/ControlData/ControlWord/";
const ENABLED = ["DriverStation/Enabled", `${FIRST_DS}enabled`, "DSLog/Enabled"];

/** Null without an enabled field. A phase still going when the log stops ends at Infinity. */
export function findPhases(log: FieldLog): Phase[] | null {
  const enabled = firstField(log, ENABLED);
  if (enabled === undefined) return null;
  const { modeAt, series } = modeField(log);

  const phases: Phase[] = [];
  let open: Phase | undefined;
  const close = (t: number) => {
    if (open !== undefined) phases.push({ ...open, end: t });
    open = undefined;
  };
  // Before its first value the robot counts as disabled.
  for (const t of [...new Set([enabled, ...series].flatMap(changeTimes))].sort((a, b) => a - b)) {
    const mode = valueAt(enabled, t) === true ? modeAt(t) : undefined;
    if (mode === open?.mode) continue;
    close(t);
    if (mode !== undefined) open = { start: t, end: Infinity, mode };
  }
  close(Infinity);
  return phases;
}

/** What was going on at t, like "Teleop 0:42". The time counts from the start of that phase. */
export function phaseLabel(phases: Phase[], t: number): string {
  const phase = phases.findLast(({ start }) => start <= t);
  if (phase === undefined || t > phase.end) return "Disabled";
  // The small extra keeps rounding errors from showing 0:41 for 42 s.
  const seconds = Math.floor(t - phase.start + 1e-6);
  const name = phase.mode[0].toUpperCase() + phase.mode.slice(1);
  return `${name} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Each kind of log has its own way to say the mode. Without one, everything is teleop. */
function modeField(log: FieldLog): { modeAt: ModeAt; series: Series[] } {
  const text = firstField(log, ["DriverStation/RobotMode", `${FIRST_DS}robotMode`]);
  if (text !== undefined) return { modeAt: (t) => modeFromText(String(valueAt(text, t))), series: [text] };

  const niTeleop = log.fields.get("DSLog/Teleop");
  if (niTeleop !== undefined) {
    return { modeAt: (t) => (valueAt(niTeleop, t) === false ? "auto" : "teleop"), series: [niTeleop] };
  }

  const auto = log.fields.get("DriverStation/Autonomous");
  const test = log.fields.get("DriverStation/Test");
  const isOn = (series: Series | undefined, t: number) => series !== undefined && valueAt(series, t) === true;
  return {
    modeAt: (t) => (isOn(auto, t) ? "auto" : isOn(test, t) ? "test" : "teleop"),
    series: [auto, test].filter((series) => series !== undefined),
  };
}

function modeFromText(text: string): Mode {
  if (/^auto/i.test(text)) return "auto";
  // The 2027 software calls test mode Utility.
  if (/^(util|test)/i.test(text)) return "test";
  return "teleop";
}

function firstField(log: FieldLog, names: string[]): Series | undefined {
  return names.map((name) => log.fields.get(name)).find((series) => series !== undefined);
}

/** Old Driver Station logs repeat every value 50 times a second. */
function changeTimes({ t, v }: Series): number[] {
  return t.filter((_, i) => i === 0 || v[i] !== v[i - 1]);
}
