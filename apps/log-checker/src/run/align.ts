import type { Interval, Phase } from "./phases.ts";

/** Two moments this close count as the same one, in seconds. */
const MATCH_WITHIN = 0.5;
/** Offsets further apart than this are different answers, in seconds. */
const SAME_ANSWER = 1;
/**
 * How long the logs may disagree about what the robot was doing: this many seconds, or this share of
 * the robot's enabled time if that is more. Leaves room for a short dropout that only one log shows.
 */
const MAX_DISAGREE_SEC = 3;
const MAX_DISAGREE_SHARE = 0.1;

/** Times of one kind of moment, in order. Keyed by "start" or "end" and the mode. */
type Moments = Map<string, number[]>;

interface Match {
  offset: number;
  /** Difference for each matched moment. */
  differences: number[];
  /** Robot time of each matched moment. */
  times: number[];
  /** Sum of how far each matched moment is off. */
  error: number;
  matchesEnd: boolean;
}

export interface Alignment {
  /** Add this to DS times to get robot times. */
  offset: number;
  /** False when only one moment is in both logs. Unrelated logs can match like that by chance. */
  sure: boolean;
}

/**
 * How to line up the clocks, or null without a confident match.
 * An edge at -Infinity or Infinity was cut off by the start or end of the log and is not compared.
 * `spans` is what each log covers. Without it, the logs are taken to cover just their phases.
 */
export function alignOffset(
  robot: Phase[],
  ds: Phase[],
  spans: { robot: Interval; ds: Interval } = { robot: extent(robot), ds: extent(ds) },
): Alignment | null {
  const robotMoments = moments(robot);
  const dsMoments = moments(ds);
  const smaller = Math.min(count(robotMoments), count(dsMoments));

  const offsets = new Set<number>();
  for (const [key, times] of robotMoments) {
    for (const r of times) for (const d of dsMoments.get(key) ?? []) offsets.add(r - d);
  }
  const score = (match: Match) => match.differences.length;
  const isPossible = ({ offset }: Match) => agree(robot, spans.robot, shift(ds, offset), shift([spans.ds], offset)[0]);

  const matches = [...offsets]
    .map((offset) => tryOffset(offset, robotMoments, dsMoments))
    .sort((a, b) => score(b) - score(a) || a.error - b.error);
  // Sorted first, so that only the likely ones need the slower comparison.
  const best = matches.find(isPossible);
  if (best === undefined || !best.matchesEnd || score(best) * 2 < smaller) return null;
  const isTied = matches.some(
    (match) =>
      score(match) === score(best) && Math.abs(match.offset - best.offset) > SAME_ANSWER && isPossible(match),
  );
  if (isTied) return null;
  // A mode change is matched as an end and a start, but it is still one moment.
  const sure = Math.max(...best.times) - Math.min(...best.times) > MATCH_WITHIN;
  return { offset: median(best.differences), sure };
}

function extent(phases: Phase[]): Interval {
  return { start: Math.min(...phases.map((p) => p.start)), end: Math.max(...phases.map((p) => p.end)) };
}

function shift<T extends Interval>(intervals: T[], by: number): T[] {
  return intervals.map((interval) => ({ ...interval, start: interval.start + by, end: interval.end + by }));
}

/** Whether both logs tell about the same story over the time they share. */
function agree(robot: Phase[], robotSpan: Interval, ds: Phase[], dsSpan: Interval): boolean {
  const shared = { start: Math.max(robotSpan.start, dsSpan.start), end: Math.min(robotSpan.end, dsSpan.end) };
  const enabled = (phases: Phase[]) => phases.reduce((sum, phase) => sum + overlap(phase, shared), 0);
  const robotEnabled = enabled(robot);

  let sameMode = 0;
  let otherMode = 0;
  // Phases are in order and do not overlap within a log, so one pass over both is enough.
  for (let r = 0, d = 0; r < robot.length && d < ds.length; ) {
    const both = { start: Math.max(robot[r].start, ds[d].start), end: Math.min(robot[r].end, ds[d].end) };
    if (robot[r].mode === ds[d].mode) sameMode += overlap(both, shared);
    else otherMode += overlap(both, shared);
    if (robot[r].end < ds[d].end) r++;
    else d++;
  }
  const onlyOne = robotEnabled + enabled(ds) - 2 * (sameMode + otherMode);
  const allowed = Math.max(MAX_DISAGREE_SEC, MAX_DISAGREE_SHARE * robotEnabled);
  return sameMode > 0 && onlyOne + otherMode <= allowed;
}

/** Seconds that two intervals share. */
function overlap(a: Interval, b: Interval): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/** A mode change is an end and a start, so it also matches a log that saw a short disable in between. */
function moments(phases: Phase[]): Moments {
  const out: Moments = new Map();
  const add = (key: string, t: number) => {
    if (!Number.isFinite(t)) return;
    const times = out.get(key);
    if (times === undefined) out.set(key, [t]);
    else times.push(t);
  };
  for (const { start, end, mode } of phases) {
    add(`start ${mode}`, start);
    add(`end ${mode}`, end);
  }
  return out;
}

const count = (all: Moments) => [...all.values()].reduce((n, times) => n + times.length, 0);

/** Pairs each robot moment with the nearest free DS moment of the same kind. */
function tryOffset(offset: number, robot: Moments, ds: Moments): Match {
  const match: Match = { offset, differences: [], times: [], error: 0, matchesEnd: false };
  for (const [key, robotTimes] of robot) {
    const dsTimes = ds.get(key) ?? [];
    let free = 0;
    for (const r of robotTimes) {
      const errorAt = (i: number) => Math.abs(dsTimes[i] + offset - r);
      while (free < dsTimes.length && dsTimes[free] + offset < r - MATCH_WITHIN) free++;
      while (free + 1 < dsTimes.length && errorAt(free + 1) < errorAt(free)) free++;
      if (free === dsTimes.length || errorAt(free) > MATCH_WITHIN) continue;
      match.differences.push(r - dsTimes[free]);
      match.times.push(r);
      match.error += errorAt(free);
      if (key.startsWith("end")) match.matchesEnd = true;
      free++;
    }
  }
  return match;
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
