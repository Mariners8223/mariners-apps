import type { Phase } from "../../src/run/phases.ts";
import { dsevents, dslog, event, record } from "./niWriter.ts";
import { dsLog, robotLog } from "./runs.ts";
import { WpilogWriter } from "./wpilogWriter.ts";

/** Seconds since the robot code started. The cameras need 8 s, and the robot is switched off after the match. */
const ENABLED: Phase[] = [
  { start: 40, end: 55, mode: "auto" },
  { start: 58, end: 193, mode: "teleop" },
];
const CAMERAS_READY = 8;
const SWITCHED_OFF = 205;
/** The Driver Station is already on, and stays on for a while. The robot has power before its code starts. */
const DS_BEFORE = 30;
const POWERED = -15;
const DS_END = 230;
/** When the DS log starts, in unix time. */
const UNIX = 1_700_000_000;

const CAMERAS = ["Front Camera", "Back Camera"];
const DRIVE = ["Front Left", "Front Right", "Back Left", "Back Right"];
/** The size of one logged Pose3d. */
const POSE_BYTES = 56;
const phaseAt = (t: number) => ENABLED.find(({ start, end }) => t >= start && t < end);
const wobble = (t: number, seed: number) => Math.sin(t * 7.3 + seed) * 0.6 + Math.sin(t * 23.1 + seed * 2) * 0.4;
const volts = (t: number) => 12.6 + wobble(t, 1) * 0.05 - (phaseAt(t) ? 1.4 + wobble(t, 2) * 0.6 : 0);

/** What a normal run prints. PhotonVision calls it an error that a camera is not there yet. */
const CHATTER: { t: number; level: "Error" | "Warning"; from: string; text: string }[] = [
  { t: 2, level: "Error", from: "org.photonvision.PhotonCamera.verifyVersion(PhotonCamera.java:466)", text: "PhotonVision coprocessor at path /photonvision/Front Camera not found on NetworkTables" },
  { t: 7, level: "Error", from: "org.photonvision.PhotonCamera.verifyVersion(PhotonCamera.java:466)", text: "PhotonVision coprocessor at path /photonvision/Front Camera not found on NetworkTables" },
  { t: 12, level: "Warning", from: "frc.robot.Robot.robotPeriodic(Robot.java:40)", text: "Joystick Button 3 on port 1 not available, check if controller is plugged in" },
  { t: 40.1, level: "Warning", from: "edu.wpi.first.wpilibj.IterativeRobotBase.printLoopOverrunMessage(IterativeRobotBase.java:412)", text: "Loop time of 0.02s overrun" },
];

function robotData(w: WpilogWriter, year: 2026 | 2027) {
  const console = "/RealOutputs/Console";
  w.put(console, "string", 0, "********** Robot program startup complete **********\n[phoenix] Library initialization is complete.");
  for (const { t, level, from, text } of CHATTER) w.put(console, "string", t, `${level} at ${from}: ${text}\n`);

  const alerts = "/RealOutputs/Alerts";
  w.put(`${alerts}/.type`, "string", 0, "Alerts");
  w.put(`${alerts}/errors`, "string[]", 0, []);
  w.put(`${alerts}/warnings`, "string[]", 0.02, CAMERAS.map((name) => `${name} Disconnected`));
  w.put(`${alerts}/warnings`, "string[]", CAMERAS_READY, []);
  for (const name of CAMERAS) {
    w.put(`/Camera/${name}/IsConnected`, "boolean", 0, false);
    w.put(`/Camera/${name}/IsConnected`, "boolean", CAMERAS_READY, true);
  }
  for (const corner of DRIVE) w.put(`/SwerveModule/${corner}/MagentHleath`, "string", 0, "Magnet_Green");

  for (let i = 0; i <= SWITCHED_OFF * 50; i++) {
    const t = i / 50;
    const on = phaseAt(t) !== undefined;
    w.put("/SystemStats/BatteryVoltage", "double", t, volts(t));
    w.put("/RealOutputs/LoggedRobot/FullCycleMS", "double", t, i % 100 === 0 ? 27 : 11 + wobble(t, 3));
    if (year === 2026) w.put("/SystemStats/CANBus/Utilization", "float", t, 0.45 + wobble(t, 4) * 0.05);
    else w.put("/SystemStats/Network/CAN0/Utilization", "double", t, 45 + wobble(t, 4) * 5);
    DRIVE.forEach((corner, m) => {
      const amps = on ? 20 + wobble(t, m) * 8 : 0;
      const motor = `/Motors/Drivetrain/${corner} Drive Motor`;
      w.put(`${motor}/CurrentDraw`, "double", t, amps);
      w.put(`${motor}/PowerDraw`, "double", t, amps * volts(t));
      w.put(`${motor}/VoltageInput`, "double", t, volts(t) - 0.1);
      w.put(`${motor}/Temperature`, "double", t, 28 + t / 12);
    });
    if (t < CAMERAS_READY) continue;
    for (const name of CAMERAS) {
      const rejected = i % 5 === 0;
      w.put(`/RealOutputs/Vision/${name}/Accepted Poses`, "struct:Pose3d[]", t, new Uint8Array(rejected ? 0 : POSE_BYTES));
      w.put(`/RealOutputs/Vision/${name}/Rejected Poses`, "struct:Pose3d[]", t, new Uint8Array(rejected ? POSE_BYTES : 0));
    }
  }
  if (year === 2026) {
    w.put("/SystemStats/BrownedOut", "boolean", 0, false);
    for (const count of ["OffCount", "TxFullCount", "ReceiveErrorCount", "TransmitErrorCount"]) {
      w.put(`/SystemStats/CANBus/${count}`, "int64", 0, 0);
    }
  } else {
    w.put("/SystemStats/Faults/Brownout", "boolean", 0, false);
    w.put("/SystemStats/Network/CAN0/RX/Errors", "int64", 0, 0);
    w.put("/SystemStats/Network/CAN0/InterfaceUp", "boolean", 0, true);
  }
  w.put("/DriverStation/MatchNumber", "int64", 30, 12);
}

