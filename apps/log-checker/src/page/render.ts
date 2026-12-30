import type { Group, Severity } from "../checks/types.ts";
import type { Report, ReportItem } from "../report.ts";
import type { FileStatus } from "../run/load.ts";
import { el } from "./element.ts";
import { graphs } from "./graph.ts";

export const SEVERITIES: Record<Severity, { name: string; count: (n: number) => string }> = {
  serious: { name: "Serious", count: (n) => `${n} serious` },
  warning: { name: "Warning", count: (n) => `${n} ${n === 1 ? "warning" : "warnings"}` },
  note: { name: "Note", count: (n) => `${n} ${n === 1 ? "note" : "notes"}` },
};
export const GROUPS: Record<Group, string> = {
  can: "CAN",
  vision: "Vision",
  power: "Power",
  connection: "Connection",
  code: "Code",
  drive: "Drive",
};
export const LOG_NAMES = { robot: "Robot log", ds: "Driver Station log" };
export const NOTE_HELP =
  "A note is something small, like an alert that was gone before the robot was first enabled. It is often normal.";
/** A longer line than this goes in the opened item, not in the list. */
const SHORT_CHARS = 120;

const severities = Object.keys(SEVERITIES) as Severity[];
const groups = Object.keys(GROUPS) as Group[];
/** What the filters hide. Kept when more files are added. */
const off = new Set<Severity | Group>();

export function resetFilters() {
  off.clear();
}

export function countsText({ items }: Report): string {
  const [first, second, third] = severities.map((severity) => SEVERITIES[severity].count(countOf(items, { severity })));
  return `${first}, ${second} and ${third}`;
}

export function renderFiles(list: HTMLElement, files: FileStatus[]) {
  list.replaceChildren(
    ...files.map(({ name, ok, message, kind }) =>
      el(
        "li",
        { className: ok ? "" : "bad" },
        el("span", { className: "kind" }, kind === undefined ? "Unknown file" : LOG_NAMES[kind]),
        el("span", { className: "name" }, name),
        el("span", { className: "message" }, message),
      ),
    ),
  );
}

export function renderProblem(box: HTMLElement, names: string[], error: string, hasOlder: boolean) {
  box.replaceChildren(
    el("p", {}, el("strong", {}, `Something went wrong while checking ${names.join(" and ")}.`)),
    el(
      "p",
      {},
      "The log may be too big for this computer's memory. Close other programs or tabs and try again. ",
      hasOlder && "What you see below is from the files you added before. ",
      "If it keeps happening, show this to whoever looks after this page:",
    ),
    el("pre", { tabIndex: 0 }, error),
  );
  box.hidden = false;
}

/** Null when there was no log to check. */
export function renderReport(root: HTMLElement, report: Report | null) {
  root.hidden = false;
  if (report === null) {
    root.replaceChildren(el("p", { className: "message-box" }, "None of these files could be read, so nothing was checked."));
    return;
  }

  const { items, messages } = report;
  root.replaceChildren(
    ...messages.map((message) => el("p", { className: "message-box" }, message)),
    counts(report),
    ...(items.some(({ severity }) => severity === "note") ? [el("p", { className: "label" }, NOTE_HELP)] : []),
    ...(items.length > 0 ? list(report) : [nothingOdd()]),
    couldNotCheck(report),
  );
}

function countOf(items: ReportItem[], want: Partial<Pick<ReportItem, "severity" | "group">>): number {
  return items.filter(
    ({ severity, group }) => severity === (want.severity ?? severity) && group === (want.group ?? group),
  ).length;
}

/** Always the whole report, whatever the filters hide. */
function counts({ items, skipped }: Report): HTMLElement {
  const n = skipped.length;
  const more = el("a", { href: "#skipped" }, `${n} ${n === 1 ? "thing" : "things"} could not be checked`);
  more.addEventListener("click", (event) => {
    event.preventDefault();
    const target = document.getElementById("skipped")!;
    target.scrollIntoView();
    target.focus({ preventScroll: true });
  });
  return el(
    "div",
    { id: "counts" },
    ...severities.map((severity) => {
      const found = countOf(items, { severity });
      return el("span", { className: `count ${found > 0 ? severity : "none"}` }, SEVERITIES[severity].count(found));
    }),
    more,
  );
}

function nothingOdd(): HTMLElement {
  return el(
    "div",
    { className: "nothing" },
    el("h2", {}, "Nothing odd found in what could be checked"),
    el("p", {}, "This does not mean the robot is healthy. The list below shows what this page could not check."),
  );
}

