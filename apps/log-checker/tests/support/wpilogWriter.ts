import type { Value } from "../../src/model.ts";

const encoder = new TextEncoder();

/** Builds small WPILOG files in memory, laid out the way WPILib writes them. */
export class WpilogWriter {
  private parts: Uint8Array[] = [];
  private entries = new Map<string, { id: number; type: string }>();
  private nextId = 1;
  private extraHeader: string;

  constructor(extraHeader = "") {
    this.extraHeader = extraHeader;
  }

  /** A Uint8Array value is written as is, whatever the type says. */
  put(name: string, type: string, tSec: number, value: Value | Uint8Array): this {
    const time = Math.round(tSec * 1e6);
    let entry = this.entries.get(name);
    if (entry === undefined || entry.type !== type) {
      if (entry !== undefined) this.record(0, time, concat([u8(1), u32(entry.id)]));
      entry = { id: this.nextId++, type };
      this.entries.set(name, entry);
      this.record(0, time, concat([u8(0), u32(entry.id), str(name), str(type), str("")]));
    }
    this.record(entry.id, time, value instanceof Uint8Array ? value : encode(type, value));
    return this;
  }

  /** Finishes a name's entry but remembers its id, so a later put writes data for a finished entry. */
  finish(name: string, tSec: number): this {
    return this.control(1, name, tSec, new Uint8Array(0));
  }

  metadata(name: string, tSec: number, text: string): this {
    return this.control(2, name, tSec, str(text));
  }

  build(): Uint8Array {
    const header = concat([encoder.encode("WPILOG"), u8(0), u8(1), str(this.extraHeader)]);
    return concat([header, ...this.parts]);
  }

  private control(kind: number, name: string, tSec: number, rest: Uint8Array): this {
    const entry = this.entries.get(name);
    if (entry === undefined) throw new Error(`${name} has not been written`);
    this.record(0, Math.round(tSec * 1e6), concat([u8(kind), u32(entry.id), rest]));
    return this;
  }

  private record(id: number, time: number, data: Uint8Array) {
    const idBytes = shortest(id);
    const sizeBytes = shortest(data.length);
    const timeBytes = shortest(time);
    const bitfield = (idBytes.length - 1) | ((sizeBytes.length - 1) << 2) | ((timeBytes.length - 1) << 4);
    this.parts.push(concat([u8(bitfield), idBytes, sizeBytes, timeBytes, data]));
  }
}

function encode(type: string, value: Value): Uint8Array {
  if (type.endsWith("[]")) {
    const items = value as (number | boolean | string)[];
    const element = type.slice(0, -2);
    const encoded = items.map((item) => (element === "string" ? str(item as string) : encode(element, item)));
    return concat(element === "string" ? [u32(items.length), ...encoded] : encoded);
  }
  switch (type) {
    case "boolean":
      return u8(value ? 1 : 0);
    case "int64":
      return view(8, (v) => v.setBigInt64(0, BigInt(value as number), true));
    case "float":
      return view(4, (v) => v.setFloat32(0, value as number, true));
    case "double":
      return view(8, (v) => v.setFloat64(0, value as number, true));
    case "string":
    case "json":
      return encoder.encode(value as string);
    default:
      throw new Error(`cannot encode ${type}; pass a Uint8Array`);
  }
}

function view(length: number, write: (v: DataView) => void): Uint8Array {
  const bytes = new Uint8Array(length);
  write(new DataView(bytes.buffer));
  return bytes;
}

const u8 = (n: number) => Uint8Array.of(n);
const u32 = (n: number) => view(4, (v) => v.setUint32(0, n, true));

function str(text: string): Uint8Array {
  const bytes = encoder.encode(text);
  return concat([u32(bytes.length), bytes]);
}

/** Little-endian, without leading zero bytes. */
function shortest(n: number): Uint8Array {
  const bytes = [n % 256];
  for (let rest = Math.floor(n / 256); rest > 0; rest = Math.floor(rest / 256)) bytes.push(rest % 256);
  return Uint8Array.from(bytes);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
