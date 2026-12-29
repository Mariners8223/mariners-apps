import { canonicalName, type FieldLog, type Series, type Value } from "../model.ts";

interface Cursor {
  bytes: Uint8Array;
  view: DataView;
}

/** Returns undefined when the payload does not fit the type. */
type Decode = (data: Cursor, at: number, size: number) => Value | undefined;

interface Entry {
  name: string;
  decode: Decode | undefined;
  series: Series | undefined;
}

const text = new TextDecoder();

export function readWpilog(data: Uint8Array): FieldLog {
  // Views, not copies: real logs reach hundreds of megabytes.
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const file = { bytes: data, view };
  const isWpilog =
    data.length >= 12 && text.decode(data.subarray(0, 6)) === "WPILOG" && view.getUint16(6, true) === 0x0100;
  if (!isWpilog) throw new Error("not a WPILOG file");

  const log: FieldLog = { fields: new Map(), start: Infinity, end: -Infinity, truncated: false, undecoded: new Set() };
  const entries = new Map<number, Entry>();
  const unsorted = new Set<Series>();

  let at = 12 + view.getUint32(8, true);
  if (at > data.length) log.truncated = true;

  while (at < data.length) {
    const bits = data[at];
    const idLength = (bits & 3) + 1;
    const sizeLength = ((bits >> 2) & 3) + 1;
    const timeLength = ((bits >> 4) & 7) + 1;
    const start = at + 1 + idLength + sizeLength + timeLength;
    if (start > data.length) {
      log.truncated = true;
      break;
    }
    const id = readUint(data, at + 1, idLength);
    const size = readUint(data, at + 1 + idLength, sizeLength);
    const time = readUint(data, at + 1 + idLength + sizeLength, timeLength) / 1e6;
    at = start + size;
    if (at > data.length) {
      log.truncated = true;
      break;
    }

    if (id === 0) {
      control(file, start, size, log, entries);
      continue;
    }
    const entry = entries.get(id);
    if (entry === undefined) continue;
    if (time < log.start) log.start = time;
    if (time > log.end) log.end = time;
    if (entry.decode === undefined) continue;
    const value = entry.decode(file, start, size);
    if (value === undefined) continue;

    const series = (entry.series ??= seriesFor(log, entry.name));
    if (series.t.length > 0 && time < series.t[series.t.length - 1]) unsorted.add(series);
    series.t.push(time);
    series.v.push(value);
  }

  for (const series of unsorted) sortByTime(series);
  if (log.start > log.end) log.start = log.end = 0;
  return log;
}

/** Handles start and finish records. Metadata changes are of no use here. */
function control(file: Cursor, at: number, size: number, log: FieldLog, entries: Map<number, Entry>) {
  const { bytes, view } = file;
  if (size < 5) return;
  const kind = bytes[at];
  const id = view.getUint32(at + 1, true);
  if (kind === 1) entries.delete(id);
  if (kind !== 0) return;

  const end = at + size;
  let next = at + 5;
  const readString = () => {
    if (next + 4 > end) return undefined;
    const from = next + 4;
    next = from + view.getUint32(next, true);
    return next > end ? undefined : text.decode(bytes.subarray(from, next));
  };
  const rawName = readString();
  const type = readString();
  if (rawName === undefined || type === undefined) return;

  let name = canonicalName(rawName);
  let decode = decoders.get(type);
  if (decode === undefined) {
    log.undecoded.add(name);
    // The number of items is still useful when the items cannot be read.
    if (type.startsWith("struct:") && type.endsWith("[]")) {
      name += "#bytes";
      decode = byteLength;
    }
  }
  entries.set(id, { name, decode, series: undefined });
}

/** One name can be started more than once, so the series may already exist. */
function seriesFor(log: FieldLog, name: string): Series {
  let series = log.fields.get(name);
  if (series === undefined) {
    series = { t: [], v: [] };
    log.fields.set(name, series);
  }
  return series;
}

/** Little-endian, 1 to 8 bytes. Too wide for bit operators. */
function readUint(bytes: Uint8Array, at: number, length: number): number {
  let value = 0;
  for (let i = length - 1; i >= 0; i--) value = value * 256 + bytes[at + i];
  return value;
}

const byteLength: Decode = (_, __, size) => size;

// Two 32-bit reads avoid creating a BigInt for every record.
const int64 = ({ view }: Cursor, at: number) => view.getInt32(at + 4, true) * 2 ** 32 + view.getUint32(at, true);
const float = ({ view }: Cursor, at: number) => view.getFloat32(at, true);
const double = ({ view }: Cursor, at: number) => view.getFloat64(at, true);
const boolean = ({ bytes }: Cursor, at: number) => bytes[at] !== 0;
const string: Decode = ({ bytes }, at, size) => text.decode(bytes.subarray(at, at + size));

function scalar(width: number, read: (data: Cursor, at: number) => number | boolean): Decode {
  return (data, at, size) => (size === width ? read(data, at) : undefined);
}

function array<T extends number | boolean>(width: number, read: (data: Cursor, at: number) => T): Decode {
  return (data, at, size) => {
    if (size % width !== 0) return undefined;
    const out = new Array<T>(size / width);
    for (let i = 0; i < out.length; i++) out[i] = read(data, at + i * width);
    return out as number[] | boolean[];
  };
}

const stringArray: Decode = ({ bytes, view }, at, size) => {
  if (size < 4) return undefined;
  const end = at + size;
  const count = view.getUint32(at, true);
  const out: string[] = [];
  let next = at + 4;
  for (let i = 0; i < count; i++) {
    if (next + 4 > end) return undefined;
    const from = next + 4;
    next = from + view.getUint32(next, true);
    if (next > end) return undefined;
    out.push(text.decode(bytes.subarray(from, next)));
  }
  return out;
};

const decoders = new Map<string, Decode>([
  ["boolean", scalar(1, boolean)],
  ["int64", scalar(8, int64)],
  ["float", scalar(4, float)],
  ["double", scalar(8, double)],
  ["string", string],
  ["json", string],
  ["boolean[]", array(1, boolean)],
  ["int64[]", array(8, int64)],
  ["float[]", array(4, float)],
  ["double[]", array(8, double)],
  ["string[]", stringArray],
]);

function sortByTime(series: Series) {
  const { t, v } = series;
  const order = t.map((_, i) => i).sort((a, b) => t[a] - t[b]);
  series.t = order.map((i) => t[i]);
  series.v = order.map((i) => v[i]);
}
