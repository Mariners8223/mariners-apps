import { expect, test } from "vitest";
import { spans, partFinder, stretches } from "../src/checks/spans.ts";

const high = (v: number) => v > 0;

test("a period of exactly minSec counts, a shorter one does not", () => {
  // 0.1 + 0.2 style rounding must not lose a period that is exactly long enough.
  const series = { t: [0, 20, 20.5, 30, 30.499], v: [0, 1, 0, 1, 0] };
  expect(spans(series, high, 0.5, [{ start: 10, end: 60 }])).toMatchObject([{ start: 20, end: 20.5 }]);
});

test("intervals that touch give one period, intervals apart give two", () => {
  const series = { t: [0], v: [1] };
  const touching = [{ start: 10, end: 20 }, { start: 20, end: 30 }];
  expect(spans(series, high, 15, touching)).toEqual([{ start: 10, end: 30, min: 1, max: 1 }]);
  expect(spans(series, high, 0, [{ start: 10, end: 20 }, { start: 21, end: 30 }])).toHaveLength(2);
});

test("stretches are about 5 s, fill each period and never reach outside it", () => {
  const at = (start: number, end: number) => ({ start, end });
  expect(stretches([at(10, 25), at(28, 40), at(50, 51)])).toEqual([
    at(10, 15), at(15, 20), at(20, 25), at(28, 34), at(34, 40), at(50, 51),
  ]);
  expect(stretches([])).toEqual([]);
});

test("a time on a shared edge belongs to the part that starts there", () => {
  const parts = [{ start: 10, end: 15 }, { start: 15, end: 20 }, { start: 25, end: 30 }];
  const partAt = partFinder(parts);
  expect([9, 10, 15, 20, 22, 25, 30, 31].map((t) => parts.indexOf(partAt(t)!))).toEqual([-1, 0, 1, 1, -1, 2, 2, -1]);
});
