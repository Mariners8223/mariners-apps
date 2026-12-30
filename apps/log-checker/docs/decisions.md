# Log checker: decisions and known issues

The first version was built in December 2026 from [the design](2026-12-29-log-checker-design.md). This file lists the choices made on the way that the approved design did not settle. The AI agent that built it made them, not the team, so the team can change any of them. "If wrong" says what a decision costs if it turns out to be a bad one.

Read the reason before you undo one. Several replaced a simpler rule that gave false alarms or hid a real problem.

## Decisions

R numbers are only names, so that others can refer to them.

### Reading files and lining up the clocks

| # | Decision | If wrong |
| --- | --- | --- |
| R1 | Older Driver Station messages (`.dsevents`) are stored as one text list. That file also works alone. | Easy to change. |
| R2 | With one log or none, the page does not say "couldn't line up the clocks". | Easy to change. |
| R7 | Currents from a CTRE power board are read the way AdvantageScope reads them. No check uses them. | Currents above 31.9 A would be wrong if a later check used them. |
| R8 | `.dslog` and `.dsevents` are told apart by the end of the file name. | A renamed file is reported as unreadable. |
| R9 | Two logs are not lined up if they disagree for long about when the robot was enabled. | Some real pairs may not line up, if the robot dropped out for long. |
| R10 | The numbers used to match clocks are not in `limits.ts`, because they are not check limits. | Harder to find. |
| R11 | If only a single moment matches, the logs are lined up but nothing is linked between them. The page says so. | Fewer "happened close together" links after a restart. |
| R12 | Two logs with different match numbers are refused as a pair. **Not in the approved design.** | Costs nothing when match numbers are missing. |
| R13 | About a 5% chance that two unrelated practice sessions line up by accident is accepted. | Items from two different runs could be mixed. |

### Battery and CAN

| # | Decision | If wrong |
| --- | --- | --- |
| R15, R16 | If the resting battery or brownouts cannot be checked, the page says so. | One extra line on older logs. |
| R43 | Dips less than 1 s apart count as one. The title still shows the worst single dip. | A lower count than you expect. |
| R44 | CAN is also read from logs up to 2026. **Not in the approved design.** Usage counts as 0 to 1 if it never goes above 1, otherwise as percent. The two error counters warn at 96. | Very low percent values would be read as far too high. Never tried with real values. |
| R45 | "Drawing most" uses each motor's highest current from 0.1 s before the dip to 0.1 s after. | A motor that peaked just outside the dip could be named. |
| R47 | Battery, brownouts and CAN usage are also checked in the Driver Station log for time the robot log does not cover. | The same dip can show twice, once per log. |

### Motors

| # | Decision | If wrong |
| --- | --- | --- |
| R17 | Motors in a group are compared only when the odd one averages at least 20 W. | A weak difference below 20 W is missed. |
| R18 | Motor fault messages and the power board are listed as "could not check" when the log has none. The robot code only fills in faults for Spark motors. | An extra line. |
| R19 | A "frozen" motor counts only if it was running, or its supply voltage reads 0. The design's simpler rule gave 5 false alarms on the team's older logs. The design was updated. | A motor that disconnects while stopped is missed. The page says so. |
| R20 | Groups of one or two motors are not compared, and not listed. | You would not be told. |
| R32 | The page says it cannot see very short current spikes. | An extra line. |
| R50 | A motor that logs 0 V all match while others show voltage is a warning. | A motor that works but always logs 0 V would get a false warning. |

### Connection, robot code and alerts

| # | Decision | If wrong |
| --- | --- | --- |
| R3 | "Lost connection" means at least 99% packet loss for at least 0.5 s. | Easy to change in `limits.ts`. |
| R21 | Crashes, console errors and alerts count over the whole log, not only while enabled. Later narrowed by R49. | Errors outside the match show up. |
| R22 | A drop that starts while enabled is timed in full, even after the robot becomes disabled. | A longer time than you expect. |
| R23 | One cause gives one item. For example, there is no separate "code not ready" during a lost connection. | A second cause at the same moment is less visible. |
| R24 | How older Driver Station errors are recognised is from memory. The page says this. | Some errors are missed. |
| R25 | 2027 packet time is in milliseconds. At first this was an assumption. AdvantageScope's documentation confirms it. | Delays would be wrong. |
| R26 | Console errors came from one log only. **Replaced by R48.** | - |
| R27 | A drop up to 1 s after the robot is disabled still counts as a lost connection. | Switching off within 1 s of disabling looks like a lost connection. |
| R28 | "Code not ready" within 1 s of a drop belongs to the drop. Only that part is left out. | A real code stop that close to a drop shows only as the drop. |
| R42 | Slow loops are one item for the whole match. | No links to items at the same moment. |
| R46 | Without loop times, "could not check" says how many overrun warnings the console has. | Slow loops are easier to overlook. |
| R48 | Console errors come from both logs, merged by text. | A few repeats. |
| R49 | Alerts and errors that were over before the first enable are notes. "Failed to open output log file" stays a warning. | A start-up problem that matters ranks low. |
| R51 | A connection lost while disabled is a note, never serious. | A real drop while disabled ranks low. |

