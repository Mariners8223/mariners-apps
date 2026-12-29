// All times are seconds.

export type Value = number | boolean | string | number[] | boolean[] | string[];

export interface Series<T extends Value = Value> {
  t: number[];
  v: T[];
}

export interface FieldLog {
  /** Keyed by canonical name, see canonicalName. */
  fields: Map<string, Series>;
  start: number;
  end: number;
  /** The file ended in the middle of a record. */
  truncated: boolean;
  /** Fields present but not readable. */
  undecoded: Set<string>;
}

/** Logs recorded through AdvantageScope prefix names with NT:/AdvantageKit/. */
export function canonicalName(raw: string): string {
  return raw.replace(/^(NT:\/AdvantageKit\/|\/)/, "");
}

/** The last value at or before t. */
export function valueAt<T extends Value>(s: Series<T>, t: number): T | undefined {
  let low = 0;
  let high = s.t.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (s.t[mid] <= t) low = mid + 1;
    else high = mid;
  }
  return s.v[low - 1];
}

/** A structured value as paths below its field. */
export type Flat = [path: string, value: Value][];

/** Lists are kept whole and also item by item, the way AdvantageScope shows them. */
export function addList(out: Flat, path: string, items: (number | boolean | string)[]) {
  out.push([path, items as Value], [`${path}/length`, items.length]);
  items.forEach((item, i) => out.push([`${path}/${i}`, item]));
}