function list(report: Report): HTMLElement[] {
  const { items } = report;
  const rows = items.map((item) => row(item, report));
  const boxes = new Map<Severity | Group, HTMLInputElement>();
  const shown = el("p", { id: "shown" });
  const showAll = el("button", { type: "button" }, "Show all");

  const update = () => {
    items.forEach(({ severity, group }, i) => (rows[i].hidden = off.has(severity) || off.has(group)));
    for (const [value, box] of boxes) box.checked = !off.has(value);
    const visible = rows.filter(({ hidden }) => !hidden).length;
    shown.hidden = visible === items.length;
    const what = items.length === 1 ? "the only item" : `all ${items.length} items`;
    shown.replaceChildren(
      visible === 0 ? `The filters hide ${what}. ` : `The filters hide ${items.length - visible} of ${items.length} items. `,
      showAll,
    );
  };
  const filter = (value: Severity | Group, name: string, n: number) => {
    const box = el("input", { type: "checkbox" });
    box.addEventListener("change", () => {
      if (box.checked) off.delete(value);
      else off.add(value);
      update();
    });
    boxes.set(value, box);
    return el("label", { className: "chip" }, box, `${name} `, el("span", { className: "n" }, String(n)));
  };
  showAll.addEventListener("click", () => {
    resetFilters();
    update();
    // The button is gone now, so the keyboard needs a new place.
    boxes.get("serious")!.focus();
  });

  const openItem = (id: number) => {
    off.delete(items[id].severity);
    off.delete(items[id].group);
    update();
    const details = rows[id].querySelector("details")!;
    details.open = true;
    rows[id].scrollIntoView();
    details.querySelector("summary")!.focus({ preventScroll: true });
    // Near the end of the page the item cannot reach the top, so it also lights up for a moment.
    rows[id].classList.remove("found");
    void rows[id].offsetWidth;
    rows[id].classList.add("found");
  };
  const ol = el("ol", { id: "items" }, ...rows);
  ol.addEventListener("click", (event) => {
    const id = (event.target as HTMLElement).closest<HTMLElement>("a[data-item]")?.dataset.item;
    if (id === undefined) return;
    event.preventDefault();
    openItem(Number(id));
  });

  const filters = el(
    "div",
    { id: "filters" },
    el(
      "fieldset",
      {},
      el("legend", {}, "Show"),
      ...severities.map((severity) => filter(severity, SEVERITIES[severity].name, countOf(items, { severity }))),
    ),
    el(
      "fieldset",
      {},
      el("legend", {}, "About"),
      ...groups.map((group) => filter(group, GROUPS[group], countOf(items, { group }))),
    ),
  );
  update();
  return [filters, shown, ol];
}

function row(item: ReportItem, { aligned }: Report): HTMLLIElement {
  const { short, long } = splitDetail(item.detail);
  const [first, ...others] = item.related;
  const summary = el(
    "summary",
    {},
    el("span", { className: `severity ${item.severity}` }, SEVERITIES[item.severity].name),
    el(
      "span",
      { className: "when" },
      item.when,
      // Two clocks in one list: the same time in each log is then a different moment.
      !aligned && el("span", {}, LOG_NAMES[item.source]),
      el("span", {}, GROUPS[item.group]),
    ),
    el(
      "span",
      { className: "what" },
      el("span", { className: "title" }, item.title),
      ...short.map((line) => el("span", { className: "line" }, line)),
      item.count > 1 && el("span", { className: "line" }, howOften(item)),
      first !== undefined &&
        el("span", { className: "line" }, first.text + (others.length > 0 ? ` (and ${others.length} more)` : "")),
    ),
  );
  const details = el("details", {}, summary);
  // Drawn when first opened: a report can hold many graphs.
  details.addEventListener("toggle", () => details.append(...body(item, long)), { once: true });
  return el("li", { id: `item-${item.id}` }, details);
}

function body(item: ReportItem, long: string[]): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (item.allTexts !== undefined) {
    out.push(
      el("p", { className: "label" }, `All ${item.allTexts.length} texts from the log:`),
      el("pre", { tabIndex: 0, ariaLabel: "All texts from the log" }, item.allTexts.join("\n")),
    );
  } else if (long.length > 0) {
    out.push(
      el("p", { className: "label" }, "The full text from the log:"),
      el("pre", { tabIndex: 0, ariaLabel: "Full text from the log" }, long.join("\n\n")),
    );
  }
  out.push(...graphs(item));
  if (item.evidence.length === 0) out.push(el("p", { className: "label" }, "There is no graph for this one."));
  if (item.related.length > 0) {
    out.push(
      el(
        "ul",
        { className: "related" },
        ...item.related.map(({ id, text }) => {
          const link = el("a", { href: `#item-${id}` }, text);
          link.dataset.item = String(id);
          return el("li", {}, link);
        }),
      ),
    );
  }
  return [el("div", { className: "body" }, ...out)];
}

/** Raw program output is hard to read, so it waits in the opened item. */
function splitDetail(detail: string[]): { short: string[]; long: string[] } {
  const short: string[] = [];
  const long: string[] = [];
  for (const line of detail) {
    const raw = line.includes("\n") || line.length > SHORT_CHARS || line.startsWith("Error at ");
    // "and 3 more" only makes sense after the texts it follows.
    if (raw || (long.length > 0 && /^and \d+ more$/.test(line))) long.push(line);
    else short.push(line);
  }
  return { short, long };
}

/** The title is about one case of several, which a bare number would hide. */
export function howOften({ at, count, countText, key }: ReportItem): string {
  if (countText !== undefined) return countText;
  if (at === null) return `${count} times in the whole match`;
  // Messages have no worst one, and a crash is shown at its first message.
  const isMessage = key.startsWith("console.") || (key === "code.crash" && at.start === at.end);
  return `${count} times, ${isMessage ? "first" : "worst"} one shown`;
}

function couldNotCheck({ skipped }: Report): HTMLElement {
  return el(
    "section",
    { id: "skipped", tabIndex: -1, ariaLabel: "Could not check" },
    el("h2", {}, "Could not check"),
    skipped.length === 0 && el("p", {}, "Every check had what it needs."),
    el("ul", {}, ...skipped.map(({ what, why }) => el("li", {}, el("strong", {}, what), el("span", {}, why)))),
  );
}
