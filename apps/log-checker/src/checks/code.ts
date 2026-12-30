import type { Limits } from "../limits.ts";
import { type Series, type Value, valueAt } from "../model.ts";
import type { Run, Source } from "../run/load.ts";
import { type Interval, phaseLabel } from "../run/phases.ts";
import { HAS_TCP, sortDrops } from "./connection.ts";
import { firstEnable } from "./coverage.ts";
import { format } from "./format.ts";
import { missingInDs, notRecorded } from "./reasons.ts";
import { flags, numbers, partFinder, shares, spans, stretches, without } from "./spans.ts";
import type { Check, CheckResult, Finding, Skipped } from "./types.ts";

const CONSOLE = "DS:/Dscomm/Console/";
const CODE_READY = "DS:/Dscomm/Status/Robot/HasUserCodeReady";
const NI_EVENTS = "DSEvents";
const ROBOT_CONSOLE = "RealOutputs/Console";
const CYCLE = ["RealOutputs/LoggedRobot/FullCycleMS", "RealOutputs/LoggedOpModeRobot/FullCycleMS"];
const ALERTS = /^RealOutputs\/(.+)\/(errors|warnings)$/i;
/** Where AdvantageKit puts alerts. Until 2026 a group has a name of its own and only its type says what it is. */
const ALERT_GROUP = /^(Alerts|AlertGroups\/.+)$/i;
/** From memory of how the older Driver Station writes errors; no real log was available to confirm it. */
const NI_ERROR = /^(error|error at)\b|exception/i;
/** Lines of a stack trace that belong to the error above them. */
const STACK_LINE = /^\s*(at\s|Caused by|\.\.\. \d+ more)/;
const ROBOT_ERROR = /Error at|Exception/;
/** The robot's loop timer and the command scheduler each warn in their own words. */
const OVERRUN = /loop overrun|Loop time of \S+ overrun/g;
/** Where an error was raised. Left out of titles so that what went wrong is what shows. */
export const RAISED_AT = /^Error at [^\n]*?\):\s+/i;
/** What Java puts before the text of a crash. The crash record itself may leave it out. */
const UNHANDLED = /^(error\s+)?unhandled exception:\s*/i;
/** Comes at the start, but means that the whole run is not saved. */
const NEVER_A_NOTE = /failed to open output log file/i;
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
    if (!ready) skip("Robot code ready", missingInDs(ds, [CODE_READY]));
    else if (ds.phases === null) {
      skip("Robot code ready", "The Driver Station log does not say when the robot was enabled");
    } else {
      // With no connection the Driver Station cannot know whether the code is ready.
      const tcp = flags(ds.find(HAS_TCP) ?? { t: [], v: [] });
      const whole = [{ start: ds.log.start, end: ds.log.end }];
      const down = (minSec: number) => spans(tcp, (v) => v === 0, minSec, whole);
      // The two ends of a lost connection rarely show at the same moment here, so the time around it goes too.
      const after = limits.connection.lostAfterSec;
      const around = sortDrops(down(limits.connection.lostForSec), ds.phases, limits).enabled.map(({ start, end }) => ({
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
      Object.assign(finding, listed(messages.map(({ text }) => text)));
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
    if (enabled === 0) return skip("No loop times were recorded while the robot was enabled");
    const share = slow.length / enabled;
    if (share <= loops.slowShare) return { findings: [], skipped: [] };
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
  run(run: Run): CheckResult {
    const { robot } = run;
    const skip = (why: string): CheckResult => ({
      findings: [],
      skipped: [{ group: "code", what: "Your code's alerts", why }],
    });
    if (robot === null) return skip("Needs an AdvantageKit log");
    const fields = alertFields(robot);
    if (fields.length === 0) return skip("The log has no alert lists; they only exist if the code made an alert");

    // Over the whole log: a crash, and what led to it, ends the enabled state.
    const texts = new Map<string, Shown[]>();
    for (const field of fields) {
      const error = ALERTS.exec(field)![2].toLowerCase() === "errors";
      for (const [text, periods] of shownPeriods(robot, field)) {
        texts.set(text, [...(texts.get(text) ?? []), ...periods.map((period) => ({ ...period, error }))]);
      }
    }

    // Much is not ready yet while a robot starts up, so what was gone by the first enable is only a note.
    const enable = firstEnable(run, "robot") ?? -Infinity;
    const findings = [...groupBy([...texts], ([text]) => text)].map(([key, members]): Finding => {
      const appearances = (which: (period: Shown) => boolean) =>
        // One text in several lists at once has appeared once.
        members.flatMap(([, periods]) => merge(periods.filter(which)));
      const all = appearances(() => true);
      const isLate = all.some(({ end }) => end > enable);
      const counts = ({ end }: Shown) => !isLate || end > enable;
      // Only the time as an error, not all of an appearance that was a warning for a while.
      const errors = appearances((period) => period.error && counts(period));
      const worst = (errors.length > 0 ? errors : appearances(counts)).reduce((a, b) =>
        b.end - b.start > a.end - a.start ? b : a,
      );
      const names = members.map(([text]) => text);
      const { detail, ...rest } = fullTexts(names, cut(names[0]));
      return {
        key: `alert.${key}`,
        group: "code",
        severity: !isLate ? "note" : errors.length > 0 ? "serious" : "warning",
        source: "robot",
        title: `Alert: ${cut(names[0])}`,
        detail: isLate ? detail : [...detail, "It was gone before the robot was first enabled"],
        ...rest,
        at: { start: worst.start, end: worst.end },
        count: all.length,
        evidence: [],
      };
    });
    return { findings, skipped: [] };
  },
};

/** The lists of errors and warnings that hold alerts. */
function alertFields(robot: Source): string[] {
  return robot.names("RealOutputs/").filter((name) => {
    const group = ALERTS.exec(name)?.[1];
    if (group === undefined) return false;
    return ALERT_GROUP.test(group) || robot.find(`RealOutputs/${group}/.type`)?.v[0] === "Alerts";
  });
}

/** Every text the robot code's alert lists ever held. */
export function alertTexts(robot: Source): string[] {
  return [...new Set(alertFields(robot).flatMap((field) => [...shownPeriods(robot, field).keys()]))];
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
    const skip = (why: string) => skipped.push({ group: "code", what: "Console errors", why });
    const inDs = ds !== null && (ds.names(CONSOLE).length > 0 || ds.find(NI_EVENTS) !== null);
    if (!inDs && !robot?.find(ROBOT_CONSOLE)) {
      skip(notRecorded(run, "console messages", [`${CONSOLE}ErrorInfo`]));
      return { findings: [], skipped };
    }
    if (ds?.find(`${CONSOLE}ErrorInfo/Details`) && !ds.find(`${CONSOLE}ErrorInfo/IsError`)) {
      skip("The Driver Station log does not record which messages are errors");
    }

    // A crash is reported as one already. The other log prints it too, at nearly the same time.
    const crashes = ds === null ? [] : crashMessages(ds).map(({ t, text }) => ({ t, text: essence(text) }));
    const isCrash = ({ t, text }: Message) =>
      crashes.some((crash) => Math.abs(crash.t - t) <= linkSec && crash.text !== "" && crash.text === essence(text));

    // Both logs, because each can miss messages that the other has.
    const fromDs = ds === null ? [] : dsErrors(ds).filter((message) => !isCrash(message));
    const fromRobot = robot === null ? [] : robotErrors(robot).filter((message) => !run.aligned || !isCrash(message));
    // The robot log is read by line, so there a message is only the first line of the one in the DS log.
    const known = new Map(fromDs.map(({ text }) => [essence(text), withoutPlace(text)]));
    const findings = [
      ...consoleFindings(fromDs, "ds", run, withoutPlace),
      // The same key as in the DS log makes the two one item in the report.
      ...consoleFindings(fromRobot, "robot", run, (text) => known.get(essence(text)) ?? withoutPlace(text)),
    ];
    return { findings, skipped };
  },
};

function consoleFindings(
  messages: Message[],
  source: Finding["source"],
  run: Run,
  keyText: (text: string) => string,
): Finding[] {
  const enable = firstEnable(run, source) ?? -Infinity;
  return [...groupBy(messages, ({ text }) => keyText(text))].map(([key, members]): Finding => {
    const late = members.filter(({ t, text }) => t >= enable || NEVER_A_NOTE.test(text));
    const early = members.length - late.length;
    const [first] = late.length > 0 ? late : members;
    const title = cut(withoutPlace(first.text));
    const { detail, ...rest } = fullTexts(members.map(({ text }) => text), title);
    return {
      key: `console.${key}`,
      group: "code",
      severity: late.length > 0 ? "warning" : "note",
      source,
      title: `Console error: ${title}`,
      detail: late.length > 0 ? detail : [...detail, "It only came before the robot was first enabled"],
      ...rest,
      at: { start: first.t, end: first.t },
      count: members.length,
      ...(late.length > 0 && early > 0 && {
        countText: `${members.length} times, ${early} of them before the robot was first enabled`,
      }),
      evidence: [],
    };
  });
}

/** Leaves out where an error was raised: only one of the two logs may say it. */
function withoutPlace(text: string): string {
  return text.trim().replace(RAISED_AT, "");
}

/** What two messages about the same problem share, however each log writes it. */
function essence(text: string): string {
  const [line] = withoutPlace(text).replace(UNHANDLED, "").split("\n");
  return simple(line).trim();
}

/** The errors in the DS log: 2027 marks them, the older one only words them. */
function dsErrors(ds: Source): Message[] {
  const details = ds.find(`${CONSOLE}ErrorInfo/Details`);
  const isError = besides(details, ds.find(`${CONSOLE}ErrorInfo/IsError`));
  const marked = records(details).filter(({ i, t }) => isError(i, t) === true);
  return [...marked, ...records(ds.find(NI_EVENTS)).filter(({ text }) => NI_ERROR.test(text))];
}

/**
 * Reads another part of record `i` of `series`. By number where each record has both, because two
 * messages can carry the same time. Otherwise the value in force.
 */
function besides(series: Series | null, other: Series | null): (i: number, t: number) => Value | undefined {
  if (series === null || other === null) return () => undefined;
  const paired = series.t.length === other.t.length && series.t.every((t, i) => t === other.t[i]);
  return (i, t) => (paired ? other.v[i] : valueAt(other, t));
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
function records(series: Series | null): (Message & { i: number })[] {
  if (series === null) return [];
  return series.v.flatMap((v, i) => (typeof v === "string" && v !== "" ? [{ t: series.t[i], text: v, i }] : []));
}

/** What says the robot code stopped, in order. */
function crashMessages(ds: Source): Message[] {
  const info = `${CONSOLE}ProgramCrashInfo/`;
  const details = ds.find(`${info}Details`);
  const location = besides(details, ds.find(`${info}Location`));
  const first = records(details).map((message) => {
    const at = location(message.i, message.t);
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

/** The different texts: a few for the list, and all of them for the opened item when there are more. */
function listed(texts: string[]): Pick<Finding, "detail" | "allTexts"> {
  const all = [...new Set(texts)];
  if (all.length <= LISTED) return { detail: all };
  return { detail: [...all.slice(0, LISTED), `and ${all.length - LISTED} more`], allTexts: all };
}

/** What the title leaves out: the different texts, or the whole of a cut one. */
function fullTexts(texts: string[], shown: string): Pick<Finding, "detail" | "allTexts"> {
  const all = listed(texts);
  return all.detail.length === 1 && all.detail[0] === shown ? { detail: [] } : all;
}
