import type { FieldLog, Series, Value } from "../model.ts";
import { isOutOfMemory } from "../outOfMemory.ts";
import { readDsevents } from "../readers/niDsevents.ts";
import { readDslog } from "../readers/niDslog.ts";
import { readWpilog } from "../readers/wpilog.ts";
import { unpackXz } from "../readers/xz.ts";
import { alignOffset } from "./align.ts";
import { findPhases, type Phase } from "./phases.ts";

export interface Source {
  log: FieldLog;
  /** When the robot was enabled. Null: the log has no enabled field. */
  phases: Phase[] | null;
  /** The first name present. Ignores case and "_". */
  find<T extends Value>(...names: string[]): Series<T> | null;
  /** Full names of the fields that start like this. Ignores case. */
  names(prefix: string): string[];
}

/** Times count from the start of the robot log, or of the DS log if that is all there is. */
export interface Run {
  robot: Source | null;
  ds: Source | null;
  dsKind: "first" | "ni" | null;
  /** False when both logs are here but their clocks could not be lined up. The DS log then starts at 0 too. */
  aligned: boolean;
  /** False when not aligned, or aligned by a single shared moment. Then link nothing between the logs. */
  alignmentSure: boolean;
  /** Set when the logs name different matches. They are then not aligned. */
  matchMismatch: { robot: number; ds: number } | null;
}

export interface InputFile {
  name: string;
  data: Uint8Array;
}

export interface FileStatus {
  name: string;
  ok: boolean;
  message: string;
  /** What kind of log it is. Missing when that could not be told. */
  kind?: "robot" | "ds";
}

type RobotFile = { kind: "robot"; log: FieldLog };
type DsFile = { kind: "first"; log: FieldLog } | { kind: "ni"; log: FieldLog; startUnix: number };
type EventsFile = { kind: "events"; events: { t: number; text: string }[] };

/** A file in use, with the status shown for it. */
type Loaded<T> = T & { status: FileStatus };

const UNREADABLE = "Not a log this page can read";
export const TOO_LARGE = "Too large for this browser to open";
const NO_DATA = "No data in this file";
const XZ_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const WPILOG_MAGIC = [...new TextEncoder().encode("WPILOG")];
const ROBOT_FIELD = /^(DriverStation|SystemStats|RealOutputs|ReplayOutputs|RealMetadata|ReplayMetadata)\//;

/** Events are written during the log they belong to, give or take this many seconds. */
const EVENTS_MARGIN = 10;
/**
 * An enable this soon after the log starts is not a real one, in seconds. When the robot code restarts
 * during a match, its log starts disabled until the program first hears from the Driver Station.
 */
const STARTUP = 2;
/** From memory: no real log was available to confirm how the older Driver Station writes this. */
const NI_MATCH = /FMS Connected:.*?-\s*(\d+)/;

/** Reads the dropped files, oldest first. The newest of each kind is used. */
export async function loadRun(files: InputFile[]): Promise<{ run: Run; files: FileStatus[] }> {
  let robot: Loaded<RobotFile> | undefined;
  let ds: Loaded<DsFile> | undefined;
  let events: Loaded<EventsFile> | undefined;

  const statuses: FileStatus[] = [];
  for (const file of files) {
    const content = await read(file);
    const status: FileStatus = { name: file.name, ok: typeof content !== "string", message: "OK" };
    statuses.push(status);
    if (typeof content === "string") {
      status.message = content;
      continue;
    }
    status.kind = content.kind === "robot" ? "robot" : "ds";
    if (content.kind === "events") {
      replace(events, file.name);
      events = { ...content, status };
    } else {
      if (content.log.truncated) status.message = "OK, cut off at the end";
      if (content.kind === "robot") {
        replace(robot, file.name);
        robot = { ...content, status };
      } else {
        replace(ds, file.name);
        ds = { ...content, status };
      }
    }
  }

  if (robot !== undefined) shift(robot.log, -robot.log.start);
  if (ds !== undefined) shift(ds.log, -ds.log.start);
  const dsLog = events === undefined ? ds?.log : addEvents(events, ds);

  let aligned = true;
  let alignmentSure = true;
  let matchMismatch: Run["matchMismatch"] = null;
  if (robot !== undefined && dsLog !== undefined) {
    matchMismatch = compareMatches(robot.log, dsLog);
    const alignment =
      matchMismatch === null
        ? alignOffset(phasesToCompare(robot.log), phasesToCompare(dsLog), { robot: robot.log, ds: dsLog })
        : null;
    aligned = alignment !== null;
    alignmentSure = alignment?.sure ?? false;
    if (alignment !== null) shift(dsLog, alignment.offset);
    const dsStatus = (ds ?? events)!.status;
    if (matchMismatch !== null) {
      dsStatus.message = `Match ${matchMismatch.ds}, but the robot log is match ${matchMismatch.robot}`;
    } else if (!aligned) {
      dsStatus.message += ", but the clocks could not be lined up";
    } else {
      dsStatus.message += alignmentSure ? ", clocks lined up" : ", clocks probably lined up";
    }
  }

  const run: Run = {
    robot: robot === undefined ? null : makeSource(robot.log),
    ds: dsLog === undefined ? null : makeSource(dsLog),
    dsKind: ds?.kind ?? (dsLog === undefined ? null : "ni"),
    aligned,
    alignmentSure,
    matchMismatch,
  };
  return { run, files: statuses };
}

function replace(old: { status: FileStatus } | undefined, name: string) {
  if (old !== undefined) old.status.message = `Replaced by ${name}`;
}

