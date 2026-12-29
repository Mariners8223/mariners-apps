/** Builds small NI Driver Station files in memory. Everything is big-endian. */

export interface NiRecord {
  trip?: number;
  loss?: number;
  /** Battery voltage in 1/256 V. */
  battery?: number;
  cpu?: number;
  mask?: number;
  can?: number;
  /** Power distribution type: 33 is REV, 25 is CTRE. */
  board?: number;
  /** What follows the 4-byte board header. Zeros of the right length if not given. */
  boardData?: number[];
}

export function record(r: NiRecord = {}): number[] {
  const battery = r.battery ?? 12 * 256;
  const board = r.board ?? 0;
  const size = board === 33 ? 33 : board === 25 ? 25 : 0;
  return [
    r.trip ?? 0, r.loss ?? 0, battery >> 8, battery & 0xff, r.cpu ?? 0, r.mask ?? 0xff, r.can ?? 0, 0, 0, 0,
    0, 0, 0, board,
    ...(r.boardData ?? new Array<number>(size).fill(0)),
  ];
}

export function header(unix: number, version = 4): number[] {
  return [...int32(version), ...lvTime(unix)];
}

export function dslog(unix: number, ...records: number[][]): Uint8Array {
  return Uint8Array.from([...header(unix), ...records.flat()]);
}

export function event(unix: number, text: string): number[] {
  const bytes = new TextEncoder().encode(text);
  return [...lvTime(unix), ...int32(bytes.length), ...bytes];
}

export function dsevents(unix: number, ...events: number[][]): Uint8Array {
  return Uint8Array.from([...header(unix), ...events.flat()]);
}

export function int32(value: number): number[] {
  const out = new DataView(new ArrayBuffer(4));
  out.setInt32(0, value);
  return [...new Uint8Array(out.buffer)];
}

export function lvTime(unix: number): number[] {
  const out = new DataView(new ArrayBuffer(16));
  const whole = Math.floor(unix);
  out.setBigInt64(0, BigInt(whole + 2082844800));
  out.setBigUint64(8, BigInt(Math.round((unix - whole) * 2 ** 32)) << 32n);
  return [...new Uint8Array(out.buffer)];
}
