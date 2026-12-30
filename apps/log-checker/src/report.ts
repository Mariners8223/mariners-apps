import { allChecks } from "./checks/index.ts";
import { alertTexts, RAISED_AT, simple } from "./checks/code.ts";
import { totalSec, uncovered } from "./checks/coverage.ts";
import type { Check, Evidence, Finding, Severity, Skipped } from "./checks/types.ts";
import { type Limits, limits as defaultLimits } from "./limits.ts";
import type { Series } from "./model.ts";
import type { Run, Source } from "./run/load.ts";
import { type Interval, phaseLabel } from "./run/phases.ts";

export interface ReportItem extends Finding {
  /** Its place in the list. */
  id: number;
  when: string;
  /** The time its graphs cover. */
  shown: Interval;
  /** When the log its graphs come from ends. Nothing is known after it. */
  logEnd: number;
  related: { id: number; text: string }[];
}

/** Plain data only: it is sent from a web worker to the page. */
export interface Report {
  items: ReportItem[];
  skipped: Skipped[];
  messages: string[];
  aligned: boolean;
}

/** How much of a graph is shown either side of an item. */
const AROUND_SEC = 5;
/** The most points one graph gets. At 50 values a second that is 40 s, so only long items lose any. */
const MAX_POINTS = 2000;
/** Room for rounding errors when comparing times. */
const EPSILON = 1e-9;
const RANK: Record<Severity, number> = { serious: 0, warning: 1, note: 2 };

export function buildReport(run: Run, checks: Check[] = allChecks, limits: Limits = defaultLimits): Report {
  const found: Finding[] = [];
  const skipped = new Map<string, Skipped>();
  for (const check of checks) {
    let result;
    try {
      result = check.run(run, limits);
    } catch (error) {
      console.error(error);
      result = { findings: [], skipped: [{ group: check.group, what: check.id, why: "This check failed on this log" }] };
    }
    found.push(...result.findings);
    for (const entry of result.skipped) skipped.set(JSON.stringify([entry.group, entry.what, entry.why]), entry);
  }

  const findings = withoutCameraAlerts(foldConsole(oneEach(found)), run.robot).sort(
    (a, b) => RANK[a.severity] - RANK[b.severity] || startOf(a) - startOf(b),
  );
  const items = findings.map(
    (finding, id): ReportItem => ({
      ...finding,
      id,
      when: when(finding, run),
      shown: shown(finding, run),
      logEnd: logEnd(finding, run),
      evidence: finding.evidence.map((evidence) => cut(evidence, finding.at, logEnd(finding, run))),
      related: [],
    }),
  );
  link(items, run.alignmentSure, limits);
  return { items, skipped: [...skipped.values()], messages: messages(run, limits), aligned: run.aligned };
}

/** The same key from two places is the same problem seen twice, so the counts are not added. */
function oneEach(findings: Finding[]): Finding[] {
  const byKey = new Map<string, Finding>();
  for (const finding of findings) {
    const other = byKey.get(finding.key);
    if (other === undefined) {
      byKey.set(finding.key, finding);
      continue;
    }
    const kept = RANK[finding.severity] < RANK[other.severity] ? finding : other;
    byKey.set(finding.key, { ...kept, count: Math.max(finding.count, other.count) });
  }
  return [...byKey.values()];
}

/**
 * The robot code also prints its alerts, with the alert's exact text. A console error
 * that says anything more may be a different problem, so it stays.
 */
function foldConsole(findings: Finding[]): Finding[] {
  // The keys hold the texts with their numbers taken out. All texts of one item share a key.
  const alerts = new Map(
    findings
      .filter(({ key }) => key.startsWith("alert."))
      .map((finding) => [finding.key.slice("alert.".length).trim(), finding]),
  );
  const times = new Map<Finding, number>();
  const rest = findings.filter((finding) => {
    if (!finding.key.startsWith("console.")) return true;
    const alert = alerts.get(finding.key.slice("console.".length).replace(RAISED_AT, "").trim());
    // An alert that was over before the first enable is only a note, and must not hide errors during the match.
    if (alert === undefined || RANK[finding.severity] < RANK[alert.severity]) return true;
    times.set(alert, (times.get(alert) ?? 0) + finding.count);
    return false;
  });
  return rest.map((finding) => {
    const n = times.get(finding);
    if (n === undefined) return finding;
    return { ...finding, detail: [...finding.detail, `Also in the console ${n} ${n === 1 ? "time" : "times"}`] };
  });
}

