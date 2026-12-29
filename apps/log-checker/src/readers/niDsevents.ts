// Ported from AdvantageScope's DSEventsReader.ts.
// Copyright (c) 2021-2026 Littleton Robotics. BSD license, see THIRD-PARTY.md.

import { HEADER_SIZE, lvTime, openNiFile } from "./niDslog.ts";

const text = new TextDecoder();

/** Tags whose value is noise. Each runs up to the next "<", or to the end of the text. */
const DROPPED = /<(TagVersion|time|count|flags|Code|location|stack)>[^<]*/g;

/** `t` is unix seconds. Stops quietly at the first incomplete event. */
export function readDsevents(data: Uint8Array): { t: number; text: string }[] {
  const view = openNiFile(data);
  const events: { t: number; text: string }[] = [];
  let at = HEADER_SIZE;
  // Each event is a 16-byte time, a 4-byte length and that much text.
  while (at + 20 <= data.length) {
    const length = view.getInt32(at + 16);
    const next = at + 20 + length;
    if (length < 0 || next > data.length) break;
    const message = text
      .decode(data.subarray(at + 20, next))
      .replace(DROPPED, "")
      .replaceAll("<message> ", "")
      .replaceAll("<details> ", "")
      .trim();
    events.push({ t: lvTime(view, at), text: message });
    at = next;
  }
  return events;
}
