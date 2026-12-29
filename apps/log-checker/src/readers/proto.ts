// A protobuf reader by hand: the usual library builds code at run time, which the page's security rules block.
import { addList, type Flat } from "../model.ts";

interface Field {
  name: string;
  number: number;
  repeated: boolean;
  type: number;
  typeName: string;
}

interface Message {
  name: string;
  fields: Field[];
}

/** One field as found in the data. A varint is split in two because 64 bits do not fit a number. */
type Raw = { number: number; wire: number; low: number; high: number; bytes: Uint8Array };

type Scalar = number | boolean | string;

const text = new TextDecoder();
const NONE = new Uint8Array(0);
const CONTROL_DATA = "mrc.proto.ProtobufControlData";
const ROBOT_MODES = ["Unknown", "Autonomous", "Teleoperated", "Utility"];

/** Numbers from FieldDescriptorProto. */
const MESSAGE = 11;
const STRING = 9;
const BYTES = 12;
const REPEATED = 3;

export class ProtoSchemas {
  private messages = new Map<string, Message>();

  /** Takes a serialized FileDescriptorProto. The first definition of a name wins. */
  add(fileDescriptor: Uint8Array): void {
    const parts = [...wireFields(fileDescriptor)];
    const scope = stringOf(parts, 2);
    for (const part of parts) if (part.number === 4) this.addMessage(scope, part.bytes);
  }

  /** `type` is the full message name. Throws if it, or a message inside it, is unknown or broken. */
  decode(type: string, data: Uint8Array): Flat {
    const out: Flat = [];
    this.message(this.find(type, ""), data, "", out);
    return out;
  }

  private addMessage(scope: string, descriptor: Uint8Array) {
    const parts = [...wireFields(descriptor)];
    const name = (scope ? `${scope}.` : "") + stringOf(parts, 1);
    const fields = parts
      .filter((part) => part.number === 2)
      .map((part) => {
        const field = [...wireFields(part.bytes)];
        return {
          name: stringOf(field, 1),
          number: numberOf(field, 3),
          repeated: numberOf(field, 4) === REPEATED,
          type: numberOf(field, 5),
          typeName: stringOf(field, 6),
        };
      });
    if (!this.messages.has(name)) this.messages.set(name, { name, fields });
    for (const part of parts) if (part.number === 3) this.addMessage(name, part.bytes);
  }

  /** A name with a leading dot is complete; others are looked up from the innermost scope outwards. */
  private find(typeName: string, scope: string): Message {
    if (typeName.startsWith(".")) typeName = typeName.slice(1);
    else {
      for (let outer = scope; outer; outer = outer.slice(0, Math.max(outer.lastIndexOf("."), 0))) {
        const found = this.messages.get(`${outer}.${typeName}`);
        if (found) return found;
      }
    }
    const found = this.messages.get(typeName);
    if (!found) throw new Error(`unknown message ${typeName}`);
    return found;
  }

  private message(type: Message, data: Uint8Array, prefix: string, out: Flat) {
    const found = new Map<number, Raw[]>();
    for (const part of wireFields(data)) {
      const same = found.get(part.number);
      if (same) same.push(part);
      else found.set(part.number, [part]);
    }

    for (const field of type.fields) {
      const parts = found.get(field.number) ?? [];
      const path = prefix + field.name;
      if (field.type === MESSAGE) {
        const child = this.find(field.typeName, type.name);
        for (const part of parts) if (part.wire !== 2) throw new Error("wrong wire type");
        if (field.repeated) {
          out.push([`${path}/length`, parts.length]);
          parts.forEach((part, i) => this.message(child, part.bytes, `${path}/${i}/`, out));
        } else if (parts.length > 0) {
          // An absent message is left out, which also ends types that contain themselves.
          this.message(child, parts[parts.length - 1].bytes, `${path}/`, out);
        }
      } else if (field.type !== BYTES) {
        const values: Scalar[] = [];
        for (const part of parts) readScalars(field, part, values);
        if (field.repeated) addList(out, path, values);
        else {
          const value = values.length > 0 ? values[values.length - 1] : defaultOf(field.type);
          if (type.name === CONTROL_DATA && field.name === "ControlWord") addControlWord(out, path, value as number);
          else out.push([path, value]);
        }
      }
    }
  }
}

