# Log Checker Implementation Plan

> **Finished. Do not carry this plan out again.** All ten tasks were completed on 2026-12-30. It is kept as history, and parts of it are outdated: several rules, limits and signatures changed while building and in the final review. For what the app does now, read [the design](2026-12-29-log-checker-design.md) and [the decisions](decisions.md). To work on the code, start with [AGENTS.md](../AGENTS.md).

**Goal:** One offline HTML page that takes an AdvantageKit log and a Driver Station log from the same run and lists anything odd, worst first.

**Architecture:** Readers turn each file type into one common `FieldLog`. `loadRun` picks out which log is which, finds the enabled periods and lines up the clocks. Independent checks read the `Run` and return findings, `buildReport` sorts and links them, and a small page draws the result. Reading and checking happen in a web worker.

**Tech Stack:** TypeScript, Vite with vite-plugin-singlefile, Vitest, Playwright, xz-decompress 0.2.3. No UI framework.

**Spec:** `apps/log-checker/docs/2026-12-29-log-checker-design.md`

## Global Constraints

- Everything lives in `apps/log-checker/`, plus one row in the root `README.md`. All paths below are relative to `apps/log-checker/`.
- The result is one file, `log-checker.html`, that works by double-click (`file://`) with no network. No request leaves the page.
- `xz-decompress` is the only runtime dependency. Anything copied from AdvantageScope keeps its BSD notice in `THIRD-PARTY.md`.
- Every limit lives in `src/limits.ts`. No check contains its own number.
- Checks count only enabled time unless the spec says otherwise.
- Linked findings say "happened within 2 s of", never "caused by".
- Never commit match logs, API keys or personal information. English only.
- Run `npm test` before every commit.

## Review Focus

1. **The robot code restarted mid-match**, so the robot log covers only part of the Driver Station log. Clocks must still line up. (Task 4)
2. **The robot was never enabled in the log.** The page must say so, not show an empty list. (Task 8)
3. **A wrong or damaged file is dropped** (a photo, a `.hoot`, an empty file). The page names the file, says it can't read it, and keeps working. (Tasks 4 and 9)
4. **One check crashes on unexpected data.** The other checks still report, and the crashed one is listed under "Could not check". (Task 8)
5. **Values are NaN or infinite.** They are skipped and never shown as a peak. (Task 5)

---

### Task 1: Project setup and WPILOG reader

**Files:** Create `package.json`, `tsconfig.json`, `.gitignore`, `src/model.ts`, `src/readers/wpilog.ts`, `tests/support/wpilogWriter.ts`, `tests/wpilog.test.ts`

**Interfaces — produces:**

```ts
// src/model.ts   All times are seconds.
export type Value = number | boolean | string | number[] | boolean[] | string[];
export interface Series<T extends Value = Value> { t: number[]; v: T[] }
export interface FieldLog {
  fields: Map<string, Series>;   // key: canonical name, see canonicalName
  start: number; end: number;
  truncated: boolean;            // ended in the middle of a record
  undecoded: Set<string>;        // fields present but not readable
}
export function canonicalName(raw: string): string;
export function valueAt<T extends Value>(s: Series<T>, t: number): T | undefined; // last value at or before t
// src/readers/wpilog.ts
export function readWpilog(data: Uint8Array): FieldLog;    // throws Error("not a WPILOG file")
// tests/support/wpilogWriter.ts
export class WpilogWriter {
  put(name: string, type: string, tSec: number, value: Value | Uint8Array): this;
  build(): Uint8Array;
}
```

`canonicalName` removes a leading `NT:/AdvantageKit/` or `/`, and keeps `DS:/...` as it is. A field of type `struct:X[]` is also stored as a number series of its byte length under `<name>#bytes`.

- [x] **Step 1:** Set up the project (`"type": "module"`, scripts `test` = `vitest run`, `build` = `tsc --noEmit && vite build`). Ignore `node_modules/` and `dist/`.
- [x] **Step 2: Write the failing tests**

