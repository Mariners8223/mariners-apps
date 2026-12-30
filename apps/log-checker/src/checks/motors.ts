import type { Limits } from "../limits.ts";
import { type Series, valueAt } from "../model.ts";
import type { Source } from "../run/load.ts";
import type { Interval, Phase } from "../run/phases.ts";
import { format } from "./format.ts";
import { drawSeries, motorNames, partnerGroup, shortName } from "./motorNames.ts";
import { held, numbers, spans, stretches } from "./spans.ts";
import type { Check, CheckResult, Evidence, Finding, Group, Skipped } from "./types.ts";

/** What a motor controller measures. Position and velocity can come from a separate encoder. */
const MEASURED = ["CurrentDraw", "CurrentOutput", "VoltageInput", "VoltageOutput", "Temperature", "DutyCycle"];
const NOT_FAULTS = ["", "kOk", "Ok"];
/** Room for rounding errors when comparing times and averages. */
const EPSILON = 1e-9;

interface Motor {
  name: string;
  /** The measured fields it has. */
  fields: Map<string, Series<number>>;
  /** False when it only ever logged zeros, which every motor logs at the start. */
  answered: boolean;
}

export const motorsCheck: Check = {
  id: "motors",
  group: "drive",
  run({ robot }, limits): CheckResult {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    const skip = (what: string, why: string, group: Group = "drive") => skipped.push({ group, what, why });
    const board = robot !== null && robot.names("PowerDistribution/").length > 0;
    const noBoard = robot === null ? "Needs an AdvantageKit log" : "The robot code does not log it";
    skip("Power board", board ? "This page does not check it yet" : noBoard, "power");

    const names = robot === null ? [] : motorNames(robot);
    if (robot === null || names.length === 0) {
      skip("Motors", robot === null ? "Needs an AdvantageKit log" : "The log has no motor fields");
      return { findings, skipped };
    }
    skip("Motor disconnects", "The robot code does not log whether a motor is connected; frozen values only hint at it, and only for a motor that was running");
    const { phases } = robot;
    if (phases === null) return { findings, skipped };

    const motors = names.sort().map((name) => readMotor(robot, name));
    const answered = motors.filter((motor) => motor.answered);
    const silent = withoutPower(motors, phases);
    findings.push(...silent.map(silentFinding));
    // A motor that is reported as dead is not also compared with the others.
    const working = answered.filter((motor) => !silent.includes(motor));
    for (const { name } of motors.filter((motor) => !motor.answered && !silent.includes(motor))) {
      skip(shortName(name), "It only ever logged zeros, so there is nothing to check. It may not be connected");
    }

    if (!answered.some((motor) => hasData(motor.fields.get("CurrentDraw")))) {
      skip("Total motor current", "No motor logged any current", "power");
    } else {
      findings.push(...totalCurrent(answered, phases, limits));
      skip(
        "Very short current spikes",
        "The motors report their current only about 10 times a second, so a very short spike can be missed",
        "power",
      );
    }

    if (!answered.some((motor) => hasData(motor.fields.get("Temperature")))) {
      skip("Motor temperature", "No motor logged a temperature");
    } else findings.push(...answered.flatMap((motor) => hot(motor, phases, limits)));

    const groups = partnerGroups(robot, working, limits);
    if (groups.length === 0) {
      skip(
        "Motors working harder than their partners",
        `No group of ${limits.motors.partnerMin} or more matching motors logged power`,
      );
    } else findings.push(...groups.flatMap((group) => harder(group, phases, limits)));

    if (working.length < 2) skip("Frozen motor values", "It takes at least two motors that sent data to compare");
    else findings.push(...frozen(working, phases, limits));

    const faults = faultFindings(robot, names, phases);
    if (faults === null) skip("Motor fault messages", "No motor logged any fault text; only Spark motors report it");
    else findings.push(...faults);

    return { findings, skipped };
  },
};

function readMotor(robot: Source, name: string): Motor {
  const fields = new Map(
    MEASURED.flatMap((field) => {
      const series = robot.find(`Motors/${name}/${field}`);
      if (series === null) return [];
      return [[field, field === "CurrentDraw" ? drawSeries(robot, name, field) : numbers(series)] as const];
    }),
  );
  return { name, fields, answered: [...fields.values()].some(hasData) };
}

