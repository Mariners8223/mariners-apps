import type { Limits } from "../limits.ts";
import type { Series } from "../model.ts";
import type { Run } from "../run/load.ts";
import type { Interval, Phase } from "../run/phases.ts";
import { totalSec } from "./coverage.ts";
import { format } from "./format.ts";
import { missingInDs } from "./reasons.ts";
import { flags, numbers, spans, without } from "./spans.ts";
import type { Check, CheckResult, Evidence, Finding, Skipped } from "./types.ts";

export const HAS_TCP = "DS:/Dscomm/Status/Connection/HasTcpConn";
/** Round trip, in ms according to AdvantageScope's documentation of these logs. */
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
    const { connection } = limits;
    const tcp = ds.find(HAS_TCP);
    const loss = ds.find(NI_LOSS);
    const delay = ds.find(PACKET_TIME, TRIP_TIME);

    // The older Driver Station has no connection flag, but with no connection every packet is lost.
    const down = tcp ? flags(tcp) : loss ? numbers(loss) : null;
    const isDown = tcp ? (v: number) => v === 0 : (v: number) => v >= connection.lostLoss;
    if (down === null) skip("Lost connection", missingInDs(ds, [HAS_TCP]));
    if (!delay) skip("Connection delay", missingInDs(ds, [PACKET_TIME]));
    if (!loss) {
      skip(
        "Packet loss",
        dsKind === "first" ? "This page does not know yet what the 2027 lost packet number counts" : missingInDs(ds, []),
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
    const drops = sortDrops(lost, phases, limits);
    findings.push(...lostFindings(evidence, drops.enabled), ...disabledFindings(evidence, drops.disabled));

    const connected = without(phases, lost);
    if (delay) findings.push(...delayFindings(numbers(delay), connected, limits));
    if (loss) findings.push(...lossFindings(numbers(loss), connected, limits));
    return { findings, skipped };
  },
};

/**
 * `enabled`: the drops that start while enabled, or just after, because the robot can show as disabled
 * a moment before the connection shows as lost. Also what is left of an earlier drop at the next enable.
 * `disabled`: every other drop after the first enable.
 */
export function sortDrops(
  lost: Interval[],
  phases: Phase[],
  { connection }: Limits,
): { enabled: Interval[]; disabled: Interval[] } {
  const out: { enabled: Interval[]; disabled: Interval[] } = { enabled: [], disabled: [] };
  for (const { start, end } of lost) {
    const next = phases.find((phase) => phase.start > start && end - phase.start >= connection.lostForSec);
    if (phases.some((phase) => start >= phase.start && start <= phase.end + connection.lostAfterSec)) {
      out.enabled.push({ start, end });
    } else if (next !== undefined) out.enabled.push({ start: next.start, end });
    else if (phases.length > 0 && start > phases[0].start) out.disabled.push({ start, end });
  }
  return out;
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
      detail: drops.length > 1 ? [`Lost for ${totalSec(drops).toFixed(1)} s in total`] : [],
      at: { start: worst.start, end: worst.end },
      count: drops.length,
      evidence,
    },
  ];
}

/** Never more than a note: teams switch the robot off and on between practice runs in one log. */
function disabledFindings(evidence: Evidence[], drops: Interval[]): Finding[] {
  if (drops.length === 0) return [];
  const worst = drops.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
  return [
    {
      key: "connection.disabled",
      group: "connection",
      severity: "note",
      source: "ds",
      title: `Lost connection for ${(worst.end - worst.start).toFixed(1)} s while disabled`,
      detail: [
        ...(drops.length > 1 ? [`Lost for ${totalSec(drops).toFixed(1)} s in total`] : []),
        "This may just be the robot being switched off",
      ],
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
      detail: [`Above ${delayMs} ms for ${totalSec(high).toFixed(1)} s in total`],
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
      detail: [`Above ${limit}% for ${totalSec(high).toFixed(1)} s in total`],
      at: { start: worst.start, end: worst.end },
      count: high.length,
      evidence: [{ label: "Packet loss", unit: "%", series: inPercent(series), limit }],
    },
  ];
}

function inPercent({ t, v }: Series<number>): Series<number> {
  return { t, v: v.map((share) => share * 100) };
}
