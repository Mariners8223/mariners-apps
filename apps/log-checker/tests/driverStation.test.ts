import { describe, expect, test } from "vitest";
import { driverStationCheck } from "../src/checks/driverStation.ts";
import { limits } from "../src/limits.ts";
import { buildReport } from "../src/report.ts";
import { loadRun } from "../src/run/load.ts";
import { dsevents, dslog, event, record } from "./support/niWriter.ts";
import { dsRun, robotRun } from "./support/runs.ts";
import type { WpilogWriter } from "./support/wpilogWriter.ts";

const DS = "DS:/Dscomm/";
const check = async (build: (w: WpilogWriter) => void) => driverStationCheck.run(await dsRun(build), limits).skipped;
/** A message whose description is not in the log. */
const unreadable = (w: WpilogWriter, name: string) =>
  w.put(DS + name, "proto:mrc.proto.New", 30, new Uint8Array([8, 1]));

describe("fields that cannot be read", () => {
  test("are listed, with what they hold", async () => {
    const skipped = await check((w) => {
      unreadable(w, "Status");
      unreadable(w, "Console/ErrorInfo");
      unreadable(w, "Console/ProgramCrashInfo");
      unreadable(w, "Somewhere/Else");
      w.put(`${DS}Status/Things`, "struct:Thing[]", 30, new Uint8Array(8));
    });
    expect(skipped).toEqual([
      { group: "connection", what: "Status in the Driver Station log", why: "This page could not read it. It holds the battery, CAN, the connection and whether the robot code runs" },
      { group: "code", what: "Console/ErrorInfo in the Driver Station log", why: "This page could not read it. It holds the console errors" },
      { group: "code", what: "Console/ProgramCrashInfo in the Driver Station log", why: "This page could not read it. It holds the robot code crashes" },
    ]);
  });

  test("a field that was read in part says so", async () => {
    const skipped = await check((w) => {
      w.put(`${DS}Status/Power/Battery`, "double", 0, 12.6);
      unreadable(w, "Status");
    });
    expect(skipped[0].why).toMatch(/^This page could not read all of it\. /);
  });

  test("no check says that the log does not record them", async () => {
    const { skipped } = buildReport(await dsRun((w) => {
      unreadable(w, "Status");
      unreadable(w, "Console/ErrorInfo");
      unreadable(w, "Console/ProgramCrashInfo");
    }));
    const why = (what: string) => skipped.find((entry) => entry.what === what)?.why;
    for (const what of ["Battery voltage", "Brownouts", "CAN usage", "Lost connection", "Connection delay", "Robot code ready", "Console errors"]) {
      expect(why(what), what).toBe("The Driver Station log has it, but this page could not read it");
    }
  });
});

test("Driver Station alerts are listed when the log has them", async () => {
  const LINE = { group: "code", what: "Driver Station alerts", why: "The log has them, but this page does not read them yet" };
  expect(await check((w) => w.put(`${DS}Alerts/Radio/0/slow/text`, "string", 30, "Radio is slow"))).toEqual([LINE]);
  expect(await check((w) => unreadable(w, "Alerts/Radio"))).toEqual([LINE]);
});

test("the older Driver Station's messages are read by guessing their wording, which is said", async () => {
  const files = [{ name: "a.dslog", data: dslog(1000, record()) }];
  expect(driverStationCheck.run((await loadRun(files)).run, limits).skipped).toEqual([]);
  files.push({ name: "a.dsevents", data: dsevents(1000, event(1000, "hello")) });
  expect(driverStationCheck.run((await loadRun(files)).run, limits).skipped).toEqual([
    {
      group: "code",
      what: "Some errors and crashes in the .dsevents file",
      why: "We have never seen a real one, so this page guesses how errors and crashes are worded and can miss some",
    },
  ]);
});

test("a normal log, or none, lists nothing", async () => {
  expect(await check((w) => w.put(`${DS}Status/Power/Battery`, "double", 0, 12.6))).toEqual([]);
  expect(driverStationCheck.run(await robotRun(() => {}), limits)).toEqual({ findings: [], skipped: [] });
});
