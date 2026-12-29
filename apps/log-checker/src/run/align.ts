import type { Phase } from "./phases.ts";

/** Two moments this close count as the same one, in seconds. */
const MATCH_WITHIN = 0.5;
/** Offsets further apart than this are different answers, in seconds. */
const SAME_ANSWER = 1;

/** Times of one kind of moment, in order. Keyed by "start" or "end" and the mode. */
type Moments = Map<string, number[]>;

interface Match {
  offset: number;
  /** Difference for each matched moment. */
  differences: number[];
  /** Sum of how far each matched moment is off. */
  error: number;
  matchesEnd: boolean;
}

/**
 * The number to add to DS times to get robot times, or null without a confident match.
 * An edge at -Infinity or Infinity was cut off by the start or end of the log and is not compared.
 */
export function alignOffset(robot: Phase[], ds: Phase[]): number | null {
  const robotMoments = moments(robot);
  const dsMoments = moments(ds);
  const smaller = Math.min(count(robotMoments), count(dsMoments));

  const offsets = new Set<number>();
  for (const [key, times] of robotMoments) {
    for (const r of times) for (const d of dsMoments.get(key) ?? []) offsets.add(r - d);
  }
  const matches = [...offsets].map((offset) => tryOffset(offset, robotMoments, dsMoments));
  if (matches.length === 0) return null;

  const score = (match: Match) => match.differences.length;
  const best = matches.reduce((a, b) => (score(b) - score(a) || a.error - b.error) > 0 ? b : a);
  const isTied = matches.some(
    (match) => score(match) === score(best) && Math.abs(match.offset - best.offset) > SAME_ANSWER,
  );
  if (!best.matchesEnd || score(best) * 2 < smaller || isTied) return null;
  return median(best.differences);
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
  const match: Match = { offset, differences: [], error: 0, matchesEnd: false };
  for (const [key, robotTimes] of robot) {
    const dsTimes = ds.get(key) ?? [];
    let free = 0;
    for (const r of robotTimes) {
      const errorAt = (i: number) => Math.abs(dsTimes[i] + offset - r);
      while (free < dsTimes.length && dsTimes[free] + offset < r - MATCH_WITHIN) free++;
      while (free + 1 < dsTimes.length && errorAt(free + 1) < errorAt(free)) free++;
      if (free === dsTimes.length || errorAt(free) > MATCH_WITHIN) continue;
      match.differences.push(r - dsTimes[free]);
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
