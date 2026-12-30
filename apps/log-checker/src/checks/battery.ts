import type { Limits } from "../limits.ts";
import type { Series } from "../model.ts";
import type { Run, Source } from "../run/load.ts";
import type { Interval } from "../run/phases.ts";
import { uncovered, whyFromDs } from "./coverage.ts";
import { format } from "./format.ts";
import { drawSeries, motorNames, shortName } from "./motorNames.ts";
import { notRecorded } from "./reasons.ts";
import { flags, held, numbers, spans, without } from "./spans.ts";
import type { Check, CheckResult, Evidence, Finding, Skipped } from "./types.ts";

const VOLTAGE = ["SystemStats/BatteryVoltage", "DS:/Dscomm/Status/Power/Battery", "DSLog/BatteryVoltage"];
const BROWNOUT = [
  "SystemStats/Faults/Brownout",
  "SystemStats/BrownedOut",
  "DS:/Dscomm/Status/Robot/StatusWord/brownout",
  "DSLog/Brownout",
];
/** Room for rounding errors when comparing times. */
const EPSILON = 1e-9;
/** How many motors to name for a dip. */
const NAMED = 3;

interface Data {
  source: Finding["source"];
  from: Source;
  volts: Series<number>;
  brownout: Series<number>;
}

interface Dip extends Interval {
  brownout: boolean;
}

export const batteryCheck: Check = {
  id: "battery",
  group: "power",
  run(run, limits): CheckResult {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    // The robot log if it has usable data, else the DS log.
    const logs = readLogs(run);
    const volts = logs.find((log) => log.volts.t.length > 0);
    const flag = volts?.brownout.t.length ? volts : logs.find((log) => log.brownout.t.length > 0);
    if (volts === undefined) {
      skipped.push({ group: "power", what: "Battery voltage", why: notRecorded(run, "a usable voltage", VOLTAGE) });
    }

    if (flag === undefined) {
      skipped.push({ group: "power", what: "Brownouts", why: notRecorded(run, "a usable brownout flag", BROWNOUT) });
    }

    const main = volts ?? flag;
    if (main === undefined) return { findings, skipped };
    const rest = uncovered(run);
    // What the robot log does not cover is looked at on its own, below.
    const enabled = ({ source, from }: Data) =>
      source === "ds" && main.source === "robot" ? without(from.phases ?? [], rest) : (from.phases ?? []);
    // Times from two logs can only be put together when their clocks surely match.
    const apart = flag !== undefined && flag !== main && !run.alignmentSure;
    const flagged = flag && { flag, within: enabled(flag) };
    findings.push(...dipFindings("battery.dip", main, enabled(main), apart ? undefined : flagged, limits));
    if (apart) findings.push(...dipFindings("battery.brownout", flag, [], flagged, limits));

    const ds = logs.find(({ source }) => source === "ds");
    if (main.source === "robot" && ds !== undefined) {
      const late = dipFindings("battery.dip.ds", ds, rest, { flag: ds, within: rest }, limits);
      findings.push(...late.map((finding) => ({ ...finding, detail: [...finding.detail, whyFromDs(run, finding.at!)] })));
    }

    // The first log that has it: the log of a restarted robot starts too late to know.
    const resting = logs.flatMap((log) => (log.volts.t.length > 0 ? (restingCheck(log, limits) ?? []) : []));
    const known = resting.find(({ skipped }) => skipped.length === 0) ?? resting[0];
    findings.push(...(known?.findings ?? []));
    skipped.push(...(known?.skipped ?? []));
    return { findings, skipped };
  },
};

function readLogs({ robot, ds }: Run): Data[] {
  return ([["robot", robot], ["ds", ds]] as const).flatMap(([source, from]) => {
    if (from === null) return [];
    const read = numbers(from.find(...VOLTAGE) ?? { t: [], v: [] });
    // A reading of 0 V means there was no reading: nothing could have logged it.
    const volts = { t: read.t.filter((_, i) => read.v[i] > 0), v: read.v.filter((v) => v > 0) };
    return [{ source, from, volts, brownout: flags(from.find(...BROWNOUT) ?? { t: [], v: [] }) }];
  });
}