```ts
test("canonical names", () => {
  expect(canonicalName("NT:/AdvantageKit/Motors/A/Velocity")).toBe("Motors/A/Velocity");
  expect(canonicalName("/Motors/A/Velocity")).toBe("Motors/A/Velocity");
  expect(canonicalName("DS:/Dscomm/Status/Power/Battery")).toBe("DS:/Dscomm/Status/Power/Battery");
});
test("reads every scalar and array type", /* boolean, int64, float, double, string, boolean[], int64[], double[], string[] round-trip */);
test("times are seconds", () => expect(readWpilog(w.put("/a","double",1.5,3).build()).fields.get("a")).toEqual({ t:[1.5], v:[3] }));
test("struct arrays give byte length", () => expect(log.fields.get("Poses#bytes")!.v).toEqual([112]));
test("a cut-off file keeps what came before", () => { /* drop last 3 bytes */ expect(log.truncated).toBe(true); expect(log.fields.get("a")!.v).toEqual([1]); });
test("rejects other files", () => expect(() => readWpilog(new Uint8Array(20))).toThrow("not a WPILOG file"));
test("sorts records that are out of time order", /* t 2 then 1 -> t [1,2] */);
```

- [x] **Step 3:** Run `npm test`. Expected: FAIL, modules missing.
- [x] **Step 4:** Implement. Header: `WPILOG`, version `0x0100` little-endian, uint32 extra length. Record: bitfield (`id len-1` bits 0-1, `size len-1` bits 2-3, `time len-1` bits 4-6), then id, size, time in microseconds. Entry 0 holds control records (0 start, 1 finish, 2 metadata). One name can be started more than once: append to the same series.
- [x] **Step 5:** Run `npm test`. Expected: PASS. Commit `Add WPILOG reader`.

### Task 2: Compressed logs and structured fields

**Files:** Create `src/readers/xz.ts`, `src/readers/proto.ts`, `src/readers/struct.ts`, `tests/xz.test.ts`, `tests/structured.test.ts`. Modify `src/readers/wpilog.ts`.

**Interfaces — produces:**

```ts
export async function unpackXz(data: Uint8Array): Promise<{ data: Uint8Array; truncated: boolean }>;
export type Flat = [path: string, value: Value][];
export class ProtoSchemas  { add(fileDescriptor: Uint8Array): void; decode(type: string, data: Uint8Array): Flat }
export class StructSchemas { add(name: string, schema: string): void; decode(type: string, data: Uint8Array): Flat }
```

`readWpilog` loads all schemas first (`proto:FileDescriptorProto` and `structschema` fields), then writes each decoded value as `<field>/<path>`. A type it cannot decode goes in `undecoded`.

- [x] **Step 1: Write the failing tests**

```ts
test("unpacks xz", /* xz made with the xz command, stored as a small fixture in tests/fixtures */);
test("a cut-off xz file gives the readable part", /* truncated === true, data is a prefix of the original */);
test("proto fields become paths", /* message {double Battery=1; Inner Times=2; repeated double Currents=3} -> "Battery", "Times/tripTimeMs", "Currents/0" */);
test("missing proto fields use defaults", /* bool -> false, double -> 0, string -> "" */);
test("control word is expanded", () => {
  // mrc.proto.ProtobufControlData with ControlWord = 0b10101
  expect(get("ControlWord/enabled")).toBe(true);
  expect(get("ControlWord/robotMode")).toBe("Teleoperated");
  expect(get("ControlWord/eStop")).toBe(false);
  expect(get("ControlWord/fmsConnected")).toBe(true);
});
test("struct bit fields and nesting", /* "bool brownout:1; bool watchdog:1; double x;" */);
test("unknown schema is recorded", () => expect(log.undecoded.has("X")).toBe(true));
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Implement. Write the protobuf reader by hand (varint, 64-bit, length-delimited, 32-bit, packed repeats, enums as numbers): the usual library builds code at run time, which the page's security rules block. Control word bits: 0 enabled, 1-2 mode (`Unknown`, `Autonomous`, `Teleoperated`, `Utility`), 3 eStop, 4 fmsConnected. In `unpackXz`, keep the chunks received before an error.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Read compressed and structured logs`.

