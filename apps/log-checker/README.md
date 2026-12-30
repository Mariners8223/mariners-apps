# Log checker

A web page that looks through your robot's logs and lists anything odd, worst first. It works with no internet. Your logs never leave your computer.

## Use it

1. Get the file `log-checker.html`. It is in this folder. That one file is the whole app.
2. Double-click it. It opens in your web browser.
3. Drag your log files onto the page. You can also press **Choose files**.
4. Read the list. Click an item to see more, and a graph if it has one.
5. Press **Start over** before you check a different run.

Drop the logs from **one run** together: one robot log and one Driver Station log. Either one also works alone, but then fewer things can be checked.

### Which files, and where to find them

| Log | File names end in | Where it is |
| --- | --- | --- |
| Robot log (AdvantageKit) | `.wpilogxz` or `.wpilog` | On the robot, or on the USB stick plugged into it. AdvantageKit normally uses a folder called `logs`, and names files `akit_...`. |
| 2027 FIRST Driver Station log | `.wpilog` | On the Driver Station computer, in the Driver Station's own log folder. |
| Older Driver Station log (up to 2026) | `.dslog` and `.dsevents` (drop both) | On the Driver Station computer, in the Driver Station's own log folder. |

If you are not sure where a log folder is, check the Driver Station's settings or its log viewer, or ask a mentor.

If the page shows the error **Failed to open output log file**, the robot could not save its log. Check that the USB stick is plugged in and has space.

### What the words mean

- **Serious**: fix or understand this before the next match. Examples: the battery dipped below 7 V, the robot lost connection, the robot code crashed.
- **Warning**: not an emergency, but look at it. Examples: a hot motor, a high CAN usage, a low battery before the match.
- **Note**: something small that is often normal. Examples: a camera alert that was gone before the robot was first enabled, or a connection lost while disabled because someone switched the robot off.
- **Could not check**: read this every time. It lists what the page had no data for. An empty list of problems does **not** mean the robot is healthy.

If the robot log misses part of the match, because the robot lost power or its code restarted, the page says how much. For that part it checks the battery, brownouts and CAN usage in the Driver Station log instead. Those items say so.

"Happened within 2 s of" means two things happened close together. It does not mean one caused the other.

## Work on it

How the code fits together, and the rules that are easy to break, are in [AGENTS.md](AGENTS.md). It is written for AI agents, but it is just as useful for people.

You need [Node.js](https://nodejs.org) 22.18 or newer. Start in the top folder of the repository.

Go to the app's folder:

```bash
cd apps/log-checker
```

Install what it needs:

```bash
npm ci
```

Run the tests:

```bash
npm test
```

Build `log-checker.html` from the source code:

```bash
npm run build
```

Test the built page in a real browser. The first time, get the test browser:

```bash
npx playwright install chromium
```

Then run the page tests:

```bash
npm run test:page
```

### Check logs from the command line

`check-logs` prints what the page would show. This checks a small made-up log that comes with the tests:

```bash
npm run check-logs -- tests/fixtures/robot.wpilogxz
```

Give it a folder, and it checks every robot log in that folder and the folders inside it, each one on its own:

```bash
npm run check-logs -- tests/fixtures
```

Swap in your own path. Put quotes around a path that has spaces. If you name several files instead of a folder, they are treated as one run, just like on the page.

## Change a limit

Every number the checks compare against is in `src/limits.ts`. For example, `battery.seriousV` is the voltage below which a dip is Serious.

1. Change the number in `src/limits.ts`.
2. Run `npm test`. Some tests use the old number on purpose. If one fails, make sure you meant the change, then update the test.
3. Run `npm run build`.
4. Commit both `src/limits.ts` and `log-checker.html`. If you forget the second one, the page keeps the old limit.

## Add a check

1. Make a new file in `src/checks/`, for example `gyro.ts`. A check looks like this:

   ```ts
   import type { Check } from "./types.ts";

   export const gyroCheck: Check = {
     id: "gyro",
     group: "drive",
     run(run, limits) {
       return { findings: [], skipped: [] };
     },
   };
   ```

2. Read values with `run.robot?.find("Field/Name")` or `run.ds?.find(...)`. Look at `swerve.ts` for a short, complete example.
3. Put what you found in `findings`. If the log does not have what you need, put that in `skipped`. Never just return nothing.
4. Put any number you compare against in `src/limits.ts`.
5. Add your check to the list in `src/checks/index.ts`.
6. Write tests in `tests/`. Test a log that should be reported and one that should not.
7. Run `npm test` and `npm run build`, and commit `log-checker.html` too.

## What we don't know yet

- We have **never tried it with a real 2027 robot log**, or with **any real Driver Station log**. Those parts follow the AdvantageKit and AdvantageScope source code. We tried it with our older practice logs, which were saved through AdvantageScope.
- AdvantageScope's documentation says the 2027 connection delay is in milliseconds. We have not seen it in a real log.
- The older Driver Station's error messages and match numbers are written from memory. The page can miss errors or crashes that are worded differently, and says so under "Could not check".
- A connection lost up to 1 s after the robot is disabled counts as Serious, because losing the connection disables the robot. After that it is only a note. The 1 s is a guess (`connection.lostAfterSec`).
- We think a Spark motor that drops out reads 0 V, and then logs infinite current. The page counts that current as 0. We have not confirmed it with a real motor.
- The page does not read the 2027 Driver Station's own alerts yet. It says so when the log has them.
- Currents above 31.9 A from a CTRE power board may be read wrong. No check uses them.
- The limits are starting values. Change them as we learn.
- If a log has no match number, two different matches with the same timing can line up as if they were one.
- The page has only been tested in Chromium. A 200 MB log used about 1.5 GB of memory.
- CAN on logs until 2026 has never been tried with real values: our older logs name the CAN fields but hold nothing in them. We don't know if usage is logged as 0 to 1 or as percent, so the page guesses.
- "Drawing most" shows each motor's highest current close to the dip. Motors report about 10 times a second, so a very short peak can still be missed.
- Loop overrun warnings in the console are not items in the list. Slow loops are only checked when the log has loop times. Without them, "Could not check" says how many warnings the console has.

## Code from others

Parts of this app come from other projects. Their licences are in [THIRD-PARTY.md](THIRD-PARTY.md). If you copy more code in, add its licence there.

What each check does and why is in [the design document](docs/2026-12-29-log-checker-design.md). Other decisions and the known issues are in [docs/decisions.md](docs/decisions.md).
