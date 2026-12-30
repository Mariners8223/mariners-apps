import type { Limits } from "../limits.ts";
import { type Series, valueAt } from "../model.ts";
import type { Run, Source } from "../run/load.ts";
import { type Interval, phaseLabel } from "../run/phases.ts";
import { countedDrops, HAS_TCP } from "./connection.ts";
import { format } from "./format.ts";
import { notRecorded } from "./reasons.ts";
import { flags, numbers, partFinder, shares, spans, stretches, without } from "./spans.ts";
import type { Check, CheckResult, Finding, Skipped } from "./types.ts";

const CONSOLE = "DS:/Dscomm/Console/";
const CODE_READY = "DS:/Dscomm/Status/Robot/HasUserCodeReady";
const NI_EVENTS = "DSEvents";
const ROBOT_CONSOLE = "RealOutputs/Console";
const CYCLE = ["RealOutputs/LoggedRobot/FullCycleMS", "RealOutputs/LoggedOpModeRobot/FullCycleMS"];
const ALERTS = /^RealOutputs\/(?:Alerts|AlertGroups\/.+)\/(errors|warnings)$/i;
/** From memory of how the older Driver Station writes errors; no real log was available to confirm it. */
const NI_ERROR = /^(error|error at)\b|exception/i;
/** Lines of a stack trace that belong to the error above them. */
const STACK_LINE = /^\s*(at\s|Caused by|\.\.\. \d+ more)/;
const ROBOT_ERROR = /Error at|Exception/;
/** The robot's loop timer and the command scheduler each warn in their own words. */
const OVERRUN = /loop overrun|Loop time of \S+ overrun/g;
/** Where an error was raised. Left out of titles so that what went wrong is what shows. */
export const RAISED_AT = /^Error at [^\n]*?\):\s+/i;
/** How much of a long text a title shows. */
const TITLE_CHARS = 100;
/** How many different texts to list when grouped messages differ. */
const LISTED = 3;

interface Message {
  t: number;
  text: string;
  location?: string;
}

export const codeCheck: Check = {
  id: "code",
  group: "code",
  run({ ds, dsKind }: Run, limits: Limits): CheckResult {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    const skip = (what: string, why: string) => skipped.push({ group: "code", what, why });
    if (ds === null) {
      skip("Robot code stopped", "Needs a Driver Station log");
      return { findings, skipped };
    }
    if (dsKind === "ni" && !ds.find(NI_EVENTS)) {
      skip("Robot code crashes", "The older Driver Station writes them to its .dsevents file, which was not given");
    }

    const ready = ds.find(CODE_READY);
    let notReady: Interval[] = [];
    if (!ready) skip("Robot code ready", "The Driver Station log does not record it");
    else if (ds.phases === null) {
      skip("Robot code ready", "The Driver Station log does not say when the robot was enabled");
    } else {
      // With no connection the Driver Station cannot know whether the code is ready.
      const tcp = flags(ds.find(HAS_TCP) ?? { t: [], v: [] });
      const whole = [{ start: ds.log.start, end: ds.log.end }];
      const down = (minSec: number) => spans(tcp, (v) => v === 0, minSec, whole);
      // The two ends of a lost connection rarely show at the same moment here, so the time around it goes too.
      const after = limits.connection.lostAfterSec;
      const around = countedDrops(down(limits.connection.lostForSec), ds.phases, limits).map(({ start, end }) => ({
        start: start - after,
        end: end + after,
      }));
      const periods = spans(flags(ready), (v) => v === 0, 0, ds.phases);
      // Shorter drops still say nothing about the code while they last.
      notReady = without(without(periods, down(0)), around);
    }

    const crashes = crashGroups(crashMessages(ds), limits.linkSec);
    // Code that crashed is not ready either, so that is the same problem.
    const alone = notReady.filter(
      ({ start, end }) =>
        !crashes.some((crash) => crash.some(({ t }) => t >= start - limits.linkSec && t <= end + limits.linkSec)),
    );
    if (crashes.length === 0 && alone.length === 0) return { findings, skipped };

    const longest = alone.length > 0 ? alone.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a)) : null;
    const sec = longest === null ? 0 : longest.end - longest.start;
    const lasted = sec <= 0 ? "" : sec < 0.05 ? " for less than 0.1 s" : ` for ${sec.toFixed(1)} s`;
    const finding: Finding = {
      key: "code.crash",
      group: "code",
      severity: "serious",
      source: "ds",
      title: `Robot code was not ready while enabled${lasted}`,
      detail: [],
      at: longest && { start: longest.start, end: longest.end },
      count: crashes.length + alone.length,
      evidence: ready ? [{ label: "Robot code ready", unit: "", series: flags(ready), yesNo: true }] : [],
    };
    if (crashes.length > 0) {
      const messages = crashes.flat();
      const [first] = messages;
      finding.title = "Robot code crashed";
      finding.at = { start: first.t, end: first.t };
      finding.detail = different(messages.map(({ text }) => text));
      if (first.location) finding.detail.push(`At ${first.location}`);
      if (longest !== null) finding.detail.push(`The code was also not ready while enabled${lasted}`);
    }
    findings.push(finding);
    return { findings, skipped };
  },
};