### Task 3: Older Driver Station logs

**Files:** Create `src/readers/niDslog.ts`, `src/readers/niDsevents.ts`, `tests/support/niWriter.ts`, `tests/ni.test.ts`, `THIRD-PARTY.md`

**Interfaces — produces:**

```ts
export function readDslog(data: Uint8Array): { log: FieldLog; startUnix: number };
export function readDsevents(data: Uint8Array): { t: number; text: string }[]; // t is unix seconds
```

Fields: `DSLog/BatteryVoltage` (V), `DSLog/TripTimeMS`, `DSLog/PacketLoss` (0-1), `DSLog/CANUtilization` (percent), `DSLog/CPUUtilization` (percent), `DSLog/Brownout`, `DSLog/Enabled`, `DSLog/Teleop`, `DSLog/Currents` (number[]). Times start at 0, 0.02 s per record.

- [x] **Step 1:** Write the failing tests: known bytes for one record give the values below; a REV (type 33, 24 channels), CTRE (type 25, 16 channels) and no-board record each advance to the right next record; a battery above 20 V keeps the previous value; a version other than 4 throws `unsupported Driver Station log version`; a cut-off file sets `truncated`; event text loses `<TagVersion>`, `<time>`, `<count>`, `<flags>`, `<Code>`, `<location>` and `<stack>` parts and keeps the message.

```ts
// bytes 14 02 0C 80 50 7F 64 00 00 00 + no board
expect(at0).toMatchObject({ TripTimeMS: 10, PacketLoss: 0.08, BatteryVoltage: 12.5, CPUUtilization: 40, CANUtilization: 50, Brownout: true, Enabled: true });
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Port the layout from AdvantageScope's `DSLogReader.ts`, `DSEventsReader.ts` and `DSUtil.ts`, big-endian. Mask bits are active-low: brownout is bit 7 clear, DS disabled is bit 3 clear, DS teleop is bit 5 clear. Put AdvantageScope's notice in `THIRD-PARTY.md`.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Read older Driver Station logs`.

### Task 4: Build one run from the dropped files

**Files:** Create `src/run/load.ts`, `src/run/phases.ts`, `src/run/align.ts`, `tests/run.test.ts`, `tests/support/runs.ts`

**Interfaces — produces:**

```ts
export interface Interval { start: number; end: number }
export type Mode = "auto" | "teleop" | "test";
export interface Phase extends Interval { mode: Mode }           // enabled periods only
export interface Source {
  log: FieldLog; phases: Phase[] | null;                         // null: no enabled field
  find<T extends Value>(...names: string[]): Series<T> | null;   // first name present; ignores case and "_"
  names(prefix: string): string[];
}
export interface Run {
  robot: Source | null; ds: Source | null; dsKind: "first" | "ni" | null;
  aligned: boolean;                                              // false: both logs loaded, clocks not lined up
  alignmentSure: boolean;                                        // false: not aligned, or by one shared moment only
  matchMismatch: { robot: number; ds: number } | null;           // the logs name different matches; then not aligned
}
export interface InputFile { name: string; data: Uint8Array }
export interface FileStatus { name: string; ok: boolean; message: string }
export async function loadRun(files: InputFile[]): Promise<{ run: Run; files: FileStatus[] }>;
export function alignOffset(robot: Phase[], ds: Phase[], spans?: { robot: Interval; ds: Interval }):
  { offset: number; sure: boolean } | null;                      // add offset to DS times
export function phaseLabel(phases: Phase[], t: number): string;          // "Teleop 0:42", "Disabled"
// tests/support/runs.ts
export function robotRun(build: (w: WpilogWriter) => void, enabled?: Phase[]): Promise<Run>; // default: teleop 10-60 s
```

- [x] **Step 1: Write the failing tests**