function hasData(series: Series<number> | undefined): boolean {
  return series?.v.some((v) => v !== 0) ?? false;
}

/** Motors whose supply read 0 V for all enabled time, while another motor had power. */
function withoutPower(motors: Motor[], phases: Phase[]): Motor[] {
  const volts = motors.map(({ fields }) => held(fields.get("VoltageInput") ?? { t: [], v: [] }, phases).map(({ v }) => v));
  if (!volts.some((values) => values.some((v) => v > 0))) return [];
  return motors.filter((_, i) => volts[i].length > 0 && volts[i].every((v) => v === 0));
}

function silentFinding({ name, fields }: Motor): Finding {
  return {
    key: `motor.silent.${name}`,
    group: "drive",
    severity: "warning",
    source: "robot",
    title: `${shortName(name)} read 0 V the whole time the robot was enabled, it may not be connected`,
    detail: ["Other motors did have power"],
    at: null,
    count: 1,
    evidence: [{ label: `${shortName(name)} VoltageInput`, unit: "V", series: fields.get("VoltageInput")! }],
  };
}

function totalCurrent(motors: Motor[], phases: Phase[], { motors: limit }: Limits): Finding[] {
  const changes = motors
    .flatMap((motor, m) => {
      const { t, v } = motor.fields.get("CurrentDraw") ?? { t: [], v: [] };
      return t.map((time, i) => ({ t: time, m, amps: v[i] }));
    })
    .sort((a, b) => a.t - b.t);
  const now = motors.map(() => 0);
  const total: Series<number> = { t: [], v: [] };
  let sum = 0;
  changes.forEach(({ t, m, amps }, i) => {
    sum += amps - now[m];
    now[m] = amps;
    // One value per moment: half of a loop's records do not make a total.
    if (changes[i + 1]?.t === t) return;
    total.t.push(t);
    total.v.push(sum);
  });

  const high = spans(total, (v) => v > limit.totalA + EPSILON, limit.totalForSec, phases);
  if (high.length === 0) return [];
  const worst = high.reduce((a, b) => (b.max > a.max ? b : a));
  const sec = high.reduce((all, { start, end }) => all + end - start, 0);
  return [
    {
      key: "motor.total",
      group: "power",
      severity: "warning",
      source: "robot",
      title: `Total motor current reached ${format(worst.max, 0, limit.totalA)} A`,
      detail: [`Above ${limit.totalA} A for ${sec.toFixed(1)} s in total`],
      at: { start: worst.start, end: worst.end },
      count: high.length,
      evidence: [{ label: "Total motor current", unit: "A", series: total, limit: limit.totalA }],
    },
  ];
}

function hot({ name, fields }: Motor, phases: Phase[], { motors }: Limits): Finding[] {
  const series = fields.get("Temperature") ?? { t: [], v: [] };
  const high = spans(series, (v) => v > motors.hotWarnC, 0, phases);
  if (high.length === 0) return [];
  const worst = high.reduce((a, b) => (b.max > a.max ? b : a));
  const serious = worst.max > motors.hotSeriousC;
  return [
    {
      key: `motor.hot.${name}`,
      group: "drive",
      severity: serious ? "serious" : "warning",
      source: "robot",
      title: `${shortName(name)} reached ${format(worst.max, 0, motors.hotWarnC, motors.hotSeriousC)} C`,
      detail: [],
      at: { start: worst.start, end: worst.end },
      count: high.length,
      evidence: [
        {
          label: `${shortName(name)} temperature`,
          unit: "C",
          series,
          limit: motors.hotWarnC,
          ...(serious && { seriousLimit: motors.hotSeriousC }),
        },
      ],
    },
  ];
}

interface Member {
  name: string;
  power: Series<number>;
}

