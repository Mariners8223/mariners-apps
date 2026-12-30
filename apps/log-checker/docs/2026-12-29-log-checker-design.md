# Log checker: design

Status: approved by the team on 2026-12-29. Two details were corrected while planning, marked "(planning)" below. Changes made during the work are marked "(added while building)". Smaller choices and known issues are in [decisions.md](decisions.md).

## What it is and why

A page you open in a browser. You drop in a robot log (AdvantageKit) and the Driver Station log from the same run, and it lists anything odd, worst first.

AdvantageScope already shows both logs, but someone has to know what to look for and scroll through graphs to find it. This does the looking. The team asked for it to catch things like high CAN usage, vision disconnecting or having results rejected, and high power consumption.

## Goals

- Anyone in the pit can use it without installing anything or having internet.
- It catches the problems the team named, plus the related ones listed below.
- Every item shows its evidence: when, how bad, and why it was flagged.
- It says what it could not check. An empty list must never look like a healthy robot when data was missing.

## Not in the first version

- Comparing many matches to learn what is normal for the robot.
- Watching live data, or running on the robot.
- Replacing AdvantageScope's graphs, or claiming to know the cause of a problem.
- Changing the robot code (see "Gaps in the robot code").

## What would make it a failure

- So many false alarms that people stop reading it.
- Sending logs anywhere. The page makes no network requests.

## Approaches considered

1. **Browser page. Picked by the team.** Easy in the pit and works offline. You add files by hand each time.
2. **Command program that writes a report per match.** Better for many logs at once, but needs installing.
3. **Live alerts in the robot code.** Warns during a match, but cannot see the Driver Station log and adds work to the robot loop.

## What you see

```
 Drop logs here            Robot log:  akit_..._q12.wpilogxz     OK
                           DS log:     (name).wpilog             OK, clocks lined up

 3 serious   4 warnings   2 notes

 SERIOUS   Teleop 0:42   Battery dipped to 6.6 V for 0.4 s
                         Drawing most: Front_Left Drive 38 A, Shooter 35 A
 SERIOUS   Teleop 0:43   Lost connection to the robot for 2.1 s
                         Happened within 2 s of the battery dip
 WARNING   whole match   Front Camera: 64% of results rejected
                         High Ambiguity 71, Distance from Tag 40, Invalid Location 6

 Could not check
   Motor disconnects: the robot code does not log this, so only frozen values were checked
   Power distribution board: not in the robot log
```

(Example values, not real data.) Opening an item shows a small graph of the values around that moment and the limit that was crossed. You can filter by severity and by group (CAN, vision, power, connection, code). Items close together stay separate but point at each other, worded as "happened within 2 s of", never "caused by".

## Files it reads

| File | From |
| --- | --- |
| `.wpilogxz`, `.wpilog` | AdvantageKit. The 2027 version compresses by default (`.wpilogxz`). |
| `.wpilog` | The 2027 FIRST Driver Station |
| `.dslog` + `.dsevents` | The older NI Driver Station (up to 2026) |

- Either log works alone. Checks that need the other one go under "Could not check".
- The page tells a robot log from a Driver Station log by the fields inside, not the file name.
- (Added while building) The robot log can miss part of the match, because the robot lost power or its code restarted. For the enabled time it does not cover, battery dips, brownouts and CAN usage are read from the Driver Station log, as items of their own that say why. If the clocks cannot be lined up, that is all of the Driver Station log. When more than 2 s is missing, a message says how much, because motors, vision and alerts were not checked there.
- (Added while building) Fields of the Driver Station log that cannot be decoded are listed under "Could not check", and no check then says that the log does not record them. Its own alerts are not read yet, which is listed too.
- One run at a time. Adding a second robot log replaces the first and says so.
- Field names can start with `/` or `NT:/AdvantageKit/`. The second form is what logs recorded through AdvantageScope use, including the team's older test logs.
- A log cut off at the end (robot lost power) is read up to the cut, with a note.