/** Gives the content, or a message saying what is wrong with the file. */
async function read({ name, data }: InputFile): Promise<RobotFile | DsFile | EventsFile | string> {
  try {
    return await readContent(name, data);
  } catch (error) {
    return isOutOfMemory(error) ? TOO_LARGE : UNREADABLE;
  }
}

async function readContent(name: string, data: Uint8Array): Promise<RobotFile | DsFile | EventsFile | string> {
  let truncated = false;
  if (startsWith(data, XZ_MAGIC)) {
    ({ data, truncated } = await unpackXz(data));
    if (truncated && data.length < WPILOG_MAGIC.length) return NO_DATA;
  }

  if (startsWith(data, WPILOG_MAGIC)) {
    const log = readWpilog(data);
    log.truncated ||= truncated;
    const names = [...log.fields.keys()];
    if (names.length === 0) return NO_DATA;
    if (names.some((field) => field.startsWith("DS:/Dscomm/"))) return { kind: "first", log };
    if (names.some((field) => ROBOT_FIELD.test(field))) return { kind: "robot", log };
    return "Neither an AdvantageKit log nor a Driver Station log";
  }

  // The two files of the older Driver Station start the same, so only the name tells them apart.
  if (/\.dslog$/i.test(name)) {
    const { log, startUnix } = readDslog(data);
    // Fields without any value would look like something was there to check.
    for (const [field, series] of log.fields) if (series.t.length === 0) log.fields.delete(field);
    return log.fields.size === 0 ? NO_DATA : { kind: "ni", log, startUnix };
  }
  if (/\.dsevents$/i.test(name)) {
    const events = readDsevents(data);
    return events.length === 0 ? NO_DATA : { kind: "events", events };
  }
  return UNREADABLE;
}

function startsWith(data: Uint8Array, magic: number[]): boolean {
  return magic.every((byte, i) => data[i] === byte);
}

/** Puts the messages in the log they belong to, or in a log of their own. */
function addEvents(
  { events, status }: Loaded<EventsFile>,
  ds: Loaded<DsFile> | undefined,
): FieldLog {
  if (ds?.kind === "first") {
    replace({ status }, ds.status.name);
    return ds.log;
  }
  const sorted = events.toSorted((a, b) => a.t - b.t);
  const startUnix = ds?.startUnix ?? sorted[0].t;
  const series: Series<string> = { t: sorted.map(({ t }) => t - startUnix), v: sorted.map(({ text }) => text) };
  if (ds === undefined) {
    const end = series.t[series.t.length - 1];
    return { fields: new Map([["DSEvents", series]]), start: 0, end, truncated: false, undecoded: new Set() };
  }
  if (series.t.some((t) => t > -EVENTS_MARGIN && t < ds.log.end + EVENTS_MARGIN)) {
    ds.log.fields.set("DSEvents", series);
  } else {
    status.ok = false;
    status.message = `Not from the same run as ${ds.status.name}`;
  }
  return ds.log;
}

function shift(log: FieldLog, by: number) {
  log.start += by;
  log.end += by;
  for (const series of log.fields.values()) series.t = series.t.map((t) => t + by);
}

/**
 * All matches have the same shape, so logs from two of them would line up perfectly.
 * Only the numbers are compared, because the logs may write the match type differently.
 */
function compareMatches(robot: FieldLog, ds: FieldLog): Run["matchMismatch"] {
  const robotNumbers = matchNumbers(robot);
  const dsNumbers = matchNumbers(ds);
  if (robotNumbers.length === 0 || dsNumbers.length === 0) return null;
  // A set, because the DS log may repeat the number many times a second.
  const inDs = new Set(dsNumbers);
  if (robotNumbers.some((number) => inDs.has(number))) return null;
  return { robot: robotNumbers.at(-1)!, ds: dsNumbers.at(-1)! };
}

/** The match numbers a log states, in order. Zero means no match. */
function matchNumbers(log: FieldLog): number[] {
  const values = (name: string) => log.fields.get(name)?.v ?? [];
  return [
    ...values("DriverStation/MatchNumber"),
    ...values("DS:/Dscomm/Control/Robot/MatchInfo/MatchNumber"),
    ...values("DSEvents").map((text) => NI_MATCH.exec(String(text))?.[1]),
  ]
    .map(Number)
    .filter((number) => number > 0);
}

/** Phases as alignOffset wants them: edges that come from the log starting or stopping are infinite. */
function phasesToCompare(log: FieldLog): Phase[] {
  return (findPhases(log) ?? []).map((phase) =>
    phase.start - log.start < STARTUP ? { ...phase, start: -Infinity } : phase,
  );
}

function makeSource(log: FieldLog): Source {
  const simple = (name: string) => name.toLowerCase().replaceAll("_", "");
  const bySimpleName = new Map<string, Series>();
  for (const [name, series] of log.fields) {
    if (!bySimpleName.has(simple(name))) bySimpleName.set(simple(name), series);
  }

  return {
    log,
    phases:
      findPhases(log)
        ?.map((phase) => ({ ...phase, end: Math.min(phase.end, log.end) }))
        .filter(({ start, end }) => start < end) ?? null,
    find<T extends Value>(...names: string[]) {
      for (const name of names) {
        const series = log.fields.get(name) ?? bySimpleName.get(simple(name));
        if (series !== undefined) return series as Series<T>;
      }
      return null;
    },
    names(prefix) {
      const wanted = prefix.toLowerCase();
      return [...log.fields.keys()].filter((name) => name.toLowerCase().startsWith(wanted));
    },
  };
}