/** Low voltages in `data` within `lowWithin`, together with the brownouts a log flagged in the time given for it. */
function dipFindings(
  key: string,
  data: Data,
  lowWithin: Interval[],
  flagged: { flag: Data; within: Interval[] } | undefined,
  { battery }: Limits,
): Finding[] {
  const low: Dip[] = spans(data.volts, (v) => v < battery.warnV, 0, lowWithin).map((s) => ({ ...s, brownout: false }));
  const brown: Dip[] = spans(flagged?.flag.brownout ?? { t: [], v: [] }, (v) => v === 1, 0, flagged?.within ?? [])
    .map((s) => ({ ...s, brownout: true }));
  const dips = withLowest(merge([...low, ...brown]), data.volts, data.from.log.end);
  if (dips.length === 0) return [];

  const counted = events(dips, battery.joinSec);
  const brownouts = counted.filter((event) => event.some(({ brownout }) => brownout)).length;
  const severe = dips.filter(({ brownout, lowest }) => brownout || (lowest?.v ?? Infinity) < battery.seriousV);
  // The title and time must show a dip that earned the severity.
  const candidates = severe.length > 0 ? severe : dips;
  const worst = candidates.reduce((a, b) => ((b.lowest?.v ?? Infinity) < (a.lowest?.v ?? Infinity) ? b : a));

  const volts = worst.lowest?.v;
  const sec = worst.end - worst.start;
  let title = "Brownout";
  if (volts !== undefined) {
    const shown = format(volts, 1, battery.warnV, battery.seriousV);
    title = volts < battery.warnV ? `Battery dipped to ${shown} V` : `Brownout at ${shown} V`;
  }
  // A dip in the last record of a log has no known length.
  if (sec > 0) title += sec < 0.05 ? " for less than 0.1 s" : ` for ${sec.toFixed(1)} s`;

  const detail = brownouts > 0 ? [`The brownout flag came on in ${brownouts} of ${counted.length}`] : [];
  const evidence: Evidence[] = [
    {
      label: "Battery",
      unit: "V",
      series: data.volts,
      limit: battery.warnV,
      ...(severe.length > 0 && { seriousLimit: battery.seriousV }),
    },
  ];
  if (data.source === "robot") {
    // Current is logged much less often than voltage, so the peak may be read a little before or after.
    const around = { start: worst.start - battery.drawWithinSec, end: worst.end + battery.drawWithinSec };
    const top = drawingMost(data.from, around);
    if (top.length > 0) {
      detail.push(`Drawing most: ${top.map(({ name, amps }) => `${name} ${Math.round(amps)} A`).join(", ")}`);
      evidence.push(...top.map(({ name, series }) => ({ label: name, unit: "A", series })));
    }
  }

  return [
    {
      key,
      group: "power",
      severity: severe.length > 0 ? "serious" : "warning",
      source: data.source,
      title,
      detail,
      at: { start: worst.start, end: worst.end },
      count: counted.length,
      evidence,
    },
  ];
}

/** A brownout during a low voltage is one dip. */
function merge(dips: Dip[]): Dip[] {
  const out: Dip[] = [];
  for (const dip of dips.sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last !== undefined && dip.start <= last.end) {
      last.end = Math.max(last.end, dip.end);
      last.brownout ||= dip.brownout;
    } else {
      out.push({ start: dip.start, end: dip.end, brownout: dip.brownout });
    }
  }
  return out;
}

/**
 * One motor pulsing can dip the battery many times a second. Dips that close together are
 * counted as one event, so that the count does not read as that many separate problems.
 */
function events(dips: Dip[], joinSec: number): Dip[][] {
  const out: Dip[][] = [];
  for (const dip of dips) {
    const last = out.at(-1);
    if (last !== undefined && dip.start - last.at(-1)!.end < joinSec - EPSILON) last.push(dip);
    else out.push([dip]);
  }
  return out;
}

/** Adds the lowest voltage during each dip, and when it was. */
function withLowest(dips: Dip[], volts: Series<number>, logEnd: number): (Dip & { lowest?: { t: number; v: number } })[] {
  const out: (Dip & { lowest?: { t: number; v: number } })[] = dips.map((dip) => ({ ...dip }));
  let i = 0;
  // Both are in order and the dips do not touch, so one walk does it.
  for (const { start, v } of held(volts, dips)) {
    // A flag from the other log may go on after this one stopped, where its last voltage means nothing.
    if (start > logEnd) break;
    while (start > out[i].end) i++;
    const found = out[i].lowest;
    if (found === undefined || v < found.v) out[i].lowest = { t: start, v };
  }
  return out;
}

/** Each motor's highest current in `within`. */
function drawingMost(robot: Source, within: Interval) {
  return motorNames(robot)
    .map((motor) => {
      const series = drawSeries(robot, motor, "CurrentDraw");
      const amps = held(series, [within]).reduce((most, { v }) => Math.max(most, v), -Infinity);
      return { name: shortName(motor), amps, series };
    })
    .filter(({ amps }) => amps > -Infinity)
    .sort((a, b) => b.amps - a.amps)
    .slice(0, NAMED);
}

/** Undefined when the log never shows the robot enabled. */
function restingCheck(data: Data, { battery }: Limits): CheckResult | undefined {
  const skip = (why: string): CheckResult => ({
    findings: [],
    skipped: [{ group: "power", what: "Battery before first enable", why }],
  });
  const enable = data.from.phases?.[0]?.start;
  if (enable === undefined) return undefined;
  // A log that starts all but enabled is a restart during a match, so nothing in it is at rest.
  if (enable - data.from.log.start < battery.startupSec) {
    return skip("The log starts with the robot already enabled, or nearly");
  }
  const window = { start: Math.max(data.from.log.start, enable - battery.restingWindowSec), end: enable };
  const volts = median(held(data.volts, [window]));
  if (volts === undefined) return skip("No voltage was recorded before the first enable");
  if (volts >= battery.restingV) return { findings: [], skipped: [] };
  const finding: Finding = {
    key: "battery.resting",
    group: "power",
    severity: "warning",
    source: data.source,
    title: `Battery was at ${format(volts, 1, battery.restingV)} V before first enable`,
    detail: [`A charged battery rests at ${battery.restingV} V or more`],
    at: window,
    count: 1,
    evidence: [{ label: "Battery", unit: "V", series: data.volts, limit: battery.restingV }],
  };
  return { findings: [finding], skipped: [] };
}

/** By time, not by record: a steady voltage is written once. */
function median(values: (Interval & { v: number })[]): number | undefined {
  const half = values.reduce((sum, { start, end }) => sum + end - start, 0) / 2;
  let seen = 0;
  for (const { start, end, v } of values.toSorted((a, b) => a.v - b.v)) {
    seen += end - start;
    if (seen > 0 && seen >= half) return v;
  }
  return undefined;
}
