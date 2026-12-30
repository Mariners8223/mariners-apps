# Log checker: guide for AI agents

Read this before you change the code. The rules for the whole repo are in [the root AGENTS.md](../../AGENTS.md).

## Where to look

| Question | File |
| --- | --- |
| How do I install, test and build? How do I change a limit or add a check? What was never tried on real logs? | [README.md](README.md) |
| What should each check do, and why? **This is the authority.** | [docs/2026-12-29-log-checker-design.md](docs/2026-12-29-log-checker-design.md) |
| Why is it done this way? What is known to be wrong? | [docs/decisions.md](docs/decisions.md) |
| How was it first built? History only: finished, and partly outdated. Do not carry it out. | [docs/2026-12-29-log-checker-plan.md](docs/2026-12-29-log-checker-plan.md) |

If you change what a check does, update the design. If you make a choice that the design does not settle, add it to `docs/decisions.md`. If you fix a known issue, remove it there.

## How the code fits together

```
files -> loadRun -> Run -> checks -> buildReport -> Report -> page
```

| Part | What it does |
| --- | --- |
| `src/readers/` | Turns each file type into a `FieldLog`: a list of times and values for each field. |
| `src/run/load.ts` | Tells robot logs from Driver Station (DS) logs, and makes the `Run`. `phases.ts` finds when the robot was enabled. `align.ts` lines up the two clocks. |
| `src/checks/` | One small piece for each kind of problem. `index.ts` is the list of checks. `types.ts` has the types. |
| `src/checks/spans.ts`, `coverage.ts`, `reasons.ts`, `motorNames.ts` | Helpers shared by the checks. Look here before you write your own. |
| `src/limits.ts` | Every limit the checks use. |
| `src/report.ts` | Merges repeats, sorts, links items that happened close together, and cuts the graphs to size. |
| `src/worker.ts` | Runs all of the above in the background, so the page does not freeze. |
| `src/page/` | Draws the result. No UI framework. |
| `scripts/check-logs.ts` | Prints the same result in a terminal. |
| `log-checker.html` | **Built file.** Never edit it by hand. It is committed, because it is what people download. |

All times are seconds. They count from the start of the robot log, or of the DS log if there is no robot log.

## Rules that are easy to break

**About the logs**

- **AdvantageKit writes a value only when it changes.** A value holds until the next one. Use `held` and `spans` from `spans.ts`, and `valueAt` from `model.ts`. Never count records as if they came at a steady rate.
- **A log can stop when the robot dies**, just before the most interesting moment. Battery, brownouts and CAN usage are therefore also checked in the DS log for the time the robot log misses. See `coverage.ts`.
- **Values can be NaN or infinite.** A Spark motor that drops out logs infinite current. Use `numbers`, or `drawSeries` for motor current and power.
- **Field names differ between years and in spelling.** Use `run.robot?.find(...)`, which ignores case and `_`. The robot code really does spell one field `MagentHleath`.

**About what the page says**

- **Never stay silent.** If a check cannot run, it must add an entry to `skipped`. Returning nothing looks like a healthy robot.
- **Never say the robot is healthy.** Say "nothing odd found in what could be checked".
- **Never claim a cause.** Items are only "happened within 2 s of" each other.
- **An ordinary match must give no warnings.** `tests/healthy.test.ts` checks this. False alarms make people stop reading.
- **Adding a second log must never remove a problem** that one log alone shows.

**About the code**

- **The same `key` means the same problem.** `report.ts` merges items with the same key. It also looks for keys that start with `alert.`, `console.` and `vision.disconnect.`. Renaming those breaks the merging without an error.
- **Merging can hide things.** Several bugs so far came from folding two items that were only similar. Merge only when the texts are the same, and never fold a worse item into a milder one.
- **No numbers in checks.** Limits go in `src/limits.ts`. Change a limit only for a proven false alarm, and say so.
- **The page works offline.** The security policy in `index.html` blocks every request to the network, and code made at run time. That is why the protobuf reader is written by hand.
- **Log text is untrusted.** Put it on the page as text, never as HTML.
- **`xz-decompress` is the only runtime dependency.** Ask before you add another.
- **Imports end in `.ts`, and there are no enums or other syntax that needs compiling.** Node runs `scripts/` directly.

## Testing

- Write the failing test first. Test a log that should be reported and one that should not.
- `tests/support/runs.ts` makes small runs: `robotRun`, `dsRun`, `robotLog` and `dsLog`. `healthyMatch.ts` makes a whole ordinary match for 2026 or 2027.
- `npm run test:page` tests the built file, so run `npm run build` first. To use a Chromium that is already installed, set `CHROMIUM_PATH` to it.
- If you have real logs, run `npm run check-logs` on them before and after your change, and explain every difference.
- **Never commit real logs.** This repo is public.

## Before you finish

1. `npm test`, `npm run build` and `npm run test:page` all pass.
2. `log-checker.html` is committed together with the source it was built from.
3. The README, the design and `docs/decisions.md` still match the code.

## Where the formats come from

There is no official description of the Driver Station formats. The readers follow the source code of [AdvantageScope](https://github.com/Mechanical-Advantage/AdvantageScope) and [AdvantageKit](https://github.com/Mechanical-Advantage/AdvantageKit). If you copy code, add its licence to `THIRD-PARTY.md`. That file is built into the page, so rebuild afterwards.

The team's robot code, in the `BaseRobotSystemCore` repo, decides which fields a robot log has.