/** A camera drop is already an item, so the camera's own alert about it says nothing new. */
function withoutCameraAlerts(findings: Finding[], robot: Source | null): Finding[] {
  const prefix = "vision.disconnect.";
  const own = new Map(
    findings
      .filter(({ key }) => key.startsWith(prefix))
      .map((finding) => [`${finding.key.slice(prefix.length)} Disconnected`, finding]),
  );
  if (robot === null || own.size === 0) return findings;
  let texts: string[];
  try {
    texts = alertTexts(robot);
  } catch (error) {
    // An alert shown twice is better than no report.
    console.error(error);
    return findings;
  }

  const hidden = new Set<Finding>();
  const raised = new Map<Finding, Severity>();
  for (const alert of findings.filter(({ key }) => key.startsWith("alert."))) {
    // Numbered cameras share one alert item, which stays while any of them has no item of its own.
    const listed = texts.filter((text) => `alert.${simple(text)}` === alert.key);
    if (listed.length === 0 || !listed.every((text) => own.has(text))) continue;
    hidden.add(alert);
    for (const text of listed) {
      const drop = own.get(text)!;
      if (RANK[alert.severity] < RANK[drop.severity]) raised.set(drop, alert.severity);
    }
  }
  return findings
    .filter((finding) => !hidden.has(finding))
    .map((finding) => {
      const severity = raised.get(finding);
      return severity === undefined ? finding : { ...finding, severity };
    });
}

/** Whole-match items go last. */
function startOf({ at }: Finding): number {
  return at === null ? Number.MAX_VALUE : at.start;
}

