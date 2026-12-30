import { batteryCheck } from "./battery.ts";
import { canCheck } from "./can.ts";
import { alertsCheck, codeCheck, consoleCheck, loopsCheck } from "./code.ts";
import { connectionCheck } from "./connection.ts";
import { driverStationCheck } from "./driverStation.ts";
import { motorsCheck } from "./motors.ts";
import { swerveCheck } from "./swerve.ts";
import type { Check } from "./types.ts";
import { visionCheck } from "./vision.ts";

export const allChecks: Check[] = [
  batteryCheck,
  canCheck,
  connectionCheck,
  visionCheck,
  motorsCheck,
  swerveCheck,
  codeCheck,
  loopsCheck,
  alertsCheck,
  consoleCheck,
  driverStationCheck,
];