```ts
test("tells logs apart by content", /* file with DS:/Dscomm/ fields -> ds, with DriverStation/Enabled -> robot, whatever the file name */);
test("times start at zero on the robot log, DS shifted to match", ...);
test("modes: 2027 RobotMode text, older Autonomous/Test booleans, NI Teleop", ...);
test("aligns two matching phases", () => expect(alignOffset(p([10,25,"auto"],[28,163,"teleop"]), p([110,125,"auto"],[128,263,"teleop"]))).toBeCloseTo(-100, 2));
test("aligns when the robot log covers only part of the match", /* robot has only teleop from 60 s on, ends at the same disable */);
test("no confident match", () => expect(alignOffset(threeEqualPhases, oneOfThem)).toBeNull());
test("labels", () => expect(phaseLabel([{ start:10, end:60, mode:"teleop" }], 52)).toBe("Teleop 0:42"));
test("second robot log replaces the first", () => expect(files[0].message).toBe("Replaced by b.wpilog"));
test("bad file", () => expect(files[0]).toEqual({ name:"photo.jpg", ok:false, message:"Not a log this page can read" }));
test("dsevents without dslog still loads its messages", ...);
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Implement. For `alignOffset`, list each log's enable, disable and mode-change moments. Every pair of the same kind and mode gives a candidate offset. A candidate's score is how many moments of the shorter list then match within 0.5 s. Accept the best if it matches at least one moment that ends a phase, matches at least half of the shorter list, and no candidate more than 1 s away scores the same. The result is the median difference. A phase cut by the start or end of its log has no moment on that side. NI events use the `.dslog` start time to become run times.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Load and line up both logs`.

### Task 5: Check framework, CAN and battery

**Files:** Create `src/limits.ts`, `src/checks/types.ts`, `src/checks/spans.ts`, `src/checks/can.ts`, `src/checks/battery.ts`, `tests/can.test.ts`, `tests/battery.test.ts`

**Interfaces — produces:**

```ts
export type Severity = "serious" | "warning" | "note";
export type Group = "can" | "vision" | "power" | "connection" | "code" | "drive";
export interface Evidence { label: string; unit: string; series: Series<number>; limit?: number }
export interface Finding {
  key: string;                   // the problem, e.g. "can.usage.0"; same key = same problem
  group: Group; severity: Severity; source: "robot" | "ds";
  title: string; detail: string[];
  at: Interval | null;           // worst case; null = whole match
  count: number; evidence: Evidence[];
}
export interface Skipped { group: Group; what: string; why: string }
export interface CheckResult { findings: Finding[]; skipped: Skipped[] }
export interface Check { id: string; group: Group; run(run: Run, limits: Limits): CheckResult }
// spans.ts: periods inside `within` where test holds for at least minSec; ignores NaN and infinite values
export function spans(s: Series<number>, test: (v: number) => boolean, minSec: number, within: Interval[]): (Interval & { min: number; max: number })[];
export const canCheck: Check; export const batteryCheck: Check;
```

```ts
// src/limits.ts
export const limits = {
  can: { warnPct: 70, seriousPct: 90, forSec: 0.5 },
  vision: { rejectWarn: 0.5, rejectSerious: 0.8, minResults: 20, dropSeriousSec: 2, expectedReasons: ["Spinning Too Fast"] },
  battery: { warnV: 8, seriousV: 7, restingV: 12.3, restingWindowSec: 5 },
  motors: { totalA: 180, totalForSec: 1, partnerRatio: 1.5, partnerMin: 3, hotWarnC: 70, hotSeriousC: 90, frozenSec: 2 },
  connection: { delayMs: 50, loss: 0.1, forSec: 1, lostLoss: 0.99, lostForSec: 0.5 },
  loops: { slowMs: 25, slowShare: 0.05 },
  linkSec: 2,
};
export type Limits = typeof limits;
```

- [x] **Step 1: Write the failing tests**

