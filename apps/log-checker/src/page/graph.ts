import type { Evidence } from "../checks/types.ts";
import { valueAt } from "../model.ts";
import type { ReportItem } from "../report.ts";
import { el } from "./element.ts";

const HEIGHT = 170;
const TOP = 18;
const BOTTOM = 24;
const RIGHT = 10;
/** Roughly the width of one digit in the graph's text size. */
const CHAR = 7;
/** The colours are told apart by everyone only up to this many lines in one graph. */
const MAX_LINES = 3;
const CLOCK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];

/** One graph for each unit: two scales in one graph would suggest a link that is not there. */
export function graphs(item: ReportItem): HTMLElement[] {
  const units = [...new Set(item.evidence.map(({ unit }) => unit))];
  return units.flatMap((wanted) => {
    const all = item.evidence.filter(({ unit }) => unit === wanted);
    const out: HTMLElement[] = [];
    for (let i = 0; i < all.length; i += MAX_LINES) out.push(graph(item, all.slice(i, i + MAX_LINES)));
    return out;
  });
}

function graph(item: ReportItem, evidence: Evidence[]): HTMLElement {
  const { at } = item;
  const values = evidence.map(() => el("strong", {}));
  const now = el("span", { className: "now" });
  const key = el(
    "div",
    { className: "key" },
    ...evidence.map(({ label }, i) =>
      el(
        "span",
        {},
        evidence.length > 1 && el("span", { className: `swatch series-${i + 1}` }),
        `${label} `,
        values[i],
      ),
    ),
    now,
  );
  if (evidence.every(({ series }) => series.t.length === 0)) {
    return el("figure", {}, key, el("p", { className: "label" }, "The log has no values around this moment."));
  }

  const plot = el("div", { className: "plot" });
  const read = (t: number | null) => {
    evidence.forEach((line, i) => (values[i].textContent = t === null ? "" : valueText(valueAt(line.series, t), line)));
    now.textContent = t === null ? "" : `at ${timeText(t, item)}`;
  };
  // Drawn at its real size, so that the text stays readable on a phone.
  let drawn = 0;
  new ResizeObserver(() => {
    const width = plot.clientWidth;
    if (width === 0 || width === drawn) return;
    drawn = width;
    plot.replaceChildren(draw(item, evidence, width, read));
  }).observe(plot);

  const notes = [
    at === null ? "Time since the log started." : `Seconds before and after it started (${item.when}).`,
    at !== null && "Shaded: when it happened.",
    evidence.some(({ limit }) => limit !== undefined) && "Dashed line: the limit.",
    "Point at the graph to read a value.",
  ].filter((note) => note !== false);
  return el("figure", {}, key, plot, el("figcaption", {}, notes.join(" ")), numbers(item, evidence));
}

function draw(item: ReportItem, evidence: Evidence[], width: number, read: (t: number | null) => void): SVGElement {
  const { at, shown } = item;
  const { low, high, ticks } = scale(evidence);
  const names = ticks.map((tick) => valueText(tick, evidence[0]));
  const left = Math.max(...names.map(({ length }) => length)) * CHAR + 10;
  const x = (t: number) => left + ((t - shown.start) / (shown.end - shown.start || 1)) * (width - left - RIGHT);
  const y = (v: number) => TOP + ((high - v) / (high - low)) * (HEIGHT - TOP - BOTTOM);
  const bottom = y(low);

  const root = svg("svg", { width, height: HEIGHT, role: "img", "aria-label": describe(evidence) });
  if (at !== null) {
    // A single moment has no width, so it gets just enough to be seen.
    const wide = Math.max(x(at.end) - x(at.start), 3);
    root.append(svg("rect", { class: "period", x: x(at.start), y: TOP, width: wide, height: bottom - TOP }));
  }
  ticks.forEach((tick, i) => {
    root.append(
      svg("line", { class: "grid", x1: left, x2: width - RIGHT, y1: y(tick), y2: y(tick) }),
      svg("text", { x: left - 6, y: y(tick) + 4, "text-anchor": "end" }, names[i]),
    );
  });
  for (const { t, text } of timeTicks(item, width - left - RIGHT)) {
    root.append(svg("text", { x: x(t), y: HEIGHT - 6, "text-anchor": "middle" }, text));
  }

  // One line per limit, also when several values share it.
  for (const limit of new Set(evidence.flatMap(({ limit }) => limit ?? []))) {
    root.append(svg("line", { class: "limit", x1: left, x2: width - RIGHT, y1: y(limit), y2: y(limit) }));
  }
  evidence.forEach(({ series: { t, v } }, i) => {
    if (t.length === 0) return;
    // A value holds until the next one is written, so the line goes level and then straight up or down.
    let path = `M${fixed(x(Math.max(t[0], shown.start)))},${fixed(y(v[0]))}`;
    for (let n = 1; n < t.length; n++) path += `H${fixed(x(clamp(t[n], shown)))}V${fixed(y(v[n]))}`;
    path += `H${fixed(x(shown.end))}`;
    root.append(svg("path", { class: `line series-${i + 1}`, d: path }));
  });
  // Above the lines, or a busy value would cover it.
  for (const limit of new Set(evidence.flatMap(({ limit }) => limit ?? []))) {
    const text = `limit ${valueText(limit, evidence[0])}`;
    root.append(svg("text", { class: "limit-name", x: width - RIGHT, y: y(limit) - 5, "text-anchor": "end" }, text));
  }

  const cross = svg("line", { class: "cross", y1: TOP, y2: bottom });
  const dots = evidence.map((_, i) => svg("circle", { class: `dot series-${i + 1}`, r: 4 }));
  const pointer = svg("g", { visibility: "hidden" }, cross, ...dots);
  root.append(pointer);
  const move = (event: PointerEvent) => {
    const share = (event.clientX - root.getBoundingClientRect().left - left) / (width - left - RIGHT);
    const t = shown.start + Math.min(1, Math.max(0, share)) * (shown.end - shown.start);
    cross.setAttribute("x1", String(x(t)));
    cross.setAttribute("x2", String(x(t)));
    dots.forEach((dot, i) => {
      const value = valueAt(evidence[i].series, t);
      dot.setAttribute("visibility", value === undefined ? "hidden" : "inherit");
      dot.setAttribute("cx", String(x(t)));
      if (value !== undefined) dot.setAttribute("cy", String(y(value)));
    });
    pointer.setAttribute("visibility", "visible");
    read(t);
  };
  root.addEventListener("pointermove", move);
  root.addEventListener("pointerdown", move);
  root.addEventListener("pointerleave", () => {
    pointer.setAttribute("visibility", "hidden");
    read(null);
  });
  return root;
}

