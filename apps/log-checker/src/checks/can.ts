import type { Limits } from "../limits.ts";
import type { Series } from "../model.ts";
import type { Run, Source } from "../run/load.ts";
import type { Interval, Phase } from "../run/phases.ts";
import { notRecorded } from "./reasons.ts";
import { flags, numbers, spans } from "./spans.ts";
import type { Check, Finding, Skipped } from "./types.ts";

const PORT_FIELD = /^SystemStats\/Network\/CAN(\d+)\//i;
/** The field of one port's usage in each kind of DS log. The older one has a single bus. */
const DS_USAGE = "DS:/Dscomm/Status/Resources/CanBusUtilizations/";
const NI_USAGE = "DSLog/CANUtilization";
const FAULTS = { CANBusDown: "CAN bus down", CANBusUnavail: "CAN bus unavailable" };

interface Port {
  port: string;
  series: Series<number>;
}

export const canCheck: Check = {
  id: "can",
  group: "can",
  run(run, limits) {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    const { robot, ds } = run;

    const robotPorts = robot === null ? [] : portsOf(robot);
    const faults = Object.entries(FAULTS).flatMap(([field, label]) => {
      const series = robot?.find(`SystemStats/FaultCounts/${field}`);
      return series ? [{ field, label, series: numbers(series) }] : [];
    });

    const robotUsage =
      robot === null ? [] : robotPorts.flatMap((port) => portSeries(robot, port, "Utilization")).filter(hasValues);
    const [source, from, usage] =
      robotUsage.length > 0 ? (["robot", robot, robotUsage] as const) : (["ds", ds, dsUsage(ds).filter(hasValues)] as const);
    if (usage.length === 0) skipped.push({ group: "can", what: "CAN usage", why: notRecorded(run, "it") });
    const records = (port: string) =>
      ["RX/Errors", "TX/Errors", "InterfaceUp"].some((field) => robot?.find(`SystemStats/Network/CAN${port}/${field}`));
    if (!robotPorts.some(records) && faults.length === 0) {
      const why = robot === null ? "Needs an AdvantageKit log" : "The robot log does not record them";
      skipped.push({ group: "can", what: "CAN errors", why });
    }

    if (from?.phases) {
      for (const port of usage) findings.push(...usageFindings(port, source, from.phases, limits));
    }
    if (robot?.phases) {
      for (const port of robotPorts.filter((port) => hasTraffic(robot, port))) {
        findings.push(...errorFindings(robot, port, robot.phases), ...downFindings(robot, port, robot.phases));
      }
      for (const { field, label, series } of faults) {
        const rises = increases(series, robot.phases);
        if (rises.length === 0) continue;
        findings.push(rising(`can.faults.${field}`, `${label} fault count`, rises, [{ label, unit: "", series }]));
      }
    }
    return { findings, skipped };
  },
};

function hasValues({ series }: Port): boolean {
  return series.t.length > 0;
}

function portsOf(robot: Source): string[] {
  const found = robot.names("SystemStats/Network/CAN").flatMap((name) => PORT_FIELD.exec(name)?.[1] ?? []);
  return [...new Set(found)].sort();
}

function portSeries(robot: Source, port: string, field: string): Port[] {
  const series = robot.find(`SystemStats/Network/CAN${port}/${field}`);
  return series ? [{ port, series: numbers(series) }] : [];
}

/** Systemcore reports every port, also the ones with nothing wired to them. */
function hasTraffic(robot: Source, port: string): boolean {
  return ["Utilization", "RX/Packets", "TX/Packets"].some((field) =>
    portSeries(robot, port, field).some(({ series }) => series.v.some((v) => v > 0)),
  );
}

function dsUsage(ds: Source | null): Port[] {
  if (ds === null) return [];
  const found = ds.names(DS_USAGE).flatMap((name) => {
    const port = name.slice(DS_USAGE.length);
    return /^\d+$/.test(port) ? [{ port, series: numbers(ds.find(name)!) }] : [];
  });
  if (found.length > 0) return found;
  const old = ds.find(NI_USAGE);
  return old ? [{ port: "0", series: numbers(old) }] : [];
}