function robotFile(year: 2026 | 2027): Uint8Array {
  if (year === 2027) return robotLog((w) => robotData(w, year), ENABLED);
  const w = new WpilogWriter();
  w.put("/DriverStation/Enabled", "boolean", 0, false);
  w.put("/DriverStation/Autonomous", "boolean", 0, true);
  for (const { start, end, mode } of ENABLED) {
    w.put("/DriverStation/Autonomous", "boolean", start - 0.5, mode === "auto");
    w.put("/DriverStation/Enabled", "boolean", start, true);
    w.put("/DriverStation/Enabled", "boolean", end, false);
  }
  robotData(w, year);
  return w.build();
}

/** The older Driver Station writes 50 records a second, also with no robot to talk to. */
function niFiles() {
  const records = Array.from({ length: (DS_BEFORE + DS_END) * 50 }, (_, i) => {
    const t = i / 50 - DS_BEFORE;
    const linked = t >= POWERED && t < SWITCHED_OFF;
    const mode = phaseAt(t)?.mode;
    // Active-low: bit 3 is disabled, bit 4 auto and bit 5 teleop.
    const mask = 0xff & ~(1 << (mode === undefined ? 3 : mode === "auto" ? 4 : 5));
    return linked
      ? record({ trip: 14 + (i % 5), loss: i % 400 === 0 ? 1 : 0, battery: Math.round(volts(t) * 256), can: 90 + (i % 7), mask })
      : record({ loss: 25, battery: 0, mask });
  });
  const said = (t: number, text: string) => event(UNIX + DS_BEFORE + t, text);
  const events = [
    said(-DS_BEFORE + 1, "FMS Connected:   Qualification - 12:1, Field Time: 26/3/8 16:01:20\n -- FRC Driver Station - Version 26.0"),
    said(0, "<TagVersion>1 <time> 00.0 <message> ********** Robot program starting ********** "),
    ...CHATTER.map(({ t, level, from, text }) =>
      said(t, `<TagVersion>1 <time> ${t} <count> 1 <flags> ${level === "Error" ? 1 : 0} <Code> 1 <details> ${text} <location> ${from} <stack> `)),
  ];
  return [
    { name: "match.dslog", data: dslog(UNIX, ...records) },
    { name: "match.dsevents", data: dsevents(UNIX, ...events) },
  ];
}

function firstFile(): Uint8Array {
  const from = 300;
  const DS = "DS:/Dscomm/";
  return dsLog((w) => {
    const put = (name: string, type: string, t: number, value: number | boolean | string) => w.put(DS + name, type, from + t, value);
    put("Control/Robot/MatchInfo/MatchNumber", "int64", -DS_BEFORE, 12);
    for (const [t, on] of [[-DS_BEFORE, false], [POWERED, true], [SWITCHED_OFF, false]] as const) {
      put("Status/Connection/HasTcpConn", "boolean", t, on);
      put("Status/Robot/HasUserCodeReady", "boolean", on ? 0 : t, on);
    }
    put("Status/Robot/StatusWord/brownout", "boolean", -DS_BEFORE, false);
    for (let i = -DS_BEFORE * 10; i <= DS_END * 10; i++) {
      const t = i / 10;
      const linked = t >= POWERED && t < SWITCHED_OFF;
      put("Status/Power/Battery", "double", t, linked ? volts(t) : 0);
      put("Status/Timing/PacketTime", "double", t, linked ? 6 + wobble(t, 5) * 2 : 0);
      put("Status/Resources/CanBusUtilizations/0", "double", t, linked ? 45 + wobble(t, 4) * 5 : 0);
    }
    for (const { t, level, text } of CHATTER) {
      put("Console/ErrorInfo/Details", "string", t, text);
      put("Console/ErrorInfo/IsError", "boolean", t, level === "Error");
    }
  }, ENABLED.map((phase) => ({ ...phase, start: phase.start + from, end: phase.end + from })), from - DS_BEFORE);
}

/** Both logs of an ordinary match in which nothing is wrong. */
export function healthyMatch(year: 2026 | 2027): { name: string; data: Uint8Array }[] {
  const robot = { name: "robot.wpilog", data: robotFile(year) };
  return year === 2026 ? [robot, ...niFiles()] : [robot, { name: "ds.wpilog", data: firstFile() }];
}
