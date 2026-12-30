import type { Limits } from "../limits.ts";
import type { Series } from "../model.ts";
import type { Run } from "../run/load.ts";
import type { Interval, Phase } from "../run/phases.ts";
import { format } from "./format.ts";
import { flags, numbers, spans, without } from "./spans.ts";
import type { Check, CheckResult, Evidence, Finding, Skipped } from "./types.ts";

export const HAS_TCP = "DS:/Dscomm/Status/Connection/HasTcpConn";
/** Taken to be in ms. No real 2027 log was available to confirm the unit. */
const PACKET_TIME = "DS:/Dscomm/Status/Timing/PacketTime";
const TRIP_TIME = "DSLog/TripTimeMS";
const NI_LOSS = "DSLog/PacketLoss";

export const connectionCheck: Check = {
  id: "connection",
  group: "connection",
  run({ ds, dsKind }: Run, limits: Limits): CheckResult {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    const skip = (what: string, why: string) => skipped.push({ group: "connection", what, why });
    if (ds === null) {
      skip("Connection", "Needs a Driver Station log");
      return { findings, skipped };
    }
    const missing = "The Driver Station log does not record it";
    const { connection } = limits;
    const tcp = ds.find(HAS_TCP);
    const loss = ds.find(NI_LOSS);
    const delay = ds.find(PACKET_TIME, TRIP_TIME);

    // The older Driver Station has no connection flag, but with no connection every packet is lost.
    const down = tcp ? flags(tcp) : loss ? numbers(loss) : null;
    const isDown = tcp ? (v: number) => v === 0 : (v: number) => v >= connection.lostLoss;
    if (down === null) skip("Lost connection", missing);
    if (!delay) skip("Connection delay", missing);
    if (!loss) {
      skip(
        "Packet loss",
        dsKind === "first" ? "This page does not know yet what the 2027 lost packet number counts" : missing,
      );
    }

    const { phases } = ds;
    if (phases === null) {
      skip("Connection", "The Driver Station log does not say when the robot was enabled");
      return { findings, skipped };
    }

    // The whole log, because losing the connection disables the robot.
    const whole = [{ start: ds.log.start, end: ds.log.end }];
    const lost = down === null ? [] : spans(down, isDown, connection.lostForSec, whole);
    // Named by what is drawn: a lost packet share of 100% must not read as a full connection.
    const evidence: Evidence[] = tcp
      ? [{ label: "Connected", unit: "", series: flags(tcp), yesNo: true }]
      : loss
        ? [{ label: "Packet loss", unit: "%", series: inPercent(numbers(loss)) }]
        : [];
    findings.push(...lostFindings(evidence, countedDrops(lost, phases, limits)));

    const connected = without(phases, lost);
    if (delay) findings.push(...delayFindings(numbers(delay), connected, limits));
    if (loss) findings.push(...lossFindings(numbers(loss), connected, limits));
    return { findings, skipped };
  },
};

/**
 * The drops that start while enabled, or just after: the robot can show as disabled
 * a moment before the connection shows as lost.
 */
export function countedDrops(lost: Interval[], phases: Phase[], { connection }: Limits): Interval[] {
  return lost.filter((drop) =>
    phases.some(({ start, end }) => drop.start >= start && drop.start <= end + connection.lostAfterSec),
  );
}

function lostFindings(evidence: Evidence[], drops: Interval[]): Finding[] {
  if (drops.length === 0) return [];
  const worst = drops.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
  return [
    {
      key: "connection.lost",
      group: "connection",
      severity: "serious",
      source: "ds",
      title: `Lost connection to the robot for ${(worst.end - worst.start).toFixed(1)} s`,
      detail: drops.length > 1 ? [`Lost for ${total(drops).toFixed(1)} s in total`] : [],
      at: { start: worst.start, end: worst.end },
      count: drops.length,
      evidence,
    },
  ];
}

function delayFindings(series: Series<number>, within: Interval[], { connection }: Limits): Finding[] {
  const { delayMs, forSec } = connection;
  const high = spans(series, (v) => v > delayMs, forSec, within);
  if (high.length === 0) return [];
  const worst = high.reduce((a, b) => (b.max > a.max ? b : a));
  return [
    {
      key: "connection.delay",
      group: "connection",
      severity: "warning",
      source: "ds",
      title: `Connection delay reached ${format(worst.max, 0, delayMs)} ms`,
      detail: [`Above ${delayMs} ms for ${total(high).toFixed(1)} s in total`],
      at: { start: worst.start, end: worst.end },
      count: high.length,
      evidence: [{ label: "Connection delay", unit: "ms", series, limit: delayMs }],
    },
  ];
}

function lossFindings(series: Series<number>, within: Interval[], { connection }: Limits): Finding[] {
  const high = spans(series, (v) => v > connection.loss, connection.forSec, within);
  if (high.length === 0) return [];
  const worst = high.reduce((a, b) => (b.max > a.max ? b : a));
  const limit = connection.loss * 100;
  return [
    {
      key: "connection.loss",
      group: "connection",
      severity: "warning",
      source: "ds",
      title: `Packet loss reached ${format(worst.max * 100, 0, limit)}%`,
      detail: [`Above ${limit}% for ${total(high).toFixed(1)} s in total`],
      at: { start: worst.start, end: worst.end },
      count: high.length,
      evidence: [{ label: "Packet loss", unit: "%", series: inPercent(series), limit }],
    },
  ];
}

function inPercent({ t, v }: Series<number>): Series<number> {
  return { t, v: v.map((share) => share * 100) };
}

function total(periods: Interval[]): number {
  return periods.reduce((sum, { start, end }) => sum + end - start, 0);
}