function when({ at, source }: Finding, run: Run): string {
  if (at === null) return "Whole match";
  const own = run[source];
  const other = run[source === "robot" ? "ds" : "robot"];
  // After its own log ended, only the other one knows what the robot was doing.
  const from = run.aligned && other !== null && at.start > logEnd({ source }, run) ? other : own;
  if (from?.phases) return phaseLabel(from.phases, at.start);
  // Without enabled times there are no phases, and "Disabled" would be a guess.
  const seconds = Math.max(0, Math.floor(at.start - (from?.log.start ?? 0) + 1e-6));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} into the log`;
}

function logEnd({ source }: Pick<Finding, "source">, run: Run): number {
  return run[source]?.log.end ?? Infinity;
}

function shown({ at, source }: Finding, run: Run): Interval {
  const { start, end } = run[source]?.log ?? { start: -Infinity, end: Infinity };
  if (at === null) return { start, end };
  // The item itself always fits, also when the other log saw it after this one stopped.
  return {
    start: Math.min(at.start, Math.max(start, at.start - AROUND_SEC)),
    end: Math.max(at.end, Math.min(end, at.end + AROUND_SEC)),
  };
}

function cut(evidence: Evidence, at: Interval | null, logEnd: number): Evidence {
  // Already a summary: short, and each value belongs to its own stretch of time.
  if (evidence.until !== undefined) return evidence;
  const from = at === null ? -Infinity : at.start - AROUND_SEC;
  const to = at === null ? Infinity : at.end + AROUND_SEC;
  const { t, v } = evidence.series;
  const inside: Series<number> = { t: [], v: [] };
  let before: number | undefined;
  for (let i = 0; i < t.length && t[i] <= to; i++) {
    if (!Number.isFinite(v[i])) continue;
    if (t[i] < from) {
      before = v[i];
      continue;
    }
    // A log writes a value only when it changes, so the one from earlier still holds here.
    if (before !== undefined && t[i] > from) {
      inside.t.push(from);
      inside.v.push(before);
    }
    before = undefined;
    inside.t.push(t[i]);
    inside.v.push(v[i]);
  }
  // A log that ended before this window says nothing about it.
  if (before !== undefined && from <= logEnd) {
    inside.t.push(from);
    inside.v.push(before);
  }
  const series = thin(inside);
  return { ...evidence, series, ...(series !== inside && { thinned: true }) };
}

/**
 * Keeps the lowest and highest of each slice, so that short dips and peaks stay visible,
 * and its first and last, because a value holds until the next one.
 */
function thin(series: Series<number>): Series<number> {
  const { t, v } = series;
  if (t.length <= MAX_POINTS) return series;
  const slices = MAX_POINTS / 4;
  const out: Series<number> = { t: [], v: [] };
  for (let slice = 0; slice < slices; slice++) {
    const first = Math.floor((slice * t.length) / slices);
    const next = Math.floor(((slice + 1) * t.length) / slices);
    let low = first;
    let high = first;
    for (let i = first + 1; i < next; i++) {
      if (v[i] < v[low]) low = i;
      if (v[i] > v[high]) high = i;
    }
    for (const i of [...new Set([first, low, high, next - 1])].sort((a, b) => a - b)) {
      out.t.push(t[i]);
      out.v.push(v[i]);
    }
  }
  return out;
}

function link(items: ReportItem[], alignmentSure: boolean, { linkSec }: Limits) {
  for (const item of items) {
    for (const other of items) {
      if (other === item || item.at === null || other.at === null) continue;
      if (item.source !== other.source && !alignmentSure) continue;
      if (Math.abs(item.at.start - other.at.start) > linkSec + EPSILON) continue;
      item.related.push({ id: other.id, text: `Happened within ${linkSec} s of: ${other.title}` });
    }
  }
}

/** What the reader has to know before trusting the list. */
function messages(run: Run, { coverage }: Limits): string[] {
  const { robot, ds, aligned, alignmentSure, matchMismatch } = run;
  const out: string[] = [];
  if (matchMismatch !== null) {
    const { robot, ds } = matchMismatch;
    out.push(
      `These logs are from different matches (robot: ${robot}, Driver Station: ${ds}), so nothing is linked between them.`,
    );
  } else if (!aligned) {
    out.push("Couldn't line up the two logs' clocks, so nothing is linked between them.");
  } else if (!alignmentSure) {
    out.push("The two logs' clocks were lined up from a single moment, so nothing is linked between them.");
  }

  const missing = aligned ? totalSec(uncovered(run)) : 0;
  if (missing > coverage.missingSec) {
    const enabled = totalSec(ds!.phases!);
    out.push(
      `The robot log covers only ${Math.round(enabled - missing)} s of the ${Math.round(enabled)} s the robot was enabled. Motors, vision and alerts were not checked for the rest.`,
    );
  }

  const logs = (
    [
      ["robot log", robot],
      ["Driver Station log", ds],
    ] as const
  ).flatMap(([name, from]) => (from === null ? [] : [{ name, ...from }]));
  for (const { name, log } of logs) {
    if (log.truncated) out.push(`The ${name} is cut off at the end. Everything before that was checked.`);
  }

  const enabled = logs.some(({ phases }) => phases !== null && phases.length > 0);
  const never = logs.filter(({ phases }) => phases !== null && phases.length === 0);
  if (!enabled && never.length > 0) {
    // "This log" only when every loaded log says so.
    const where = never.length === logs.length ? "this log" : `the ${never[0].name}`;
    out.push(`The robot was never enabled in ${where}, so most checks had nothing to look at.`);
  }
  for (const { name, phases } of logs) {
    if (phases === null) {
      const subject = logs.length === 1 ? "This log" : `The ${name}`;
      out.push(`${subject} doesn't say when the robot was enabled, so most checks could not run.`);
    } else if (enabled && phases.length === 0) {
      out.push(`The ${name} never shows the robot enabled, so checks that need that had nothing to look at.`);
    }
  }
  return out;
}