```ts
test("CAN 75% for 1 s warns", () => expect(f).toMatchObject([{ key:"can.usage.0", severity:"warning", title:"CAN port 0 usage reached 75%" }]));
test("CAN 95% for 1 s is serious"); test("CAN 95% for 0.2 s is ignored"); test("CAN 95% while disabled is ignored");
test("rising CAN error or fault count warns, with how many"); test("port going down is serious");
test("DS log is used only when the robot log has no CAN data"); test("no CAN data is listed as skipped");
test("dip to 6.6 V", () => expect(f[0]).toMatchObject({ severity:"serious", title:"Battery dipped to 6.6 V for 0.4 s" }));
test("dip to 7.7 V warns"); test("8.8 V is fine"); test("a brownout flag is serious even at 7.5 V");
test("names the three motors drawing most", () => expect(f[0].detail).toContain("Drawing most: A 40 A, B 30 A, C 20 A"));
test("many dips become one item", () => expect(f).toMatchObject([{ count: 5 }]));
test("12.1 V before first enable warns"); test("NaN and infinite values are skipped");
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Implement. Field names are in the spec's checks table. AdvantageKit CAN fields are `SystemStats/Network/CAN<n>/Utilization`, `.../InterfaceUp`, `.../RX/Errors` and `.../TX/Errors`; ports with no traffic are ignored. Old names: `SystemStats/BrownedOut`. Resting voltage is the median of the last 5 s before the first enable. Dip evidence includes battery voltage and the listed motors' current.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Check CAN usage and battery`.

### Task 6: Vision and motors

**Files:** Create `src/checks/vision.ts`, `src/checks/motors.ts`, `tests/vision.test.ts`, `tests/motors.test.ts`

**Interfaces — produces:** `visionCheck: Check`, `motorsCheck: Check`, and

```ts
export function motorNames(robot: Source): string[];    // "Drivebase/Front_Left Drive Motor"
export function partnerGroup(name: string): string;     // drops front/back/rear, left/right and numbers
```

Keys: `vision.disconnect.<camera>`, `vision.rejected.<camera>`, `motor.total`, `motor.partner.<name>`, `motor.hot.<name>`, `motor.frozen.<name>`, `motor.fault.<name>`.

- [x] **Step 1: Write the failing tests**

```ts
test("0.5 s camera drop warns, 3 s is serious"); test("never connected is serious"); test("drop while disabled is ignored");
test("64% rejected", () => expect(f[0]).toMatchObject({ severity:"warning", at:null, title:"Front Camera: 64% of results rejected",
  detail:["High Ambiguity 71, Distance from Tag 40, Invalid Location 6"] }));
test("same reason many times in a row is counted every time");      // the reason text is written once, the poses every loop
test("Spinning Too Fast is left out of the percentage but listed");
test("19 results is too few to judge"); test("works without reasons"); test("no camera fields is listed as skipped");
test("total 200 A for 1.5 s warns");
test("one drive motor at twice the power of its three partners warns"); test("two motors are not a group");
test("75 C warns, 95 C is serious");
test("frozen motor", () => expect(f[0].title).toBe("Front_Left Drive Motor values froze for 3.0 s, it may have disconnected"));
test("a motor that never logged anything is listed as skipped, not frozen");
test("everything frozen together is not a motor problem");
test("CurrentFaults changing from kOk to kCANDisconnected warns");
test("missing disconnect data and power board are listed as skipped");
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Implement. Counts come from `RealOutputs/Vision/<camera>/Accepted Poses#bytes` and `Rejected Poses#bytes` divided by 56 (a Pose3d). For each rejected write, take the `Rejected Reason` list in force at that time. A motor is frozen when none of `CurrentDraw`, `CurrentOutput`, `VoltageInput`, `VoltageOutput`, `Temperature` or `DutyCycle` has a new record for `frozenSec` while another motor does; position and velocity are left out because they can come from a separate encoder. Empty, `kOk` and `Ok` are not faults. Titles use the last part of the motor name.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Check vision and motors`.

### Task 7: Connection, robot code and swerve encoders

**Files:** Create `src/checks/connection.ts`, `src/checks/code.ts`, `src/checks/swerve.ts`, `tests/connection.test.ts`, `tests/code.test.ts`, `tests/swerve.test.ts`

