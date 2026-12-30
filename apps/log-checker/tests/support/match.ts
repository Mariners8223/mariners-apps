import type { Phase } from "../../src/run/phases.ts";
import { dsLog, robotLog } from "./runs.ts";
import type { WpilogWriter } from "./wpilogWriter.ts";

const ENABLED: Phase[] = [
  { start: 10, end: 25, mode: "auto" },
  { start: 28, end: 163, mode: "teleop" },
];
const TELEOP = 28;
const DRIVE = ["Front Left", "Front Right", "Back Left", "Back Right"];
/** The size of one logged Pose3d. */
const POSE_BYTES = 56;

/** Calls `each` 50 times a second for the whole log. */
function loop(each: (t: number) => void) {
  for (let i = 0; i <= 170 * 50; i++) each(i / 50);
}

/** The same every time, so that screenshots can be compared. */
const wobble = (t: number, seed: number) => Math.sin(t * 7.3 + seed) * 0.6 + Math.sin(t * 23.1 + seed * 2) * 0.4;
const between = (t: number, start: number, end: number) => t >= start && t < end;

/** A robot log of a match in which much goes wrong. The battery dip at Teleop 0:42 comes first. */
export function oddRobotLog(): Uint8Array {
  return robotLog((w) => {
    loop((t) => {
      const dip = between(t, TELEOP + 42.1, TELEOP + 42.5);
      const enabled = between(t, 10, 25) || between(t, 28, 163);
      w.put("/SystemStats/BatteryVoltage", "double", t, dip ? 6.6 : 12.5 - (enabled ? 1.2 + wobble(t, 1) * 0.8 : 0));
      DRIVE.forEach((corner, i) => {
        const amps = !enabled ? 0 : dip ? 58 - i * 6 : 22 + wobble(t, i) * 9;
        w.put(`/Motors/Drivetrain/${corner} Drive Motor/CurrentDraw`, "double", t, amps);
        w.put(`/Motors/Drivetrain/${corner} Drive Motor/PowerDraw`, "double", t, amps * (i === 3 ? 19 : 11));
        w.put(`/Motors/Drivetrain/${corner} Drive Motor/Temperature`, "double", t, 30 + t / (i === 1 ? 2.9 : 9));
      });
      w.put("/SystemStats/Network/CAN0/Utilization", "double", t, between(t, 90, 96) ? 78 + wobble(t, 4) * 5 : 48 + wobble(t, 5) * 8);
      const rejected = enabled && Math.round(t * 50) % 3 !== 0;
      w.put("/RealOutputs/Vision/Front Camera/Accepted Poses", "struct:Pose3d[]", t, new Uint8Array(rejected ? 0 : POSE_BYTES));
      w.put("/RealOutputs/Vision/Front Camera/Rejected Poses", "struct:Pose3d[]", t, new Uint8Array(rejected ? POSE_BYTES : 0));
      w.put("/RealOutputs/Vision/Front Camera/Rejected Reason", "string[]", t, rejected ? [t % 5 < 3 ? "High Ambiguity" : "Distance from Tag"] : []);
    });
    [0, 3, 7, 12, 40, 48].forEach((errors, i) => w.put("/SystemStats/Network/CAN0/RX/Errors", "int64", i * 20, errors));
    w.put("/Camera/Front Camera/IsConnected", "boolean", 0, true);
    w.put("/Camera/Back Camera/IsConnected", "boolean", 0, true);
    for (const t of [60, 110]) {
      w.put("/Camera/Back Camera/IsConnected", "boolean", t, false);
      w.put("/Camera/Back Camera/IsConnected", "boolean", t + (t === 60 ? 0.6 : 1.4), true);
    }
    w.put("/RealOutputs/Alerts/warnings", "string[]", 0, []);
    w.put("/RealOutputs/Alerts/warnings", "string[]", 80, ["Arm is close to its limit"]);
    w.put("/RealOutputs/Alerts/warnings", "string[]", 95, []);
  }, ENABLED);
}