function usageFindings(
  { port, series }: Port,
  source: Finding["source"],
  phases: Phase[],
  { can }: Limits,
): Finding[] {
  const high = spans(series, (v) => v > can.warnPct, can.forSec, phases);
  if (high.length === 0) return [];
  const severe = spans(series, (v) => v > can.seriousPct, can.forSec, phases);
  // The title and time must show a period that earned the severity, not a higher but short spike.
  const earned = high.filter((h) => severe.some((s) => s.start >= h.start && s.end <= h.end));
  const worst = (earned.length > 0 ? earned : high).reduce((a, b) => (b.max > a.max ? b : a));
  return [
    {
      key: `can.usage.${port}`,
      group: "can",
      severity: severe.length > 0 ? "serious" : "warning",
      source,
      title: `CAN port ${port} usage reached ${Math.round(worst.max)}%`,
      detail: [`Above ${can.warnPct}% for ${total(high).toFixed(1)} s in total`],
      at: { start: worst.start, end: worst.end },
      count: high.length,
      evidence: [
        {
          label: `CAN port ${port} usage`,
          unit: "%",
          series,
          limit: can.warnPct,
          ...(severe.length > 0 && { seriousLimit: can.seriousPct }),
        },
      ],
    },
  ];
}

function errorFindings(robot: Source, port: string, phases: Phase[]): Finding[] {
  const counters = ["RX", "TX"].flatMap((way) => {
    const label = `CAN port ${port} ${way} errors`;
    return portSeries(robot, port, `${way}/Errors`).map(({ series }) => ({ label, unit: "", series }));
  });
  const rises = counters.flatMap(({ series }) => increases(series, phases));
  return rises.length === 0 ? [] : [rising(`can.errors.${port}`, `CAN port ${port} errors`, rises, counters)];
}

/** How much a counter went up, each time it did. A drop means it started over. */
function increases({ t, v }: Series<number>, within: Interval[]): { t: number; by: number }[] {
  return t.flatMap((time, i) => {
    const by = i === 0 ? 0 : v[i] - v[i - 1];
    return by > 0 && within.some(({ start, end }) => time >= start && time <= end) ? [{ t: time, by }] : [];
  });
}

function rising(key: string, what: string, rises: { t: number; by: number }[], evidence: Finding["evidence"]): Finding {
  const worst = rises.reduce((a, b) => (b.by > a.by ? b : a));
  // Both directions of a port often count the same moment.
  const count = new Set(rises.map(({ t }) => t)).size;
  return {
    key,
    group: "can",
    severity: "warning",
    source: "robot",
    title: `${what} went up by ${rises.reduce((sum, { by }) => sum + by, 0)}`,
    detail: [],
    at: { start: worst.t, end: worst.t },
    count,
    // The title has the sum of all jumps, not the size of the one shown.
    countText: `It went up ${count} times. The biggest jump, by ${worst.by}, is shown`,
    evidence,
  };
}

function downFindings(robot: Source, port: string, phases: Phase[]): Finding[] {
  const raw = robot.find(`SystemStats/Network/CAN${port}/InterfaceUp`);
  if (!raw) return [];
  const up = flags(raw);
  const firstUp = up.t[up.v.indexOf(1)];
  const downs = spans(up, (v) => v === 0, 0, phases).filter(({ start }) => firstUp < start);
  if (downs.length === 0) return [];
  const worst = downs.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
  return [
    {
      key: `can.down.${port}`,
      group: "can",
      severity: "serious",
      source: "robot",
      title: `CAN port ${port} went down`,
      detail: [`Down for ${total(downs).toFixed(1)} s in total`],
      at: { start: worst.start, end: worst.end },
      count: downs.length,
      evidence: [{ label: `CAN port ${port} up`, unit: "", series: up, yesNo: true }],
    },
  ];
}

function total(periods: Interval[]): number {
  return periods.reduce((sum, { start, end }) => sum + end - start, 0);
}