/** Groups big enough to compare. */
function partnerGroups(robot: Source, motors: Motor[], { motors: limit }: Limits): Member[][] {
  const groups = new Map<string, Member[]>();
  for (const { name } of motors) {
    const power = drawSeries(robot, name, "PowerDraw");
    if (power.t.length === 0) continue;
    const key = partnerGroup(name);
    groups.set(key, [...(groups.get(key) ?? []), { name, power }]);
  }
  return [...groups.values()].filter((group) => group.length >= limit.partnerMin);
}

function harder(group: Member[], phases: Phase[], { motors }: Limits): Finding[] {
  const averages = group.flatMap((member) => {
    const periods = held(member.power, phases);
    const sec = periods.reduce((all, { start, end }) => all + end - start, 0);
    const joules = periods.reduce((all, { start, end, v }) => all + v * (end - start), 0);
    return sec > 0 ? [{ ...member, watts: joules / sec }] : [];
  });
  if (averages.length < motors.partnerMin) return [];
  const median = middleOf(averages.map(({ watts }) => watts));
  const kind = shortName(partnerGroup(group[0].name));

  return averages
    .filter(({ watts }) => watts >= motors.partnerMinW && watts > median * motors.partnerRatio + EPSILON)
    .map(({ name, watts }) => {
      // Braking counts as negative power, so the middle can be nothing, and then there is no ratio.
      const times = median > 0 ? `${format(watts / median, 1, motors.partnerRatio)} times` : "far more than";
      return {
        key: `motor.partner.${name}`,
        group: "drive",
        severity: "warning",
        source: "robot",
        title: `${shortName(name)} used ${times} the power of its partners`,
        detail: [
          `${Math.round(watts)} W on average; the middle of the ${averages.length} ${kind} motors is ${Math.round(median)} W`,
        ],
        at: null,
        count: 1,
        evidence: partnerEvidence(name, averages, `Middle of the ${averages.length} ${kind} motors`, phases),
      };
    });
}

/** What the title compares, over the match: the average power of the motor and the middle of its group. */
function partnerEvidence(name: string, group: Member[], middleLabel: string, phases: Phase[]): Evidence[] {
  const parts = stretches(phases);
  const averages = new Map(group.map((member) => [member.name, averageIn(member.power, parts)]));
  const line = (label: string, values: (number | undefined)[]): Evidence => {
    const drawn = parts.flatMap(({ start, end }, i) => {
      const v = values[i];
      return v === undefined ? [] : [{ start, end, v }];
    });
    return {
      label,
      unit: "W",
      series: { t: drawn.map(({ start }) => start), v: drawn.map(({ v }) => v) },
      until: drawn.map(({ end }) => end),
    };
  };
  const middles = parts.map((_, i) => {
    const known = [...averages.values()].flatMap((values) => values[i] ?? []);
    return known.length > 0 ? middleOf(known) : undefined;
  });
  return [line(shortName(name), averages.get(name)!), line(middleLabel, middles)];
}

/** The average in each part, over time. Undefined where nothing was logged yet. */
function averageIn(series: Series<number>, parts: Interval[]): (number | undefined)[] {
  const sums = parts.map(() => ({ sec: 0, sum: 0 }));
  let p = 0;
  for (const { start, end, v } of held(series, parts)) {
    while (p < parts.length - 1 && start >= parts[p].end) p++;
    sums[p].sec += end - start;
    sums[p].sum += v * (end - start);
  }
  return sums.map(({ sec, sum }) => (sec > 0 ? sum / sec : undefined));
}

function middleOf(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return (sorted[Math.floor(middle)] + sorted[Math.ceil(middle) - 1]) / 2;
}

/** When any measured value of a motor changed, in order. A repeated value is not a change. */
function changeTimes({ fields }: Motor): number[] {
  const times = [...fields.values()].flatMap(({ t, v }) => t.filter((_, i) => i === 0 || v[i] !== v[i - 1]));
  return [...new Set(times)].sort((a, b) => a - b);
}

/**
 * A stopped motor on a steady battery holds every value, just like a disconnected one.
 * So only values that show it working, or with a dead supply, count as stuck.
 */