const CONNECTED = "DS:/Dscomm/Status/Connection/HasTcpConn";
const CONSOLE = "DS:/Dscomm/Console/ErrorInfo";
export const STACK_TRACE = [
  "Error at frc.robot.subsystems.Shooter.periodic(Shooter.java:88): Loop time of 0.02 s overrun",
  "\tat org.wpilib.commands3.Scheduler.runCommandsAndEverythingElseThatHasAVeryLongName(Scheduler.java:414)",
  "\tat org.littletonrobotics.junction.LoggedRobot.startCompetition(LoggedRobot.java:131)",
].join("\n");

/** The Driver Station log of the same match, with its own clock. */
export function oddDsLog(): Uint8Array {
  const from = 300;
  const enabled = ENABLED.map((phase) => ({ ...phase, start: phase.start + from, end: phase.end + from }));
  return dsLog((w) => {
    const t = (sec: number) => from + sec;
    w.put(CONNECTED, "boolean", t(0), true);
    w.put(CONNECTED, "boolean", t(TELEOP + 43), false);
    w.put(CONNECTED, "boolean", t(TELEOP + 45.1), true);
    w.put(`${CONSOLE}/IsError`, "boolean", t(0), true);
    for (let i = 0; i < 6; i++) w.put(`${CONSOLE}/Details`, "string", t(100 + i * 4), STACK_TRACE);
    w.put("DS:/Dscomm/Status/Robot/StatusWord/brownout", "boolean", t(0), false);
    w.put("DS:/Dscomm/Status/Robot/StatusWord/brownout", "boolean", t(170), false);
  }, enabled, from);
}

/** A brownout at 51 to 53 s that only the Driver Station log saw, and a robot log that ends at `robotEnd`. */
export function lateBrownout(robotEnd: number): { name: string; data: Uint8Array }[] {
  const flag = "DS:/Dscomm/Status/Robot/StatusWord/brownout";
  const auto: Phase = { start: 10, end: 20, mode: "auto" };
  const robot = robotLog((w) => {
    for (let i = 0; i / 50 < robotEnd; i++) {
      w.put("/SystemStats/BatteryVoltage", "double", i / 50, 11.9 + wobble(i / 50, 1) * 0.2);
      w.put("/Motors/Drive/Left Motor/CurrentDraw", "double", i / 50, 40);
    }
    w.put("/SystemStats/BatteryVoltage", "double", robotEnd, 11.9);
  }, [auto, { start: 25, end: Infinity, mode: "teleop" }]);
  const ds = dsLog((w) => {
    w.put(flag, "boolean", 0, false);
    w.put(flag, "boolean", 51, true);
    w.put(flag, "boolean", 53, false);
  }, [auto, { start: 25, end: 55, mode: "teleop" }]);
  return [{ name: "robot.wpilog", data: robot }, { name: "ds.wpilog", data: ds }];
}

/** The robot log flags a brownout at 51 to 53 s but has no voltage. Only the DS log has it, and ends at `dsEnd`. */
export function flagAfterVoltage(dsEnd: number): { name: string; data: Uint8Array }[] {
  const flag = "/SystemStats/BrownedOut";
  const auto: Phase = { start: 10, end: 20, mode: "auto" };
  const robot = robotLog((w) => {
    w.put(flag, "boolean", 0, false);
    w.put(flag, "boolean", 51, true);
    w.put(flag, "boolean", 53, false);
  }, [auto, { start: 25, end: 55, mode: "teleop" }]);
  const ds = dsLog((w) => {
    for (let i = 0; i <= dsEnd * 50; i++) w.put("DS:/Dscomm/Status/Power/Battery", "double", i / 50, 12.6 + wobble(i / 50, 1) * 0.1);
  }, [auto, { start: 25, end: Infinity, mode: "teleop" }]);
  return [{ name: "robot.wpilog", data: robot }, { name: "ds.wpilog", data: ds }];
}

/** A robot log without anything odd in it. */
export function healthyRobotLog(build: (w: WpilogWriter) => void = () => {}): Uint8Array {
  return robotLog((w) => {
    loop((t) => w.put("/SystemStats/BatteryVoltage", "double", t, 12.6 + wobble(t, 1) * 0.1));
    build(w);
  }, ENABLED);
}
