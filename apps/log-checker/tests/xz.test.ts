import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { unpackXz } from "../src/readers/xz.ts";

// Made with: seq 1 40000 | xz > tests/fixtures/count.xz
const packed = new Uint8Array(readFileSync(new URL("fixtures/count.xz", import.meta.url)));
const original = Array.from({ length: 40000 }, (_, i) => `${i + 1}\n`).join("");
const text = (data: Uint8Array) => new TextDecoder().decode(data);

test("unpacks xz", async () => {
  const { data, truncated } = await unpackXz(packed);
  expect(truncated).toBe(false);
  expect(text(data)).toBe(original);
});

test("a cut-off xz file gives the readable part", async () => {
  const { data, truncated } = await unpackXz(packed.subarray(0, packed.length >> 1));
  expect(truncated).toBe(true);
  expect(data.length).toBeGreaterThan(0);
  expect(data.length).toBeLessThan(original.length);
  expect(original.startsWith(text(data))).toBe(true);
});

test("a file cut just before its end is still marked", async () => {
  expect((await unpackXz(packed.subarray(0, packed.length - 1))).truncated).toBe(true);
});

test("nothing readable gives no data", async () => {
  for (const bad of [new Uint8Array(0), packed.subarray(0, 5), new TextEncoder().encode("not compressed at all")]) {
    expect(await unpackXz(bad)).toEqual({ data: new Uint8Array(0), truncated: true });
  }
});

test("files can be unpacked one after another and together", async () => {
  await unpackXz(packed.subarray(0, 100));
  const both = await Promise.all([unpackXz(packed), unpackXz(packed)]);
  for (const { data } of both) expect(data.length).toBe(original.length);
});