export const loopsCheck: Check = {
  id: "loops",
  group: "code",
  run({ robot }: Run, { loops }: Limits): CheckResult {
    const skip = (why: string): CheckResult => ({
      findings: [],
      skipped: [{ group: "code", what: "Slow loops", why }],
    });
    if (robot === null) return skip("Needs an AdvantageKit log");
    const found = robot.find(...CYCLE);
    if (!found) {
      const n = overrunWarnings(robot);
      const hint = n === 0 ? "" : `, but its console has ${n} loop overrun ${n === 1 ? "warning" : "warnings"}`;
      return skip(`The robot log does not record loop times${hint}`);
    }
    const { phases } = robot;
    if (phases === null) return skip("The robot log does not say when the robot was enabled");

    const series = numbers(found);
    // The time changes practically every loop, so each record is one loop.
    const parts = stretches(phases).map((part) => ({ ...part, total: 0, hit: 0 }));
    const partAt = partFinder(parts);
    const slow: { t: number; ms: number }[] = [];
    let enabled = 0;
    series.t.forEach((t, i) => {
      const part = partAt(t);
      if (part === undefined) return;
      enabled++;
      part.total++;
      if (series.v[i] <= loops.slowMs) return;
      part.hit++;
      slow.push({ t, ms: series.v[i] });
    });
    const share = slow.length / enabled;
    if (slow.length === 0 || share <= loops.slowShare) return { findings: [], skipped: [] };
    const worst = slow.reduce((a, b) => (b.ms > a.ms ? b : a));
    const finding: Finding = {
      key: "code.loops",
      group: "code",
      severity: "warning",
      source: "robot",
      title: `${format(share * 100, 0, loops.slowShare * 100)}% of loops took longer than ${loops.slowMs} ms`,
      detail: [`The slowest took ${format(worst.ms, 0, loops.slowMs)} ms, at ${phaseLabel(phases, worst.t)}`],
      at: null,
      count: slow.length,
      countText: `${slow.length} of ${enabled} loops were too slow`,
      evidence: [{ label: `Loops over ${loops.slowMs} ms`, ...shares(parts), limit: loops.slowShare * 100 }],
    };
    return { findings: [finding], skipped: [] };
  },
};

function overrunWarnings(robot: Source): number {
  return records(robot.find(ROBOT_CONSOLE)).reduce((n, { text }) => n + (text.match(OVERRUN)?.length ?? 0), 0);
}

interface Shown extends Interval {
  /** It was in a list of errors. */
  error: boolean;
}