### The list and the page

| # | Decision | If wrong |
| --- | --- | --- |
| R29 | Items are linked only if they start within 2 s of each other. | A dip in the middle of a longer problem is not linked to it. |
| R30 | A console error is folded into an alert only if the texts are the same. The first version was too loose and was corrected. | Some repeats. |
| R31 | If both logs show the same problem, the more serious one is kept, with the larger count, not the sum. | The count can be too low. |
| R33 | When a camera alert is folded into a camera drop, the drop takes over its severity. | A drop ranks higher than you expect. |
| R34 | On shortened graphs a dip can look about 0.1 s too wide. The title has the exact time. | Only the drawing. |
| R35, R40 | Counts are written in words, such as "48 dips in total, worst shown". Graphs can show both limits. | Only wording. |
| R36 | Long console text sits in a scrolling box inside the opened item. | Only layout. |
| R37 | The licences of code from others are inside the page, because the file gets copied around. | A slightly larger file. |
| R38, R39 | Whole-match graphs show 5 s summaries. Lines stop where the data stops. | Less detail. |
| R41 | Graphs have up to 2000 points instead of 400. | Slower on weak phones. |

### How the project is built

| # | Decision | If wrong |
| --- | --- | --- |
| R4 | Unit tests and browser tests are separate commands. | Easy to change. |
| R5 | Scripts run directly with Node 22.18 or newer. | Easy to change. |
| R6 | The app is developed on the `log-checker` branch, as the root README says. | - |
| R14 | Motor names live in one shared file. | Easy to change. |
| R52 | `code.ts` was not split up at the last moment, although it is long. | Harder for a new student to read. |
| R53 | One extra fix was made after the last planned round, because a match error could hide inside a start-up note. | The fix had no separate reviewer. |

## Known issues

All were found in reviews and left for later, because they are small or rare. Remove a line when you fix it.

### Can give a wrong or missing detail

- A robot log on its own, from code that restarted in the match: its first errors are called "before the robot was first enabled".
- If one Driver Station log holds several runs, start-up messages of a later run stay warnings.
- With both logs, merging error texts can drop some device numbers from the item.
- A dip from the Driver Station log can show a time that is too long, if the robot vanished while still marked enabled.
- A dip where the voltage and the brownout flag come from different logs names no motors.
- A CAN port that is down across the gap between auto and teleop counts as two outages.
- A motor fault's time can include a disabled gap.
- An error of several lines can show twice.
- A Java crash also gives a second, unimportant console warning.
- Older Driver Station logs treat test mode as auto, so test runs may not line up.
- Very rarely, three enable changes in the first 2 s can be counted double when lining up.

### Wording

- "Could not check" describes some unreadable Driver Station fields wrongly.
- "Replaced by" can be misleading for `.dsevents`.
- Vision's "Only 5 results" leaves out results that were rejected as expected.
- A motor that lacks a temperature or power value, while others have it, is not listed.
- A file too large for the browser says "Could not open this file".

### For whoever works on the code

- `check-logs` with a folder skips `.dslog` and `.dsevents` without saying so.
- `code.ts` is about 450 lines and could be split.
- `load.ts` reports a bug in a reader as a bad file.
- A few rare cases have no test: a change shared by several motors, a log ending in the middle of a dip, very small time gaps, and 64-bit number types.
- Small tidying: a list can hold mixed types, there are constants named `boolean` and `string` in `wpilog.ts`, a bare `8` in `proto.ts`, repeated work per record, and unknown swerve states drawn as -1.
