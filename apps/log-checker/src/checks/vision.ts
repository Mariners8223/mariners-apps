import type { Limits } from "../limits.ts";
import { type Series, valueAt } from "../model.ts";
import type { Source } from "../run/load.ts";
import type { Interval, Phase } from "../run/phases.ts";
import { format } from "./format.ts";
import { flags, held, numbers, spans, stretches } from "./spans.ts";
import type { Check, CheckResult, Finding, Skipped } from "./types.ts";

const CONNECTED = /^Camera\/(.+)\/IsConnected$/i;
const RESULTS = /^RealOutputs\/Vision\/(.+)\/(?:Accepted|Rejected) Poses#bytes$/i;
/** The size of one logged Pose3d. */
const POSE_BYTES = 56;
/** Room for rounding errors when comparing durations. */
const EPSILON = 1e-9;

export const visionCheck: Check = {
  id: "vision",
  group: "vision",
  run({ robot }, limits): CheckResult {
    const findings: Finding[] = [];
    const skipped: Skipped[] = [];
    const skip = (what: string, why: string) => skipped.push({ group: "vision", what, why });
    if (robot === null) {
      skip("Cameras", "Needs an AdvantageKit log");
      return { findings, skipped };
    }
    const { phases } = robot;
    if (phases === null) return { findings, skipped };

    const cameras = [...new Set([...camerasIn(robot, "Camera/", CONNECTED), ...camerasIn(robot, "RealOutputs/Vision/", RESULTS)])];
    if (cameras.length === 0) skip("Cameras", "The log has no camera or vision fields");

    for (const camera of cameras.sort()) {
      const connected = flags(robot.find(`Camera/${camera}/IsConnected`) ?? { t: [], v: [] });
      if (connected.t.length === 0) skip(`${camera} connection`, "The log does not record whether it was connected");
      else findings.push(...disconnected(camera, connected, phases, limits));

      const results = countResults(robot, camera, phases, limits);
      const what = `${camera} rejected results`;
      const { minResults } = limits.vision;
      if (results === null) skip(what, "The log has no accepted or rejected poses for it");
      else if (results.judged < minResults) {
        skip(what, `Only ${results.judged} results while enabled; it takes at least ${minResults} to judge`);
      } else findings.push(...rejected(camera, results, limits));
    }
    return { findings, skipped };
  },
};

function camerasIn(robot: Source, prefix: string, pattern: RegExp): string[] {
  return robot.names(prefix).flatMap((name) => pattern.exec(name)?.[1] ?? []);
}

function disconnected(camera: string, connected: Series<number>, phases: Phase[], { vision }: Limits): Finding[] {
  const drops = spans(connected, (v) => v === 0, 0, phases);
  if (drops.length === 0) return [];
  const worst = drops.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
  // Snapped to the limit, so that the rounding of two times cannot put a drop on the wrong side of it.
  let sec = worst.end - worst.start;
  if (Math.abs(sec - vision.dropSeriousSec) < EPSILON) sec = vision.dropSeriousSec;
  const never = !connected.v.includes(1);
  const allAlong = never || !held(connected, phases).some(({ v }) => v === 1);

  let title = `${camera} disconnected`;
  if (never) title = `${camera} never connected`;
  else if (allAlong) title = `${camera} was disconnected the whole time the robot was enabled`;
  // A drop in the last record of a log has no known length.
  else if (sec > 0) title += sec < 0.05 ? " for less than 0.1 s" : ` for ${format(sec, 1, vision.dropSeriousSec)} s`;

  return [
    {
      key: `vision.disconnect.${camera}`,
      group: "vision",
      severity: allAlong || sec >= vision.dropSeriousSec ? "serious" : "warning",
      source: "robot",
      title,
      detail: [],
      at: { start: worst.start, end: worst.end },
      count: drops.length,
      evidence: [{ label: `${camera} connected`, unit: "", series: connected, yesNo: true }],
    },
  ];
}

interface Results {
  /** Accepted and rejected, without the ones rejected on purpose. */
  judged: number;
  rejected: number;
  reasons: Map<string, number>;
  /** The same counts for each short stretch of the enabled time. */
  parts: (Interval & { judged: number; rejected: number })[];
}

/** Null when the log has no pose lists for the camera. */
function countResults(robot: Source, camera: string, phases: Interval[], { vision }: Limits): Results | null {
  const field = (name: string) => robot.find(`RealOutputs/Vision/${camera}/${name}`);
  const accepted = field("Accepted Poses#bytes");
  const rejectedPoses = field("Rejected Poses#bytes");
  if (!accepted && !rejectedPoses) return null;
  const reasonLists = field("Rejected Reason") ?? { t: [], v: [] };

  const parts = stretches(phases).map((part) => ({ ...part, judged: 0, rejected: 0 }));
  const reasons = new Map<string, number>();
  // A list is written only when it changes, so each record is one loop's results.
  const loops = (raw: Series | null) => {
    const { t, v } = numbers(raw ?? { t: [], v: [] });
    let p = 0;
    return t.flatMap((time, i) => {
      while (p < parts.length && parts[p].end < time) p++;
      const part = parts[p];
      // Outside every part means disabled.
      return part === undefined || time < part.start ? [] : [{ t: time, count: Math.floor(v[i] / POSE_BYTES), part }];
    });
  };
  for (const { count, part } of loops(accepted)) part.judged += count;
  for (const { t, count, part } of loops(rejectedPoses)) {
    // The reasons are written only when they change, so take the ones in force.
    const list = valueAt(reasonLists, t);
    let onPurpose = 0;
    for (const reason of Array.isArray(list) ? list.slice(0, count) : []) {
      if (typeof reason !== "string" || reason === "") continue;
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      if (vision.expectedReasons.includes(reason)) onPurpose++;
    }
    part.rejected += count - onPurpose;
    part.judged += count - onPurpose;
  }
  const total = (of: "judged" | "rejected") => parts.reduce((sum, part) => sum + part[of], 0);
  return { judged: total("judged"), rejected: total("rejected"), reasons, parts };
}

function rejected(camera: string, { judged, rejected, reasons, parts }: Results, { vision }: Limits): Finding[] {
  const share = rejected / judged;
  if (share <= vision.rejectWarn) return [];
  const percent = format(share * 100, 0, vision.rejectWarn * 100, vision.rejectSerious * 100);

  const detail: string[] = [];
  if (reasons.size > 0) {
    detail.push([...reasons].sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${reason} ${n}`).join(", "));
  }
  const onPurpose = vision.expectedReasons.filter((reason) => reasons.has(reason));
  if (onPurpose.length > 0) {
    detail.push(`${onPurpose.join(", ")} is rejected on purpose, so it is not in the percentage`);
  }

  const serious = share > vision.rejectSerious;
  // A share needs results, so the graph has a gap where there were none.
  const drawn = parts.filter((part) => part.judged > 0);
  return [
    {
      key: `vision.rejected.${camera}`,
      group: "vision",
      severity: serious ? "serious" : "warning",
      source: "robot",
      title: `${camera}: ${percent}% of results rejected`,
      detail,
      at: null,
      count: rejected,
      countText: `${rejected} of ${judged} results were rejected`,
      evidence: [
        {
          label: `${camera} results rejected`,
          unit: "%",
          series: { t: drawn.map(({ start }) => start), v: drawn.map((part) => (part.rejected / part.judged) * 100) },
          until: drawn.map(({ end }) => end),
          limit: vision.rejectWarn * 100,
          ...(serious && { seriousLimit: vision.rejectSerious * 100 }),
        },
      ],
    },
  ];
}