function couldNotHoldStill({ fields }: Motor, t: number, { frozenActive }: Limits["motors"]): boolean {
  const now = (field: string) => valueAt(fields.get(field) ?? { t: [], v: [] }, t);
  const atLeast = (field: string, min: number) => Math.abs(now(field) ?? 0) >= min;
  return (
    now("VoltageInput") === 0 ||
    atLeast("VoltageOutput", frozenActive.volts) ||
    atLeast("DutyCycle", frozenActive.duty) ||
    atLeast("CurrentOutput", frozenActive.amps) ||
    atLeast("CurrentDraw", frozenActive.amps)
  );
}

function frozen(motors: Motor[], phases: Phase[], { motors: limit }: Limits): Finding[] {
  const changes = motors.map(changeTimes);
  const min = limit.frozenSec - EPSILON;
  return motors.flatMap((motor, m) => {
    const { name, fields } = motor;
    const others = changes.filter((_, i) => i !== m).flat().sort((a, b) => a - b);
    const stuck: Interval[] = [];
    changes[m].forEach((last, i) => {
      if (!couldNotHoldStill(motor, last, limit)) return;
      const next = changes[m][i + 1] ?? Infinity;
      for (const { start, end } of phases) {
        const from = Math.max(last, start);
        const to = Math.min(next, end);
        if (to - from >= min) stuck.push(...whileOthersChanged(others, from, to, min));
      }
    });
    if (stuck.length === 0) return [];
    const worst = stuck.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
    // The field with the most records shows the stop best.
    const [label, series] = [...fields].reduce((a, b) => (b[1].t.length > a[1].t.length ? b : a));
    return [
      {
        key: `motor.frozen.${name}`,
        group: "drive",
        severity: "warning",
        source: "robot",
        title: `${shortName(name)} values froze for ${(worst.end - worst.start).toFixed(1)} s, it may have disconnected`,
        detail: [],
        at: worst,
        count: stuck.length,
        evidence: [{ label: `${shortName(name)} ${label}`, unit: "", series }],
      },
    ];
  });
}

/**
 * The parts of from..to in which the other motors kept changing. When everything
 * stops at once, the cause is not this motor.
 */
function whileOthersChanged(others: number[], from: number, to: number, min: number): Interval[] {
  const out: Interval[] = [];
  let start = from;
  let last = from;
  let changed = false;
  const step = (t: number, isChange: boolean) => {
    if (t - last >= min) {
      if (changed && last - start >= min) out.push({ start, end: last });
      start = t;
      changed = false;
    }
    last = t;
    changed ||= isChange;
  };
  let low = 0;
  let high = others.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (others[mid] < from) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < others.length && others[i] <= to; i++) step(others[i], true);
  step(to, false);
  if (changed && last - start >= min) out.push({ start, end: last });
  return out;
}

/** Null when no motor ever logged fault text. */
function faultFindings(robot: Source, names: string[], phases: Phase[]): Finding[] | null {
  let anyText = false;
  const findings = names.flatMap((name): Finding[] => {
    const raw = robot.find(`Motors/${name}/CurrentFaults`);
    if (!raw?.v.some((v) => typeof v === "string" && v !== "")) return [];
    anyText = true;

    // Each text gets a number, so that the periods can be worked out like any other value.
    const texts = raw.v.map(String);
    const periods = held({ t: raw.t, v: texts.map((_, i) => i) }, phases);
    const seen: (Interval & { text: string })[] = [];
    let previous = "";
    for (const { start, end, v } of periods) {
      const text = texts[v];
      const open = seen.at(-1);
      if (!NOT_FAULTS.includes(text)) {
        if (text !== previous) seen.push({ start, end, text });
        else if (open) open.end = end;
      }
      previous = text;
    }
    if (seen.length === 0) return [];
    const worst = seen.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
    const all = [...new Set(seen.map(({ text }) => text))];
    return [
      {
        key: `motor.fault.${name}`,
        group: "drive",
        severity: "warning",
        source: "robot",
        title: `${shortName(name)} reported ${worst.text}`,
        detail: all.length > 1 ? [`All faults seen: ${all.join(", ")}`] : [],
        at: { start: worst.start, end: worst.end },
        count: seen.length,
        evidence: [],
      },
    ];
  });
  return anyText ? findings : null;
}