**Interfaces — produces:** `connectionCheck`, `codeCheck`, `loopsCheck`, `alertsCheck`, `consoleCheck`, `swerveCheck`, all `Check`. Keys: `connection.lost`, `connection.delay`, `connection.loss`, `code.crash`, `code.loops`, `alert.<text>`, `console.<text>`, `swerve.magnet.<module>`.

- [x] **Step 1: Write the failing tests**

```ts
test("lost connection", () => expect(f[0]).toMatchObject({ severity:"serious", title:"Lost connection to the robot for 2.1 s" }));
test("a drop that starts while disabled is ignored");
test("80 ms delay for 1.5 s warns"); test("NI packet loss of 20% for 1.5 s warns");
test("2027 packet loss is listed as skipped"); test("no DS log lists connection as skipped");
test("a crash record is serious and shows its text"); test("robot code not ready while enabled is serious");
test("10% of loops above 25 ms warns, with the worst time"); test("2% is fine");
test("errors alert is serious, warnings alert warns, infos is ignored");
test("identical console errors", () => expect(f[0]).toMatchObject({ severity:"warning", count: 12 }));
test("magnet orange warns, red is serious, green is fine"); test("accepts MagentHleath and MagnetHealth");
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Implement. Connection: 2027 `DS:/Dscomm/Status/Connection/HasTcpConn` and `Status/Timing/PacketTime`; NI loss of 99% or more for 0.5 s is a lost connection. Code: `DS:/Dscomm/Console/ProgramCrashInfo/.../Details`, `Status/Robot/HasUserCodeReady`, NI event text containing `Robot program` and `quit` or `Unhandled exception`. Alerts: string lists `errors` and `warnings` under `RealOutputs/Alerts` and `RealOutputs/AlertGroups/<group>`, counted over the whole log. Console: `ErrorInfo` where `IsError` is true, NI events starting `ERROR`, or `RealOutputs/Console` lines containing `Error at` or `Exception` when there is no DS log. Numbers in the text are ignored when deciding if two messages are identical. Loop share uses `RealOutputs/LoggedRobot/FullCycleMS` and `RealOutputs/LoggedOpModeRobot/FullCycleMS`. Magnet text is `Magnet_Orange`, `Magnet_Red` or `Magnet_Invalid`.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Check connection, robot code and encoders`.

### Task 8: Build the report

**Files:** Create `src/checks/index.ts`, `src/report.ts`, `tests/report.test.ts`

**Interfaces — produces:**

```ts
export const allChecks: Check[];
export interface ReportItem extends Finding { id: number; when: string; related: { id: number; text: string }[] }
export interface Report { items: ReportItem[]; skipped: Skipped[]; messages: string[]; aligned: boolean }
export function buildReport(run: Run, checks?: Check[], limits?: Limits): Report;
```

- [x] **Step 1: Write the failing tests**

```ts
test("serious first, then warning, then note; by time inside each");
test("same key from both logs becomes one item");
test("nearby items point at each other", () => expect(item.related[0].text).toBe("Happened within 2 s of: Battery dipped to 6.6 V for 0.4 s"));
test("whole-match items are never linked"); test("robot and DS items are linked only when run.alignmentSure");
test("one shared moment", () => expect(r.messages).toContain("The two logs' clocks were lined up from a single moment, so nothing is linked between them."));
test("different matches", () => expect(r.messages).toContain("These logs are from different matches (robot: 12, Driver Station: 14), so nothing is linked between them.")); // replaces the "couldn't line up" message
test("camera drop hides its own Disconnected alert");
test("a crashing check is listed as skipped and the rest still report", () => expect(r.skipped).toContainEqual({ group:"can", what:"boom", why:"This check failed on this log" }));
test("never enabled", () => expect(r.messages).toContain("The robot was never enabled in this log, so most checks had nothing to look at."));
test("no enabled data", () => expect(r.messages).toContain("This log doesn't say when the robot was enabled, so most checks could not run."));
test("cut-off log", () => expect(r.messages).toContain("The robot log is cut off at the end. Everything before that was checked."));
test("clocks not aligned", () => expect(r.messages).toContain("Couldn't line up the two logs' clocks, so nothing is linked between them."));
```

