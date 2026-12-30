import type { Series, Value } from "../model.ts";
import type { Interval } from "../run/phases.ts";
import type { Evidence } from "./types.ts";

/** Room for rounding errors when comparing durations. */
const EPSILON = 1e-9;

/** The finite numbers in a series. A file may mix types in one field, or hold NaN. */
export function numbers(s: Series<Value>): Series<number> {
  return pick(s, (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined));
}

/** A boolean series as 1 and 0. */
export function flags(s: Series<Value>): Series<number> {
  return pick(s, (v) => (typeof v === "boolean" ? Number(v) : undefined));
}

/**
 * The values in force inside `within`, each for as long as it holds there: a log
 * writes a value only when it changes. `within` must be in order.
 */
export function held(s: Series<number>, within: Interval[]): (Interval & { v: number })[] {
  const { t, v } = numbers(s);
  const out: (Interval & { v: number })[] = [];
  let first = 0;
  for (const { start, end } of within) {
    // Skip what ended before this interval. Later intervals cannot need it either.
    while (first + 1 < t.length && t[first + 1] <= start) first++;
    for (let i = first; i < t.length && t[i] <= end; i++) {
      const next = t[i + 1] ?? Infinity;
      const from = Math.max(t[i], start);
      const to = Math.min(next, end);
      // A log that dies with the robot ends on the record that matters, which then holds for no time.
      if (from < to || (from === to && t[i] === from && next > from)) out.push({ start: from, end: to, v: v[i] });
    }
  }
  return out;
}

/** Periods inside `within` where test holds for at least minSec. Ignores NaN and infinite values. */
export function spans(
  s: Series<number>,
  test: (v: number) => boolean,
  minSec: number,
  within: Interval[],
): (Interval & { min: number; max: number })[] {
  const out: (Interval & { min: number; max: number })[] = [];
  let open: (typeof out)[number] | undefined;
  for (const { start, end, v } of held(s, within)) {
    if (!test(v)) {
      open = undefined;
    } else if (open !== undefined && start <= open.end) {
      open.end = end;
      open.min = Math.min(open.min, v);
      open.max = Math.max(open.max, v);
    } else {
      open = { start, end, min: v, max: v };
      out.push(open);
    }
  }
  return out.filter(({ start, end }) => end - start >= minSec - EPSILON);
}

/** About how long one step of a whole-match graph is, in seconds. Only for showing: no check uses it. */
export const STRETCH_SEC = 5;

/** `within` cut into equal parts of about STRETCH_SEC. None reaches outside, so no part is a tiny rest. */
export function stretches(within: Interval[]): Interval[] {
  return within.flatMap(({ start, end }) => {
    const parts = Math.max(1, Math.round((end - start) / STRETCH_SEC));
    const edge = (i: number) => (i === parts ? end : start + ((end - start) * i) / parts);
    return Array.from({ length: parts }, (_, i) => ({ start: edge(i), end: edge(i + 1) }));
  });
}

/** Finds the part that holds a time. Ask for times in order. Undefined: outside every part. */
export function partFinder<T extends Interval>(parts: T[]): (t: number) => T | undefined {
  let i = 0;
  return (t) => {
    // A shared edge belongs to the part that starts there, or one value could fill a gap.
    while (i < parts.length && (parts[i].end < t || parts[i + 1]?.start <= t)) i++;
    return i < parts.length && t >= parts[i].start ? parts[i] : undefined;
  };
}

/** How many of `total` were `hit` in each part, in % for a graph. A part with nothing to count leaves a gap. */
export function shares(parts: (Interval & { total: number; hit: number })[]): Pick<Evidence, "unit" | "series" | "until"> {
  const drawn = parts.filter(({ total }) => total > 0);
  return {
    unit: "%",
    series: { t: drawn.map(({ start }) => start), v: drawn.map(({ total, hit }) => (hit / total) * 100) },
    until: drawn.map(({ end }) => end),
  };
}

/** `periods` without the `holes`. What is cut down to nothing is dropped. Both must be in order. */
export function without(periods: Interval[], holes: Interval[]): Interval[] {
  return periods.flatMap((period) => {
    const inside = holes.filter(({ start, end }) => start <= period.end && end >= period.start);
    // Untouched ones stay as they are: a period can be a single moment.
    if (inside.length === 0) return [period];
    const out: Interval[] = [];
    let from = period.start;
    for (const { start, end } of inside) {
      if (start > from) out.push({ start: from, end: start });
      from = Math.max(from, end);
    }
    if (period.end > from) out.push({ start: from, end: period.end });
    return out;
  });
}

function pick(s: Series<Value>, as: (v: Value) => number | undefined): Series<number> {
  const out: Series<number> = { t: [], v: [] };
  s.v.forEach((raw, i) => {
    const value = as(raw);
    if (value === undefined) return;
    out.t.push(s.t[i]);
    out.v.push(value);
  });
  return out;
}