function addControlWord(out: Flat, path: string, word: number) {
  out.push(
    [`${path}/enabled`, (word & 1) !== 0],
    [`${path}/robotMode`, ROBOT_MODES[(word >> 1) & 3]],
    [`${path}/eStop`, (word & 8) !== 0],
    [`${path}/fmsConnected`, (word & 16) !== 0],
  );
}

const defaultOf = (type: number): Scalar => (type === STRING ? "" : type === 8 ? false : 0);

/** Appends the value, or every value of a packed array. */
function readScalars(field: Field, part: Raw, out: Scalar[]) {
  const wire = wireTypeOf(field.type);
  if (part.wire === wire) {
    out.push(scalar(field.type, part));
  } else if (part.wire === 2 && field.repeated) {
    const at = { next: 0 };
    while (at.next < part.bytes.length) out.push(scalar(field.type, readValue(part.bytes, at, field.number, wire)));
  } else {
    throw new Error("wrong wire type");
  }
}

function wireTypeOf(type: number): number {
  switch (type) {
    case 1: // double
    case 6: // fixed64
    case 16: // sfixed64
      return 1;
    case STRING:
      return 2;
    case 2: // float
    case 7: // fixed32
    case 15: // sfixed32
      return 5;
    default:
      return 0;
  }
}

function scalar(type: number, { low, high, bytes }: Raw): Scalar {
  const view = () => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unsigned = high * 2 ** 32 + low;
  switch (type) {
    case 1:
      return view().getFloat64(0, true);
    case 2:
      return view().getFloat32(0, true);
    case 3: // int64
    case 5: // int32
    case 14: // enum
      return (high | 0) * 2 ** 32 + low;
    case 4: // uint64
    case 13: // uint32
      return unsigned;
    case 6:
      return Number(view().getBigUint64(0, true));
    case 7:
      return view().getUint32(0, true);
    case 8:
      return unsigned !== 0;
    case STRING:
      return text.decode(bytes);
    case 15:
      return view().getInt32(0, true);
    case 16:
      return Number(view().getBigInt64(0, true));
    case 17: // sint32
    case 18: // sint64
      return unsigned % 2 ? -(unsigned + 1) / 2 : unsigned / 2;
    default:
      throw new Error(`unsupported field type ${type}`);
  }
}

function* wireFields(data: Uint8Array): Generator<Raw> {
  const at = { next: 0 };
  while (at.next < data.length) {
    const { low: tag } = readVarint(data, at);
    yield readValue(data, at, tag >>> 3, tag & 7);
  }
}

function readValue(data: Uint8Array, at: { next: number }, number: number, wire: number): Raw {
  let low = 0;
  let high = 0;
  let size = 0;
  if (wire === 0) ({ low, high } = readVarint(data, at));
  else if (wire === 1) size = 8;
  else if (wire === 2) size = readVarint(data, at).low;
  else if (wire === 5) size = 4;
  else throw new Error(`unsupported wire type ${wire}`);

  if (at.next + size > data.length) throw new Error("message is cut off");
  const bytes = size > 0 ? data.subarray(at.next, at.next + size) : NONE;
  at.next += size;
  return { number, wire, low, high, bytes };
}

function readVarint(data: Uint8Array, at: { next: number }): { low: number; high: number } {
  let low = 0;
  let high = 0;
  for (let shift = 0; shift < 70; shift += 7) {
    if (at.next >= data.length) throw new Error("message is cut off");
    const byte = data[at.next++];
    const bits = byte & 127;
    if (shift < 28) low |= bits << shift;
    else if (shift === 28) {
      low |= bits << 28;
      high |= bits >>> 4;
    } else high |= bits << (shift - 32);
    if (byte < 128) return { low: low >>> 0, high: high >>> 0 };
  }
  throw new Error("varint is too long");
}

function stringOf(parts: Raw[], number: number): string {
  const part = parts.find((p) => p.number === number);
  return part ? text.decode(part.bytes) : "";
}

function numberOf(parts: Raw[], number: number): number {
  return parts.find((p) => p.number === number)?.low ?? 0;
}