- [x] **Step 2:** Run `npm test`. Expected: FAIL.
- [x] **Step 3:** Implement. `when` is `phaseLabel` of the start, or `Whole match`. Cut evidence to 5 s either side of the item (all of it for whole-match items) and at most 2000 points, keeping each slice's lowest and highest value so dips stay visible.
- [x] **Step 4:** Run `npm test`. Expected: PASS. Commit `Build the sorted report`.

### Task 9: The page

**Files:** Create `index.html`, `vite.config.ts`, `src/worker.ts`, `src/page/main.ts`, `src/page/render.ts`, `src/page/graph.ts`, `src/page/style.css`, `tests/page/page.test.ts`. Built: `log-checker.html`

**Interfaces — consumes:** `loadRun`, `buildReport`. **Produces:** `npm run build` writes `log-checker.html`; `npm run test:page` tests that file.

Worker messages: in `{ files: InputFile[] }`, out `{ report: Report, files: FileStatus[] }` or `{ error: string }`.

- [x] **Step 1: Write the failing page test.** Playwright opens the built file through `file://` with the network blocked, using `CHROMIUM_PATH` when set. It checks:

```ts
// 1. drop a made-up robot + DS pair: a "Battery dipped" item is first, marked Serious, and both files show OK
// 2. open that item: a graph (svg) with its limit line appears
// 3. turn off "Power": the item is hidden and the counts stay the same
// 4. "Could not check" lists the power distribution board
// 5. photo.jpg shows "Not a log this page can read", and a good log still works afterwards
// 6. a healthy log says "Nothing odd found in what could be checked", not that the robot is healthy
// 7. a .wpilogxz loads; no request was made; no console errors
// 8. at 390 px wide there is no sideways scrolling
```

- [x] **Step 2:** Run `npm run build && npm run test:page`. Expected: FAIL.
- [x] **Step 3:** Implement. Load the `dataviz` skill before writing `graph.ts`. Use the layout from the spec: drop area and file button, file status, counts, filters, items as `<details>`, then "Could not check". Files dropped later are added to the ones already there. Inline the worker (`?worker&inline`). Put log text on the page only through `textContent`. Add this security rule to `index.html`, and loosen it only if the unpacker needs it: `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src blob: data:; style-src 'unsafe-inline'; connect-src data:`.
- [x] **Step 4:** Run both commands again. Expected: PASS. Look at screenshots of the page at 1280 px and 390 px, in light and dark. Commit `Add the page`, with `log-checker.html`.

### Task 10: Try real logs, tune and document

**Files:** Create `scripts/check-logs.ts`, `README.md`. Modify root `README.md`, `src/limits.ts` if needed.

- [x] **Step 1:** Write `npm run check-logs -- <files or folder>`, which prints each log's report as text using `loadRun` and `buildReport`.
- [x] **Step 2:** Run it on `PID Check/` and `SysID Checks/` from the BaseRobotSystemCore repo, branch `Systemcore`. Expected battery dips: the "Shooter Robot B" logs give serious (6.79 V), serious (6.66 V) and warning (7.67 V); the seven "SysID Checks/RobotA" logs give none.
- [x] **Step 3:** Read every finding in those reports against the raw values. For each false alarm, fix the check with a new failing test first. Report any changed limit to the team.
- [x] **Step 4:** Write `README.md`: how to use the page, how to install, build and test, how to change a limit, how to add a check, and that it has not yet been tried with a real 2027 robot or Driver Station log. Add the root row: `log-checker | Finds odd things in AdvantageKit and Driver Station logs | log-checker`.
- [x] **Step 5:** Run `npm test && npm run build && npm run test:page`. Expected: PASS, and `git status` shows `log-checker.html` matches the source. Commit `Document the log checker`.
