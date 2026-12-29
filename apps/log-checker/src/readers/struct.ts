// WPILib structs: https://github.com/wpilibsuite/allwpilib/blob/main/wpiutil/doc/struct.adoc
import { addList, type Flat } from "../model.ts";

interface Type {
  bytes: number;
  read: (view: DataView, at: number) => number | boolean;
}

interface Part {
  name: string;
  type: Type | Layout | "char";
  /** Position from the start of the struct. */
  bit: number;
  /** Array length, if it is an array. */
  count: number | undefined;
  /** Bit field width, if it is one. */
  width: number | undefined;
  labels: Map<number, string>;
}

interface Layout {
  size: number;
  parts: Part[];
}

const type = (bytes: number, read: Type["read"]): Type => ({ bytes, read });
const float = type(4, (v, at) => v.getFloat32(at, true));
const double = type(8, (v, at) => v.getFloat64(at, true));
const types = new Map<string, Type>([
  ["bool", type(1, (v, at) => v.getUint8(at) !== 0)],
  ["int8", type(1, (v, at) => v.getInt8(at))],
  ["int16", type(2, (v, at) => v.getInt16(at, true))],
  ["int32", type(4, (v, at) => v.getInt32(at, true))],
  ["int64", type(8, (v, at) => Number(v.getBigInt64(at, true)))],
  ["uint8", type(1, (v, at) => v.getUint8(at))],
  ["uint16", type(2, (v, at) => v.getUint16(at, true))],
  ["uint32", type(4, (v, at) => v.getUint32(at, true))],
  ["uint64", type(8, (v, at) => Number(v.getBigUint64(at, true)))],
  ["float", float],
  ["float32", float],
  ["double", double],
  ["float64", double],
]);

/** e.g. `enum {a=1} int8 mode`, `double v[4]`, `bool fault:1` */
const DECLARATION = /^(?:enum\b\s*)?(?:\{([^}]*)\}\s*)?(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\]|:\s*(\d+))?$/;

const text = new TextDecoder();

export class StructSchemas {
  private schemas = new Map<string, string>();
  private layouts = new Map<string, Layout>();

  /** The first definition of a name wins. Nested structs may be added later. */
  add(name: string, schema: string): void {
    if (!this.schemas.has(name)) this.schemas.set(name, schema);
  }

  /** Throws if the struct, or one inside it, is unknown or the data is the wrong size. */
  decode(name: string, data: Uint8Array): Flat {
    const layout = this.layout(name, new Set());
    if (data.length !== layout.size) throw new Error(`${name} has the wrong size`);
    const out: Flat = [];
    read(layout, data, 0, "", out);
    return out;
  }

  private layout(name: string, parents: Set<string>): Layout {
    const known = this.layouts.get(name);
    if (known) return known;
    const schema = this.schemas.get(name);
    if (schema === undefined || parents.has(name)) throw new Error(`cannot read struct ${name}`);
    parents.add(name);

    const parts: Part[] = [];
    let bit = 0;
    // The storage unit that bit fields are currently being packed into.
    let unit = 0;
    let used = 0;
    for (const declaration of schema.split(";")) {
      if (declaration.trim() === "") continue;
      const match = DECLARATION.exec(declaration.trim());
      if (!match) throw new Error(`bad declaration in struct ${name}`);
      const [, labels, typeName, field, countText, widthText] = match;
      const count = countText === undefined ? undefined : Number(countText);
      const width = widthText === undefined ? undefined : Number(widthText);
      const primitive = typeName === "char" ? "char" : types.get(typeName);
      const part = { name: field, count, width, labels: parseLabels(labels) };

      if (width !== undefined) {
        const whole = typeof primitive === "object" && primitive !== float && primitive !== double;
        const bits = whole ? primitive.bytes * 8 : 0;
        if (width < 1 || width > (typeName === "bool" ? 1 : bits)) throw new Error(`bad bit field in struct ${name}`);
        // A bool fits any unit; other types need one of their own size.
        if (unit === 0 || (typeName !== "bool" && unit !== bits) || used + width > unit) {
          bit += unit - used;
          unit = bits;
          used = 0;
        }
        parts.push({ ...part, type: primitive as Type, bit });
        bit += width;
        used += width;
      } else {
        bit += unit - used;
        unit = used = 0;
        const fieldType = primitive ?? this.layout(typeName, parents);
        parts.push({ ...part, type: fieldType, bit });
        bit += 8 * sizeOf(fieldType) * (count ?? 1);
      }
    }
    bit += unit - used;
    parents.delete(name);

    const layout = { size: bit / 8, parts };
    this.layouts.set(name, layout);
    return layout;
  }
}

function sizeOf(type: Part["type"]): number {
  return type === "char" ? 1 : "parts" in type ? type.size : type.bytes;
}

function parseLabels(list: string | undefined): Map<number, string> {
  const labels = new Map<number, string>();
  for (const pair of list?.split(",") ?? []) {
    const [label, value] = pair.split("=");
    if (value !== undefined) labels.set(Number(value), label.trim());
  }
  return labels;
}

function read(layout: Layout, data: Uint8Array, start: number, prefix: string, out: Flat) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (const part of layout.parts) {
    const path = prefix + part.name;
    const { type, count, width, labels } = part;
    const at = start + Math.floor(part.bit / 8);

    if (type === "char") {
      // Unused space at the end is filled with zeros.
      out.push([path, text.decode(data.subarray(at, at + (count ?? 1))).replace(/\0+$/, "")]);
    } else if ("parts" in type) {
      if (count === undefined) read(type, data, at, `${path}/`, out);
      else {
        out.push([`${path}/length`, count]);
        for (let i = 0; i < count; i++) read(type, data, at + i * type.size, `${path}/${i}/`, out);
      }
    } else {
      const value = (from: DataView, offset: number) => {
        const raw = type.read(from, offset);
        return labels.get(raw as number) ?? raw;
      };
      if (width !== undefined) out.push([path, value(bitsOf(data, start * 8 + part.bit, width), 0)]);
      else if (count === undefined) out.push([path, value(view, at)]);
      else addList(out, path, Array.from({ length: count }, (_, i) => value(view, at + i * type.bytes)));
    }
  }
}

/** Copies a bit field to the bottom of an empty 8 bytes, where the normal readers can take it. */
function bitsOf(data: Uint8Array, from: number, width: number): DataView {
  const out = new Uint8Array(8);
  for (let i = 0; i < width; i++) {
    const bit = from + i;
    if (data[bit >> 3] & (1 << (bit & 7))) out[i >> 3] |= 1 << (i & 7);
  }
  return new DataView(out.buffer);
}
