import type { Limits } from "../limits.ts";
import { type Series, valueAt } from "../model.ts";
import { type Run, type Source, STARTUP } from "../run/load.ts";
import type { Interval, Phase } from "../run/phases.ts";
import { motorNames, shortName } from "./motorNames.ts";
import { flags, held, numbers, spans } from "./spans.ts";
import type { Check, Evidence, Finding } from "./types.ts";

const VOLTAGE = ["SystemStats/BatteryVoltage", "DS:/Dscomm/Status/Power/Battery", "DSLog/BatteryVoltage"];
const BROWNOUT = [
  "SystemStats/Faults/Brownout",
  "SystemStats/BrownedOut",
  "DS:/Dscomm/Status/Robot/StatusWord/brownout",
  "DSLog/Brownout",
];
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
  run(run, limits) {
    const data = pickSource(run);
    if (data === null) {
      return { findings: [], skipped: [{ group: "power", what: "Battery voltage", why: "Neither log records it" }] };
    }
    const phases = data.from.phases;
    const findings = phases === null ? [] : [...dipFindings(data, phases, limits), ...restingFindings(data, phases, limits)];
    return { findings, skipped: [] };
  },
};

/** The robot log if it has the data, else the DS log. Never both. */
function pickSource({ robot, ds }: Run): Data | null {
  for (const [source, from] of [["robot", robot], ["ds", ds]] as const) {
    const volts = from?.find(...VOLTAGE);
    const brownout = from?.find(...BROWNOUT);
    if (!from || (!volts && !brownout)) continue;
    const read = numbers(volts ?? { t: [], v: [] });
    // A reading of 0 V means there was no reading: nothing could have logged it.
    const real = { t: read.t.filter((_, i) => read.v[i] > 0), v: read.v.filter((v) => v > 0) };
    return { source, from, volts: real, brownout: flags(brownout ?? { t: [], v: [] }) };
  }
  return null;
}

function dipFindings(data: Data, phases: Phase[], { battery }: Limits): Finding[] {
  const low: Dip[] = spans(data.volts, (v) => v < battery.warnV, 0, phases).map((s) => ({ ...s, brownout: false }));
  const flagged: Dip[] = spans(data.brownout, (v) => v === 1, 0, phases).map((s) => ({ ...s, brownout: true }));
  const dips = withLowest(merge([...low, ...flagged]), data.volts);
  if (dips.length === 0) return [];

  const worst = dips.reduce((a, b) => ((b.lowest?.v ?? Infinity) < (a.lowest?.v ?? Infinity) ? b : a));
  const brownouts = dips.filter(({ brownout }) => brownout).length;
  const serious = brownouts > 0 || dips.some(({ lowest }) => lowest !== undefined && lowest.v < battery.seriousV);

  const volts = worst.lowest?.v;
  const sec = worst.end - worst.start;
  let title = "Brownout";
  if (volts !== undefined) {
    const shown = format(volts, battery.warnV);
    title = volts < battery.warnV ? `Battery dipped to ${shown} V` : `Brownout at ${shown} V`;
  }
  // A dip in the last record of a log has no known length.
  if (sec > 0) title += sec < 0.05 ? " for less than 0.1 s" : ` for ${sec.toFixed(1)} s`;

  const detail = brownouts > 0 ? [`The brownout flag came on in ${brownouts} of ${dips.length}`] : [];
  const evidence: Evidence[] = [{ label: "Battery", unit: "V", series: data.volts, limit: battery.warnV }];
  if (data.source === "robot") {
    const top = drawingMost(data.from, worst.lowest?.t ?? worst.start);
    if (top.length > 0) {
      detail.push(`Drawing most: ${top.map(({ name, amps }) => `${name} ${Math.round(amps)} A`).join(", ")}`);
      evidence.push(...top.map(({ name, series }) => ({ label: name, unit: "A", series })));
    }
  }

  return [
    {
      key: "battery.dip",
      group: "power",
      severity: serious ? "serious" : "warning",
      source: data.source,
      title,
      detail,
      at: { start: worst.start, end: worst.end },
      count: dips.length,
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

/** Adds the lowest voltage during each dip, and when it was. */
function withLowest(dips: Dip[], volts: Series<number>): (Dip & { lowest?: { t: number; v: number } })[] {
  const out: (Dip & { lowest?: { t: number; v: number } })[] = dips.map((dip) => ({ ...dip }));
  let i = 0;
  // Both are in order and the dips do not touch, so one walk does it.
  for (const { start, v } of held(volts, dips)) {
    while (start > out[i].end) i++;
    const found = out[i].lowest;
    if (found === undefined || v < found.v) out[i].lowest = { t: start, v };
  }
  return out;
}

function drawingMost(robot: Source, t: number) {
  return motorNames(robot)
    .map((motor) => {
      const series = numbers(robot.find(`Motors/${motor}/CurrentDraw`)!);
      return { name: shortName(motor), amps: valueAt(series, t), series };
    })
    .filter((motor): motor is typeof motor & { amps: number } => motor.amps !== undefined)
    .sort((a, b) => b.amps - a.amps)
    .slice(0, NAMED);
}

function restingFindings(data: Data, phases: Phase[], { battery }: Limits): Finding[] {
  const enable = phases[0]?.start;
  // A log that starts all but enabled is a restart during a match, so nothing in it is at rest.
  if (enable === undefined || enable - data.from.log.start < STARTUP) return [];
  const window = { start: Math.max(data.from.log.start, enable - battery.restingWindowSec), end: enable };
  const volts = median(held(data.volts, [window]));
  if (volts === undefined || volts >= battery.restingV) return [];
  return [
    {
      key: "battery.resting",
      group: "power",
      severity: "warning",
      source: data.source,
      title: `Battery was at ${format(volts, battery.restingV)} V before first enable`,
      detail: [`A charged battery rests at ${battery.restingV} V or more`],
      at: window,
      count: 1,
      evidence: [{ label: "Battery", unit: "V", series: data.volts, limit: battery.restingV }],
    },
  ];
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

/** One decimal, or two when one would make a value under the limit look like it is not. */
function format(volts: number, limit: number): string {
  return volts.toFixed(volts < limit && Number(volts.toFixed(1)) >= limit ? 2 : 1);
}