/** The same values as text, for whoever cannot use the graph. Filled when opened. */
function numbers(item: ReportItem, evidence: Evidence[]): HTMLElement {
  const out = el("details", { className: "numbers" }, el("summary", {}, "Show the numbers"));
  const fill = () => {
    const times = [...new Set(evidence.flatMap(({ series }) => series.t))].sort((a, b) => a - b);
    const cell = (text: string) => el("td", {}, text);
    const head = el("tr", {}, ...["Time", ...evidence.map(({ label }) => label)].map((text) => el("th", { scope: "col" }, text)));
    const rows = times.map((t) =>
      el(
        "tr",
        {},
        cell(timeText(t, item)),
        ...evidence.map((line) => cell(valueText(valueAt(line.series, t), line))),
      ),
    );
    const limits = evidence.map(({ limit }) => limit);
    if (limits.some((limit) => limit !== undefined)) {
      rows.unshift(el("tr", {}, cell("Limit"), ...evidence.map((line) => cell(valueText(line.limit, line)))));
    }
    const table = el("table", {}, el("thead", {}, head), el("tbody", {}, ...rows));
    out.append(el("div", { className: "scroll", tabIndex: 0, role: "region", ariaLabel: "The numbers" }, table));
  };
  out.addEventListener("toggle", fill, { once: true });
  return out;
}

function describe(evidence: Evidence[]): string {
  return evidence
    .flatMap((line) => {
      const { label, series, limit } = line;
      if (series.v.length === 0) return [];
      const between = `from ${valueText(Math.min(...series.v), line)} to ${valueText(Math.max(...series.v), line)}`;
      return `${label}: ${between}${limit === undefined ? "" : `, limit ${valueText(limit, line)}`}`;
    })
    .join(". ");
}

function scale(evidence: Evidence[]): { low: number; high: number; ticks: number[] } {
  if (evidence.every(({ yesNo }) => yesNo)) return { low: -0.1, high: 1.1, ticks: [0, 1] };
  const all = evidence.flatMap(({ series, limit }) => [...series.v, ...(limit === undefined ? [] : [limit])]);
  let low = Math.min(...all);
  let high = Math.max(...all);
  // Zero is worth showing unless that would flatten the line.
  if (low > 0 && low < high * 0.5) low = 0;
  if (low === high) {
    low -= 1;
    high += 1;
  }
  const step = roundStep((high - low) / 3);
  low = Math.floor(low / step + 1e-9) * step;
  high = Math.ceil(high / step - 1e-9) * step;
  return { low, high, ticks: steps(low, high, step) };
}

function timeTicks(item: ReportItem, width: number): { t: number; text: string }[] {
  const { at, shown } = item;
  const from = at === null ? shown.start : at.start;
  const most = Math.max(2, Math.floor(width / 70));
  const raw = (shown.end - shown.start) / most;
  const step = at === null ? (CLOCK_STEPS.find((s) => s >= raw) ?? roundStep(raw)) : roundStep(raw);
  return steps(shown.start - from, shown.end - from, step).map((sec) => ({
    t: from + sec,
    text: at === null ? clock(sec) : `${short(sec, 2)} s`,
  }));
}

/** 1, 2 or 5 times a power of ten: the next one up. */
function roundStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((n) => n * power).find((step) => step >= raw * (1 - 1e-9))!;
}

/** All multiples of step inside from..to. */
function steps(from: number, to: number, step: number): number[] {
  const first = Math.ceil(from / step - 1e-9);
  const last = Math.floor(to / step + 1e-9);
  // Adding 0 turns -0 into 0.
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)) + 0);
}

function timeText(t: number, { at, shown }: ReportItem): string {
  return at === null ? clock(t - shown.start) : `${(t - at.start).toFixed(2)} s`;
}

function clock(sec: number): string {
  const whole = Math.floor(sec + 1e-6);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function valueText(value: number | undefined, { unit, yesNo }: Evidence): string {
  if (value === undefined) return "";
  if (yesNo) return value === 1 ? "yes" : "no";
  const text = short(value, Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 15 ? 1 : 2);
  return unit === "" ? text : unit === "%" ? `${text}%` : `${text} ${unit}`;
}

/** Without zeros at the end. */
function short(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)) + 0);
}

function clamp(t: number, { start, end }: { start: number; end: number }): number {
  return Math.min(end, Math.max(start, t));
}

function fixed(n: number): string {
  return String(Number(n.toFixed(1)));
}

function svg(tag: string, attributes: Record<string, string | number>, ...children: (Node | string)[]): SVGElement {
  const out = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) out.setAttribute(name, String(value));
  out.append(...children);
  return out;
}
