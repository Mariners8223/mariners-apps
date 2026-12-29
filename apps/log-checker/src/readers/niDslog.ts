// Ported from AdvantageScope's DSLogReader.ts and DSUtil.ts.
// Copyright (c) 2021-2026 Littleton Robotics. BSD license, see THIRD-PARTY.md.

import type { FieldLog, Series, Value } from "../model.ts";

export const HEADER_SIZE = 20;
const PERIOD_SECS = 0.02;
/** A record before its power distribution data: 10 bytes of status, 4 naming the board. */
const RECORD_SIZE = 14;
const REV = 33;
const CTRE = 25;
/** Bytes that follow the board name. */
const BOARD_SIZE: Record<number, number> = { [REV]: 33, [CTRE]: 25 };
/** 1904-01-01 UTC to 1970-01-01 UTC. */
const LABVIEW_TO_UNIX = 2082844800;

/** A LabVIEW timestamp (int64 seconds, uint64 fraction) as unix seconds. */
export function lvTime(view: DataView, at: number): number {
  return Number(view.getBigInt64(at)) - LABVIEW_TO_UNIX + Number(view.getBigUint64(at + 8)) / 2 ** 64;
}

/** Checks the header that .dslog and .dsevents share, and gives a view of the file. */
export function openNiFile(data: Uint8Array): DataView {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 4 || view.getInt32(0) !== 4) throw new Error("unsupported Driver Station log version");
  if (data.length < HEADER_SIZE) throw new Error("Driver Station log is too short");
  return view;
}

export function readDslog(data: Uint8Array): { log: FieldLog; startUnix: number } {
  const view = openNiFile(data);
  const log: FieldLog = { fields: new Map(), start: 0, end: 0, truncated: false, undecoded: new Set() };
  const series = (name: string): Series => {
    const made: Series = { t: [], v: [] };
    log.fields.set(`DSLog/${name}`, made);
    return made;
  };
  const tripTime = series("TripTimeMS");
  const packetLoss = series("PacketLoss");
  const battery = series("BatteryVoltage");
  const cpu = series("CPUUtilization");
  const can = series("CANUtilization");
  const brownout = series("Brownout");
  const enabled = series("Enabled");
  const teleop = series("Teleop");
  const currents = series("Currents");

  let volts: number | undefined;
  let at = HEADER_SIZE;
  for (let count = 0; at < data.length; count++) {
    const board = at + RECORD_SIZE <= data.length ? data[at + 13] : 0;
    const next = at + RECORD_SIZE + (BOARD_SIZE[board] ?? 0);
    if (next > data.length) {
      log.truncated = true;
      break;
    }
    // Multiplied, not summed, so that rounding errors do not pile up.
    const time = count * PERIOD_SECS;
    const put = (to: Series, value: Value) => {
      to.t.push(time);
      to.v.push(value);
    };

    put(tripTime, data[at] * 0.5);
    put(packetLoss, Math.min(Math.max((view.getInt8(at + 1) * 4) / 100, 0), 1));
    // The voltage sometimes spikes at the end of a log. Keep the last good one.
    const reading = view.getUint16(at + 2) / 256;
    if (reading <= 20) volts = reading;
    if (volts !== undefined) put(battery, volts);
    put(cpu, data[at + 4] * 0.5);
    // The status bits are active-low.
    const mask = data[at + 5];
    put(brownout, (mask & (1 << 7)) === 0);
    put(enabled, (mask & (1 << 3)) !== 0);
    put(teleop, (mask & (1 << 5)) === 0);
    put(can, data[at + 6] * 0.5);
    put(currents, readCurrents(data, board, at + RECORD_SIZE));

    log.end = time;
    at = next;
  }
  return { log, startUnix: lvTime(view, 4) };
}

/** Amps per channel. Both boards start with their CAN id, which is skipped. */
function readCurrents(data: Uint8Array, board: number, at: number): number[] {
  const out: number[] = [];
  const packed = at + 1;
  if (board === REV) {
    // 20 channels of 10 bits, three to each 32-bit word, then 4 small channels of one byte.
    for (let i = 0; i < 20; i++) {
      out.push(readBits(data, packed, Math.floor(i / 3) * 32 + (i % 3) * 10, 10) / 8);
    }
    for (let i = 0; i < 4; i++) out.push(data[packed + 27 + i] / 16);
  } else if (board === CTRE) {
    // 16 channels, six to each 64-bit word. AdvantageScope reads 8 of the 10 bits, so values
    // above 31.9 A may be wrong. Confirm with a real PDP log before using them in a check.
    for (let i = 0; i < 16; i++) {
      out.push(readBits(data, packed, Math.floor(i / 6) * 64 + (i % 6) * 10, 8) / 8);
    }
  }
  return out;
}

/** Bits are numbered from the lowest bit of the byte at `from`. */
function readBits(data: Uint8Array, from: number, bit: number, width: number): number {
  let value = 0;
  for (let i = 0; i < width; i++) {
    value |= ((data[from + ((bit + i) >> 3)] >> ((bit + i) & 7)) & 1) << i;
  }
  return value;
}