export const alertsCheck: Check = {
  id: "alerts",
  group: "code",
  run({ robot }: Run): CheckResult {
    const skip = (why: string): CheckResult => ({
      findings: [],
      skipped: [{ group: "code", what: "Your code's alerts", why }],
    });
    if (robot === null) return skip("Needs an AdvantageKit log");
    const fields = robot.names("RealOutputs/Alert").filter((name) => ALERTS.test(name));
    if (fields.length === 0) return skip("The log has no alert lists; they only exist if the code made an alert");

    // Over the whole log: a crash, and what led to it, ends the enabled state.
    const texts = new Map<string, Shown[]>();
    for (const field of fields) {
      const error = ALERTS.exec(field)![1].toLowerCase() === "errors";
      for (const [text, periods] of shownPeriods(robot, field)) {
        texts.set(text, [...(texts.get(text) ?? []), ...periods.map((period) => ({ ...period, error }))]);
      }
    }

    const findings = [...groupBy([...texts], ([text]) => text)].map(([key, members]): Finding => {
      // One text in several lists at once has appeared once.
      const appearances = members.flatMap(([, periods]) => merge(periods));
      // Only the time as an error, not all of an appearance that was a warning for a while.
      const errors = members.flatMap(([, periods]) => merge(periods.filter(({ error }) => error)));
      const worst = (errors.length > 0 ? errors : appearances).reduce((a, b) =>
        b.end - b.start > a.end - a.start ? b : a,
      );
      const all = members.map(([text]) => text);
      return {
        key: `alert.${key}`,
        group: "code",
        severity: errors.length > 0 ? "serious" : "warning",
        source: "robot",
        title: `Alert: ${cut(all[0])}`,
        detail: fullTexts(all, cut(all[0])),
        at: { start: worst.start, end: worst.end },
        count: appearances.length,
        evidence: [],
      };
    });
    return { findings, skipped: [] };
  },
};

/** Every text the robot code's alert lists ever held. */
export function alertTexts(robot: Source): string[] {
  const fields = robot.names("RealOutputs/Alert").filter((name) => ALERTS.test(name));
  return [...new Set(fields.flatMap((field) => [...shownPeriods(robot, field).keys()]))];
}

/** When each text was in a list of alerts. */
function shownPeriods(robot: Source, field: string): Map<string, Interval[]> {
  const { t, v } = robot.find(field)!;
  const out = new Map<string, Interval[]>();
  let before = new Set<string>();
  v.forEach((list, i) => {
    const now = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x !== "") : []);
    const end = t[i + 1] ?? robot.log.end;
    for (const text of now) {
      const periods = out.get(text) ?? [];
      if (before.has(text)) periods.at(-1)!.end = end;
      else periods.push({ start: t[i], end });
      out.set(text, periods);
    }
    before = now;
  });
  return out;
}

