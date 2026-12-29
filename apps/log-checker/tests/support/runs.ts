import { loadRun, type Run } from "../../src/run/load.ts";
import type { Phase } from "../../src/run/phases.ts";
import { WpilogWriter } from "./wpilogWriter.ts";

const TELEOP: Phase[] = [{ start: 10, end: 60, mode: "teleop" }];
/** Both 2027 logs name the modes like this, in different letter case. */
const MODE_TEXT = { auto: "Autonomous", teleop: "Teleoperated", test: "Utility" };
const CONTROL_WORD = "DS:/Dscomm/Control/Robot/ControlData/ControlWord";

type Build = (w: WpilogWriter) => void;

/** A run with only a 2027 AdvantageKit log. It starts at 0, so the times put by `build` are run times. */
export async function robotRun(build: Build, enabled: Phase[] = TELEOP): Promise<Run> {
  return (await loadRun([{ name: "robot.wpilog", data: robotLog(build, enabled) }])).run;
}

/** A run with only a 2027 FIRST Driver Station log. */
export async function dsRun(build: Build, enabled: Phase[] = TELEOP): Promise<Run> {
  return (await loadRun([{ name: "ds.wpilog", data: dsLog(build, enabled) }])).run;
}

/** Starts disabled at `from`. A phase that ends at Infinity is never disabled. */
export function robotLog(build: Build = () => {}, enabled: Phase[] = TELEOP, from = 0): Uint8Array {
  const w = new WpilogWriter();
  putPhases(w, "/DriverStation/Enabled", "/DriverStation/RobotMode", (text) => text.toUpperCase(), enabled, from);
  build(w);
  return w.build();
}

/** Like robotLog. A real log holds the control word as one structured value; its parts read the same. */
export function dsLog(build: Build = () => {}, enabled: Phase[] = TELEOP, from = 0): Uint8Array {
  const w = new WpilogWriter();
  putPhases(w, `${CONTROL_WORD}/enabled`, `${CONTROL_WORD}/robotMode`, (text) => text, enabled, from);
  build(w);
  return w.build();
}

function putPhases(
  w: WpilogWriter,
  enabledName: string,
  modeName: string,
  style: (text: string) => string,
  phases: Phase[],
  from: number,
) {
  w.put(enabledName, "boolean", from, false);
  phases.forEach((phase, i) => {
    w.put(modeName, "string", phase.start, style(MODE_TEXT[phase.mode]));
    w.put(enabledName, "boolean", phase.start, true);
    const changesMode = phases[i + 1]?.start === phase.end;
    if (Number.isFinite(phase.end) && !changesMode) w.put(enabledName, "boolean", phase.end, false);
  });
}
