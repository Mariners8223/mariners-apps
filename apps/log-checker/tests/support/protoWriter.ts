/** Builds protobuf messages and file descriptors for tests. */

const encoder = new TextEncoder();

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A varint without a field number, as used inside packed arrays. */
export function raw(n: number): Uint8Array {
  let rest = BigInt.asUintN(64, BigInt(n));
  const out: number[] = [];
  do {
    out.push(Number(rest & 127n) | (rest > 127n ? 128 : 0));
    rest >>= 7n;
  } while (rest > 0n);
  return Uint8Array.from(out);
}

const tag = (number: number, wire: number) => raw(number * 8 + wire);

function fixed(length: number, write: (v: DataView) => void): Uint8Array {
  const out = new Uint8Array(length);
  write(new DataView(out.buffer));
  return out;
}

export const varint = (number: number, n: number) => concat(tag(number, 0), raw(n));
export const double = (number: number, n: number) => concat(tag(number, 1), doubles(n));
export const bytes = (number: number, data: Uint8Array) => concat(tag(number, 2), raw(data.length), data);
export const string = (number: number, text: string) => bytes(number, encoder.encode(text));
export const float = (number: number, n: number) => concat(tag(number, 5), fixed(4, (v) => v.setFloat32(0, n, true)));
export const fixed32 = (number: number, n: number) => concat(tag(number, 5), fixed(4, (v) => v.setInt32(0, n, true)));
export const doubles = (...n: number[]) =>
  fixed(8 * n.length, (v) => n.forEach((x, i) => v.setFloat64(8 * i, x, true)));

/** FieldDescriptorProto.Type numbers. */
const types: Record<string, number> = {
  double: 1,
  float: 2,
  int64: 3,
  int32: 5,
  bool: 8,
  string: 9,
  bytes: 12,
  uint32: 13,
  enum: 14,
  sfixed32: 15,
  sint32: 17,
};

/** A type starting with "." names a message. */
export function field(name: string, number: number, type: string, repeated = false): Uint8Array {
  return concat(
    string(1, name),
    varint(3, number),
    varint(4, repeated ? 3 : 1),
    type.startsWith(".") ? concat(varint(5, 11), string(6, type)) : varint(5, types[type]),
  );
}

export function message(name: string, fields: Uint8Array[], nested: Uint8Array[] = []): Uint8Array {
  return concat(string(1, name), ...fields.map((f) => bytes(2, f)), ...nested.map((n) => bytes(3, n)));
}

export function file(name: string, packageName: string, messages: Uint8Array[]): Uint8Array {
  return concat(string(1, name), string(2, packageName), ...messages.map((m) => bytes(4, m)), string(12, "proto3"));
}