function merge(periods: Shown[]): Shown[] {
  const out: Shown[] = [];
  for (const period of periods.toSorted((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last !== undefined && period.start <= last.end) {
      last.end = Math.max(last.end, period.end);
    } else out.push({ ...period });
  }
  return out;
}

export const consoleCheck: Check = {
  id: "console",
  group: "code",
  run(run: Run, { linkSec }: Limits): CheckResult {
    const { robot, ds } = run;
    const skipped: Skipped[] = [];
    let source: Finding["source"] = "ds";
    let messages: Message[];
    let crashes: Message[] = [];
    if (ds !== null && (ds.names(CONSOLE).length > 0 || ds.find(NI_EVENTS))) {
      messages = dsErrors(ds);
      crashes = crashMessages(ds);
      if (ds.find(`${CONSOLE}ErrorInfo/Details`) && !ds.find(`${CONSOLE}ErrorInfo/IsError`)) {
        const why = "The Driver Station log does not record which messages are errors";
        skipped.push({ group: "code", what: "Console errors", why });
      }
    } else if (robot?.find(ROBOT_CONSOLE)) {
      source = "robot";
      messages = robotErrors(robot);
    } else {
      return {
        findings: [],
        skipped: [{ group: "code", what: "Console errors", why: notRecorded(run, "console messages") }],
      };
    }

    // A crash is reported as one already.
    const crashed = crashes.map(({ t, text }) => ({ t, text: simple(text) })).filter(({ text }) => text !== "");
    const others = messages.filter(({ t, text }) => {
      const mine = simple(text);
      return !crashed.some(
        (crash) => Math.abs(crash.t - t) <= linkSec && (mine.includes(crash.text) || crash.text.includes(mine)),
      );
    });

    const findings = [...groupBy(others, ({ text }) => text)].map(([key, members]): Finding => {
      const [first] = members;
      const title = cut(first.text.replace(RAISED_AT, ""));
      return {
        key: `console.${key}`,
        group: "code",
        severity: "warning",
        source,
        title: `Console error: ${title}`,
        detail: fullTexts(members.map(({ text }) => text), title),
        at: { start: first.t, end: first.t },
        count: members.length,
        evidence: [],
      };
    });
    return { findings, skipped };
  },
};

/** The errors in the DS log: 2027 marks them, the older one only words them. */
function dsErrors(ds: Source): Message[] {
  const isError = ds.find(`${CONSOLE}ErrorInfo/IsError`);
  const marked = records(ds.find(`${CONSOLE}ErrorInfo/Details`)).filter(
    ({ t }) => isError !== null && valueAt(isError, t) === true,
  );
  return [...marked, ...records(ds.find(NI_EVENTS)).filter(({ text }) => NI_ERROR.test(text))];
}

function robotErrors(robot: Source): Message[] {
  // One record holds all that was printed in a loop.
  return records(robot.find(ROBOT_CONSOLE)).flatMap(({ t, text }) =>
    text
      .split("\n")
      .filter((line) => ROBOT_ERROR.test(line) && !STACK_LINE.test(line))
      .map((line) => ({ t, text: line.trim() })),
  );
}

/** In the DS log each record is one message, also when the text repeats. */
function records(series: Series | null): Message[] {
  if (series === null) return [];
  return series.v.flatMap((v, i) => (typeof v === "string" && v !== "" ? [{ t: series.t[i], text: v }] : []));
}

/** What says the robot code stopped, in order. */
function crashMessages(ds: Source): Message[] {
  const info = `${CONSOLE}ProgramCrashInfo/`;
  const location = ds.find(`${info}Location`);
  const first = records(ds.find(`${info}Details`)).map((message) => {
    const at = location && valueAt(location, message.t);
    return typeof at === "string" && at !== "" ? { ...message, location: at } : message;
  });
  const old = records(ds.find(NI_EVENTS)).filter(
    ({ text }) => /unhandled exception/i.test(text) || (/robot program/i.test(text) && /quit/i.test(text)),
  );
  return [...first, ...old].sort((a, b) => a.t - b.t);
}

/** One crash can write several messages. */
function crashGroups(messages: Message[], apartSec: number): Message[][] {
  const out: Message[][] = [];
  for (const message of messages) {
    const last = out.at(-1);
    if (last !== undefined && message.t - last.at(-1)!.t <= apartSec) last.push(message);
    else out.push([message]);
  }
  return out;
}

/** Numbers and Java object hashes are ignored when deciding whether two messages are the same problem. */
export function simple(text: string): string {
  // A "-" after a letter or digit joins two words; anywhere else it is a minus sign.
  return text.replace(/@[0-9a-f]{1,8}\b/g, "@#").replace(/((?<![\w.])-)?\d+(\.\d+)?/g, "#");
}

function groupBy<T>(items: T[], text: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const key = simple(text(item));
    const group = out.get(key);
    if (group) group.push(item);
    else out.set(key, [item]);
  }
  return out;
}

/** One readable line. */
function cut(text: string): string {
  const [line] = text.trim().split("\n");
  if (line.length > TITLE_CHARS) return `${line.slice(0, TITLE_CHARS).trimEnd()}...`;
  return line === text.trim() ? line : `${line}...`;
}

function different(texts: string[]): string[] {
  const all = [...new Set(texts)];
  const out = all.slice(0, LISTED);
  if (all.length > LISTED) out.push(`and ${all.length - LISTED} more`);
  return out;
}

/** What the title leaves out: the different texts, or the whole of a cut one. */
function fullTexts(texts: string[], shown: string): string[] {
  const all = different(texts);
  return all.length === 1 && all[0] === shown ? [] : all;
}