**Lining up the clocks:** the two logs use different clocks. The page matches the moments the robot was enabled, disabled or changed mode in both logs. If there is no confident match, it says so, shows both lists and links nothing between the logs. (Added while building) Logs that contradict each other are never lined up. If only one moment matches, as after a mid-match code restart, the times are lined up but nothing is linked. If the two logs state different match numbers, the page says they are from different matches.

## Checks

Unless stated, checks count only time when the robot was enabled. Limits are starting values, kept together in one settings file, to be tuned with real logs.

| Check | Warning | Serious | Source |
| --- | --- | --- | --- |
| CAN usage, per port | above 70% for 0.5 s | above 90% for 0.5 s | `SystemStats/Network/CAN<n>/Utilization`, `SystemStats/CANBus/Utilization` on logs until 2026 (one bus; added while building), DS `CanBusUtilizations/<n>` or old DS CAN usage. Values on logs until 2026 that never go above 1 are taken as a share, others as percent (added while building) |
| CAN errors | error count or fault count goes up | port goes down after being up | `SystemStats/Network/CAN<n>/...`, `FaultCounts/CANBus...` |
| CAN errors on logs until 2026 (added while building) | transmit full count goes up, or a receive or transmit error count reaches 96 | bus off count goes up | `SystemStats/CANBus/OffCount`, `TxFullCount`, `ReceiveErrorCount`, `TransmitErrorCount` |
| Camera disconnected | any drop | 2 s or more, or never connected | `Camera/<name>/IsConnected` |
| Vision results rejected, per camera | over 50% | over 80% | `RealOutputs/Vision/<name>/Accepted Poses`, `Rejected Poses`, `Rejected Reason` |
| Battery dip | below 8 V | below 7 V, or any brownout | `SystemStats/BatteryVoltage`, `Faults/Brownout`, DS battery and brownout |
| Battery before first enable | below 12.3 V | none | battery voltage while disabled |
| Total motor current | above 180 A for 1 s | none | sum of `Motors/*/CurrentDraw` |
| One motor working harder than its partners | average power over 1.5 times the median of its group | none | `Motors/*/PowerDraw` |
| Motor without power (added while building) | supply voltage reads 0 for all enabled time while another motor has power | none | `Motors/*/VoltageInput` |
| Motor hot | above 70 C | above 90 C | `Motors/*/Temperature` |
| Motor values frozen | no value changes for 2 s while the motor was running and other motors change | none | all measured `Motors/<name>/*` fields |
| Motor fault text | any new fault | none | `Motors/*/CurrentFaults` (Spark only) |
| Connection | delay above 50 ms or packet loss above 10%, for 1 s | connection lost. Only a note when it starts later than 1 s after the robot is disabled (added while building) | Driver Station log |
| Robot code stopped | none | crash or code not ready | DS `ProgramCrashInfo`, `HasUserCodeReady`, old DS events |
| Slow loops | over 5% of loops above 25 ms | none | `RealOutputs/LoggedRobot/FullCycleMS`; without it, "Could not check" gives the number of loop overrun warnings in the console (added while building) |
| Your code's alerts | medium alerts | high alerts | `RealOutputs/Alerts/...`, `RealOutputs/AlertGroups/...`, and until 2026 any `RealOutputs/<group>` whose `.type` is `Alerts` (added while building) |
| Console errors | any, identical ones grouped with a count | none | DS console and `RealOutputs/Console`, both when both are there (added while building) |
| Swerve encoder magnet | orange | red or invalid | `SwerveModule/*/MagentHleath` (spelled this way in the robot code; accept `MagnetHealth` too) |

Details that matter:

- **Rejected vision results.** "Spinning Too Fast" is shown but left out of the percentage, because the robot code rejects those on purpose. Needs at least 20 results before it judges. Older logs have no reasons, so only the percentage is shown.
- **Counting.** AdvantageKit writes a value only when it changes. (planning) Vision results are counted from the accepted and rejected pose lists, which change with every frame. The reason text is not written again when it stays the same, so it must not be counted on its own.
- **Battery dips** list the three motors drawing the most current: each motor's highest during the dip and 0.1 s either side (added while building). The TalonFX current values update 10 times a second, so very short spikes can be missed; the page says this. Dips less than 1 s apart count as one (added while building, after trying the older logs): one motor pulsing gave 48 and 102 dips, which read as that many separate problems.
- **Motor groups** are motors whose names match once front/back, left/right and numbers are removed, for example the four "Drive Motor"s. A group needs at least three motors.
- **Frozen values** are worded as "may have disconnected". (Added while building) They count only if the last values show the motor working (1 V, 10% duty or 1 A) or its supply voltage reads 0. On the team's older logs, stopped motors that simply held still gave five false alarms. A motor that disconnects while stopped is therefore not detected, and the page says so.
- **One problem, one item.** A camera drop that also raises its own "Disconnected" alert appears once.
- **Packet loss on 2027 logs** (planning): the new Driver Station logs a lost packet number, but we could not confirm what it counts. Until a real log settles it, the page lists it under "Could not check". Delay and lost connection are still checked.
- **Losing the connection** (added while building) disables the robot, so a drop that starts up to 1 s after the robot is disabled still counts, and it is timed in full. Robot code that looks stopped within 1 s of a lost connection belongs to that drop; anything beyond that is its own item. A later drop is a note, "Lost connection for 8.0 s while disabled": teams switch the robot off and swap batteries between practice runs in one log. If it is still going when the robot is next enabled, the part from there on counts as a normal lost connection.
- **Crashes, alerts and console errors** (added while building) count over the whole log, because a crash ends the enabled time. An alert or console error that was over before the first enable is only a note, because a robot that is starting up shows many of them, like a camera that is not connected yet. "Failed to open output log file" stays a warning.
- **Console errors from both logs** (added while building) are merged by their text, so that adding a file never removes one. An error close to a crash belongs to the crash only when the texts are the same.
- **Current that is not a number** (added while building) counts as 0. The robot code divides by the supply voltage, so a Spark that drops out logs infinite current.
- **Repeats** of the same problem become one item with a count and the worst case.

## How it is built (our calls)

- TypeScript, built into a single HTML file, `apps/log-checker/log-checker.html`. The built file is committed, so using it means downloading one file and double-clicking.
- Reading and checking run in the background so the page does not freeze.
- Four separate parts: file readers, one common format for the data, the checks, and the page. Each check is its own small piece, so the team can add one without touching the rest.
- `.wpilogxz` files are unpacked with the MIT-licensed `xz-decompress`, built into the page.
- The old and new Driver Station formats are not officially documented. AdvantageScope's BSD-licensed readers are the reference; anything copied keeps its licence notice.
- English only.

## Testing

- Small made-up logs created by the tests: at least one that triggers and one that does not trigger each check, plus cut-off files, a missing log and clocks that cannot be matched.
- The team's older test logs in the BaseRobotSystemCore repo, run by hand. Measured while enabled: the three "Shooter Robot B" logs drop to 6.79 V, 6.66 V and 7.67 V, so they must show two serious battery dips and one warning. The seven "SysID Checks/RobotA" logs stay at 8.8 V or above, so they must show no battery dip.
- The page is tested in a real browser, opened as a local file with no network.

**Not provable yet:** no real 2027 robot log or Driver Station log has been available. Those readers follow AdvantageKit's and AdvantageScope's source code. Until a real pair has been tried, the README must say so. This repo is public, so match logs are not committed.

## Gaps in the robot code

These are separate changes in BaseRobotSystemCore. The page works without them but checks more with them.

- Log a "connected" value for each motor. TalonFX motors currently log neither faults nor disconnects.
- Turn on AdvantageKit's power distribution logging.
- Vision is not started in the base code yet, and PhotonLib has no 2027 release, so the vision checks need a season's code to have anything to read.

## Left to the builder

Page styling, graph drawing, the exact build tool, and how the settings file is laid out.
