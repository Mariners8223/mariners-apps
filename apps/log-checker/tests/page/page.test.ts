import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { healthyRobotLog, flagAfterVoltage, oddDsLog, oddRobotLog } from "../support/match.ts";
import { dsLog, robotLog } from "../support/runs.ts";

const PAGE = new URL("../../log-checker.html", import.meta.url).href;
const WAIT = 10_000;

const robot = { name: "robot.wpilog", data: oddRobotLog() };
const ds = { name: "ds.wpilog", data: oddDsLog() };
const healthy = { name: "healthy.wpilog", data: healthyRobotLog() };
const photo = { name: "photo.jpg", data: Uint8Array.of(0xff, 0xd8, 0xff, 0xe0) };
const packed = {
  name: "packed.wpilogxz",
  data: new Uint8Array(readFileSync(new URL("../fixtures/robot.wpilogxz", import.meta.url))),
};

let browser: Browser;
let context: BrowserContext;
let page: Page;
let requests: string[];
let errors: string[];

beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
}, 60_000);
afterAll(() => browser?.close());

beforeEach(async () => {
  context = await browser.newContext({ offline: true });
  requests = [];
  errors = [];
  context.on("request", (request) => {
    if (!/^(data|blob):/.test(request.url()) && request.url() !== PAGE) requests.push(request.url());
  });
  page = await context.newPage();
  page.setDefaultTimeout(WAIT);
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(PAGE);
});

// Holds for every test: the page is silent and asks the network for nothing.
afterEach(async () => {
  await context.close();
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

type TestFile = { name: string; data: Uint8Array };

/** Drops files on an element, all at the same moment. */
async function drop(files: TestFile[], on = "body") {
  const sent = files.map(({ name, data }) => ({ name, base64: Buffer.from(data).toString("base64") }));
  await page.evaluate(
    async ({ sent, on }) => {
      const transfer = new DataTransfer();
      for (const { name, base64 } of sent) {
        const bytes = await (await fetch(`data:application/octet-stream;base64,${base64}`)).arrayBuffer();
        transfer.items.add(new File([bytes], name, { lastModified: 1 }));
      }
      document.querySelector(on)!.dispatchEvent(
        new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
      );
    },
    { sent, on },
  );
}

const items = () => page.locator("#items > li:visible");
const item = (title: string) => page.locator("#items > li").filter({ has: page.locator(".title", { hasText: title }) });
const fileRow = (name: string) => page.locator("#files li").filter({ hasText: name });
const checkbox = (name: RegExp) => page.getByRole("checkbox", { name });
const text = (selector: string) => page.locator(selector).innerText();
const seen = (what: string | RegExp) => page.getByText(what).first().waitFor();
const widerThanScreen = () =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe("a robot log and a Driver Station log", () => {
  beforeEach(async () => {
    await drop([robot, ds]);
    await items().first().waitFor();
  });

  test("the battery dip comes first and both files are OK", async () => {
    const first = await items().first().innerText();
    expect(first).toContain("Battery dipped to 6.6 V for 0.4 s");
    expect(first).toMatch(/serious/i);
    expect(first).toContain("Teleop 0:42");
    expect(await fileRow("robot.wpilog").innerText()).toMatch(/Robot log[^]*OK/);
    expect(await fileRow("ds.wpilog").innerText()).toMatch(/Driver Station log[^]*OK, clocks lined up/);
  });

  test("opening an item shows its graph with the limit and the period", async () => {
    const dip = item("Battery dipped");
    await dip.locator("summary").first().click();
    const graph = dip.locator("svg").first();
    await graph.waitFor();
    // A serious dip crossed both limits.
    expect(await graph.locator(".limit-name").allTextContents()).toEqual(["warning limit 8 V", "serious limit 7 V"]);
    expect(await graph.locator(".limit").count()).toBe(2);
    expect(await graph.locator(".period").count()).toBe(1);
    // Steps, not slopes: only level and upright strokes.
    expect(await graph.locator(".line").getAttribute("d")).toMatch(/^M[\d.,-]+([HV][\d.-]+)+$/);
    // The three motors drawing the most share a second graph, never the same axis as the voltage.
    expect(await dip.locator("svg").count()).toBe(2);
    expect(await dip.locator("svg").nth(1).locator(".line").count()).toBe(3);
  });

  test("the values can also be read as a table", async () => {
    const dip = item("Battery dipped");
    await dip.locator("summary").first().click();
    await dip.getByText("Show the numbers").first().click();
    expect(await dip.locator("table").first().innerText()).toContain("6.6");
  });

  test("a filter hides items and leaves the counts alone", async () => {
    const counts = await text("#counts");
    expect(counts).toMatch(/\d+ serious/);
    expect(await page.getByRole("checkbox", { checked: true }).count()).toBe(9);
    await checkbox(/^Power/).uncheck();
    expect(await item("Battery dipped").isVisible()).toBe(false);
    expect(await item("Lost connection").isVisible()).toBe(true);
    expect(await text("#counts")).toBe(counts);
    await checkbox(/^Serious/).uncheck();
    expect(await item("Lost connection").isVisible()).toBe(false);
  });

  test("filters that hide everything say so", async () => {
    for (const severity of [/^Serious/, /^Warning/, /^Note/]) await checkbox(severity).uncheck();
    expect(await items().count()).toBe(0);
    expect(await text("#shown")).toMatch(/filters hide all \d+ items/i);
    expect(await text("main")).not.toContain("Nothing odd");
    await page.getByRole("button", { name: "Show all" }).click();
    expect(await items().count()).toBeGreaterThan(0);
    expect(await checkbox(/^Serious/).isChecked()).toBe(true);
  });

  test("a related item can be reached, also when a filter hides it", async () => {
    await checkbox(/^Connection/).uncheck();
    await item("Battery dipped").locator("summary").first().click();
    await item("Battery dipped").getByRole("link", { name: /Happened within 2 s of: Lost connection/ }).click();
    const target = item("Lost connection");
    expect(await target.locator("details").first().getAttribute("open")).not.toBeNull();
    expect(await checkbox(/^Connection/).isChecked()).toBe(true);
    await expect.poll(() => target.evaluate((li) => {
      const { top } = li.getBoundingClientRect();
      return top >= 0 && top < innerHeight;
    })).toBe(true);
    expect(await target.evaluate((li) => li.contains(document.activeElement))).toBe(true);
  });

  test("could not check lists the power board and ignores the filters", async () => {
    await checkbox(/^Power/).uncheck();
    expect(await page.getByRole("region", { name: "Could not check" }).innerText()).toContain("Power board");
  });

  test("a repeated problem says that the worst one is shown", async () => {
    expect(await item("Back Camera disconnected").innerText()).toContain("2 times, worst one shown");
    expect(await item("Console error").innerText()).toContain("6 times, first one shown");
    // These count something else than moments with a worst one.
    expect(await item("results rejected").innerText()).toMatch(/\d+ of \d+ results were rejected/);
    const errors = await item("CAN port 0 errors went up by 48").innerText();
    expect(errors).toContain("It went up 5 times. The biggest jump, by 28, is shown");
    for (const title of ["results rejected", "CAN port 0 errors"]) {
      expect(await item(title).innerText()).not.toContain("worst one shown");
    }
  });

  test("raw console text stays out of the list", async () => {
    const error = item("Console error");
    expect(await error.innerText()).not.toContain("Scheduler.java");
    await error.locator("summary").first().click();
    expect(await error.locator("pre").innerText()).toContain("Scheduler.java:414");
    expect(await error.locator("svg").count()).toBe(0);
  });

  test("a whole-match graph shows what its title says, with a gap while disabled", async () => {
    const rejected = item("results rejected");
    await rejected.locator("summary").first().click();
    const percent = Number.parseFloat(/(\d+)% of results/.exec(await rejected.innerText())![1]);
    await rejected.getByText("Show the numbers").click();
    await rejected.locator("tbody tr").first().waitFor();
    const rows = await rejected.locator("tbody tr").allInnerTexts();
    const drawn = rows.slice(1).map((row) => Number.parseFloat(row.split("\t")[1]));
    // 15 s of auto and 135 s of teleop.
    expect(drawn).toHaveLength(30);
    for (const value of drawn) expect(Math.abs(value - percent)).toBeLessThan(3);
    expect(rows[1]).toContain("0:10 to 0:15");
    // One stroke for auto and one for teleop.
    expect((await rejected.locator("path.line").getAttribute("d"))!.match(/M/g)).toHaveLength(2);
    const box = (await rejected.locator("svg").boundingBox())!;
    const readAt = async (sec: number) => {
      // The plot starts right of the axis numbers, so aim by the known strokes instead of a fixed place.
      const [autoStart, teleopEnd] = await rejected.locator("path.line").evaluate((path) => {
        const { x, width } = (path as SVGPathElement).getBBox();
        return [x, x + width];
      });
      await page.mouse.move(box.x + autoStart + ((sec - 10) / 153) * (teleopEnd - autoStart), box.y + 80);
      return rejected.locator(".key").innerText();
    };
    expect(await readAt(60)).toMatch(/6\d(\.\d)?%/);
    expect(await readAt(26.5)).toContain("no value");
  });

  test("a graph with values left out says so, in the caption and in the table", async () => {
    const hot = item("Front Right Drive Motor reached");
    await hot.locator("summary").first().click();
    await hot.getByText("Show the numbers").click();
    await hot.locator("tbody tr").first().waitFor();
    expect(await hot.locator("figcaption").innerText()).toContain("some were left out");
    expect(await hot.locator(".numbers").innerText()).toContain("some were left out");
    // A normal window has room for every value.
    for (const title of ["results rejected", "Battery dipped"]) {
      await item(title).locator("summary").first().click();
      await item(title).locator("svg").first().waitFor();
      expect(await item(title).innerText()).not.toContain("left out");
    }
  });

  test("everything works by keyboard", async () => {
    const focused = (locator: Locator) => locator.evaluate((node) => node === document.activeElement);
    const outlined = () => page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle !== "none");
    const press = (key: string) => page.keyboard.press(key);
    /** Tabs on until it gets there. Fails when it never does. */
    const tabTo = async (locator: Locator) => {
      for (let i = 0; i < 60; i++) {
        await press("Tab");
        if (await focused(locator)) return expect(await outlined()).toBe(true);
      }
      throw new Error("Tab never reached it");
    };
    await page.locator("#choose").focus();

    await tabTo(checkbox(/^Connection/));
    await press("Space");
    expect(await item("Lost connection").isVisible()).toBe(false);

    const dip = item("Battery dipped");
    await tabTo(dip.locator("summary").first());
    await press("Enter");
    await dip.locator("svg").first().waitFor();
    await tabTo(dip.getByRole("link", { name: /Lost connection/ }));
    await press("Enter");
    // The link turns the filter back on and moves to the item.
    expect(await focused(item("Lost connection").locator("summary").first())).toBe(true);
    expect(await checkbox(/^Connection/).isChecked()).toBe(true);

    await checkbox(/^Serious/).focus();
    await press("Space");
    await tabTo(page.getByRole("button", { name: "Show all" }));
    await press("Enter");
    expect(await item("Battery dipped").isVisible()).toBe(true);
    expect(await focused(checkbox(/^Serious/))).toBe(true);
  });

  test("only a filter that is off looks off", async () => {
    const colour = (name: RegExp) => checkbox(name).evaluate((box) => getComputedStyle(box.parentElement!).color);
    const on = await colour(/^Power/);
    await checkbox(/^Vision/).uncheck();
    expect(await colour(/^Vision/)).not.toBe(on);
    expect(await colour(/^Power/)).toBe(on);
    expect(on).toBe(await page.evaluate(() => getComputedStyle(document.body).color));
  });

  test("nothing scrolls sideways at 390 px", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await widerThanScreen()).toBe(0);
    for (const title of ["Battery dipped", "Console error", "results rejected"]) {
      await item(title).locator("summary").first().click();
    }
    await page.locator("svg").first().waitFor();
    await page.getByText("Show the numbers").first().click();
    await page.getByText("Licences", { exact: true }).click();
    expect(await widerThanScreen()).toBe(0);
  });

  test("start over clears the page and the filters", async () => {
    await checkbox(/^Power/).uncheck();
    await page.getByRole("button", { name: "Start over" }).click();
    expect(await page.locator("#files li").count()).toBe(0);
    expect(await page.locator("#report").isVisible()).toBe(false);
    await drop([robot]);
    await item("Battery dipped").waitFor();
    expect(await page.getByRole("checkbox", { checked: true }).count()).toBe(9);
  });
});

describe("files", () => {
  test("a photo is named as unreadable, and a good log still works afterwards", async () => {
    await drop([photo]);
    await fileRow("photo.jpg").waitFor();
    expect(await fileRow("photo.jpg").innerText()).toContain("Not a log this page can read");
    expect(await text("main")).not.toContain("Nothing odd");
    await drop([robot]);
    await items().first().waitFor();
    expect(await fileRow("photo.jpg").isVisible()).toBe(true);
    expect(await fileRow("robot.wpilog").innerText()).toContain("OK");
  });

  test("a file dropped later is added to the ones already there", async () => {
    await drop([robot]);
    await items().first().waitFor();
    await drop([ds]);
    await fileRow("ds.wpilog").waitFor();
    expect(await fileRow("robot.wpilog").innerText()).toContain("OK");
    expect(await item("Lost connection").count()).toBe(1);
  });

  test("the same file again does not pile up", async () => {
    await drop([robot]);
    await items().first().waitFor();
    await drop([robot, ds]);
    await fileRow("ds.wpilog").waitFor();
    expect(await page.locator("#files li").count()).toBe(2);
  });

  test("drops that overlap show only the newest result", async () => {
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      new MutationObserver(() => seen.push(document.querySelector("#files")!.textContent!)).observe(
        document.querySelector("#files")!,
        { childList: true },
      );
    });
    await Promise.all([drop([robot]), drop([ds])]);
    await fileRow("ds.wpilog").waitFor();
    expect(await fileRow("robot.wpilog").count()).toBe(1);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen.length)).toBe(1);
  });

  test("the file button works too", async () => {
    await page.locator("input[type=file]").setInputFiles([
      { name: healthy.name, mimeType: "", buffer: Buffer.from(healthy.data) },
    ]);
    await seen("Nothing odd found in what could be checked");
  });

  test("a compressed log is unpacked", async () => {
    await drop([packed]);
    await fileRow("packed.wpilogxz").waitFor();
    expect(await fileRow("packed.wpilogxz").innerText()).toContain("OK");
  });

  test("a file dragged from the computer and dropped beside the drop area is read, not opened", async () => {
    const folder = mkdtempSync(join(tmpdir(), "log-checker-"));
    try {
      const path = join(folder, healthy.name);
      writeFileSync(path, healthy.data);
      const { width, height } = page.viewportSize()!;
      const browserInput = await context.newCDPSession(page);
      for (const type of ["dragEnter", "dragOver", "drop"] as const) {
        const data = { items: [], files: [path], dragOperationsMask: 1 };
        await browserInput.send("Input.dispatchDragEvent", { type, x: width - 5, y: height - 5, data });
      }
      await seen("Nothing odd found in what could be checked");
      expect(page.url()).toBe(PAGE);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });
});

describe("what it says", () => {
  test("a healthy log is not called healthy", async () => {
    await drop([healthy]);
    await seen("Nothing odd found in what could be checked");
    expect(await text("main")).toContain("does not mean the robot is healthy");
    expect(await page.getByRole("region", { name: "Could not check" }).isVisible()).toBe(true);
  });

  test("a robot that was never enabled is said above the list", async () => {
    await drop([{ name: "off.wpilog", data: robotLog(() => {}, []) }]);
    await seen(/never enabled in this log/);
  });

  test("graphs with one value or none are still explained", async () => {
    const teleop = (start: number, end: number) => [{ start, end, mode: "teleop" as const }];
    const camera = robotLog((w) => {
      w.put("/Camera/Back Camera/IsConnected", "boolean", 0, false);
      w.put("/SystemStats/BatteryVoltage", "double", 0, 12.6);
    });
    // Its clock cannot be lined up, so this brownout has no voltage to go with it.
    const brownout = dsLog((w) => {
      w.put("DS:/Dscomm/Status/Robot/StatusWord/brownout", "boolean", 0, false);
      w.put("DS:/Dscomm/Status/Robot/StatusWord/brownout", "boolean", 9, true);
      w.put("DS:/Dscomm/Status/Robot/StatusWord/brownout", "boolean", 10, false);
    }, teleop(5, 12));
    await drop([{ name: "robot.wpilog", data: camera }, { name: "ds.wpilog", data: brownout }]);

    const one = item("Back Camera never connected");
    await one.locator("summary").first().click();
    expect(await one.locator("svg .line").getAttribute("d")).toMatch(/^M[\d.,]+H[\d.]+$/);
    expect(await one.locator(".when").innerText()).toMatch(/^Teleop 0:00\s+Robot log\s+Vision$/);

    const none = item("Brownout");
    await none.locator("summary").first().click();
    expect(await none.locator(".body").innerText()).toContain("The log has no values around this moment");
    expect(await none.locator("svg").count()).toBe(0);
    await seen(/nothing is linked between them/);
  });

  test("a graph stops where its log ends", async () => {
    await drop(flagAfterVoltage(47.98));
    const late = item("Brownout");
    await late.locator("summary").first().click();
    const graph = late.locator("svg");
    expect(await graph.textContent()).toContain("The Driver Station log ends here");
    const right = (selector: string) => graph.locator(selector).evaluate((node) => {
      const { x, width } = (node as SVGGraphicsElement).getBBox();
      return x + width;
    });
    expect(Math.abs((await right(".line")) - (await right(".log-end")))).toBeLessThan(0.2);
    const shaded = (await graph.locator(".period").boundingBox())!;
    expect(await right(".line")).toBeLessThan(await graph.locator(".period").evaluate((node) => (node as SVGRectElement).x.baseVal.value));
    await page.mouse.move(shaded.x + shaded.width / 2, shaded.y + 50);
    expect(await late.locator(".key").innerText()).toContain("no value");
    await late.getByText("Show the numbers").click();
    await late.locator("tbody tr").first().waitFor();
    expect((await late.locator("tbody tr").allInnerTexts()).at(-1)).toMatch(/^-3\.02 s\s+The Driver Station log ends here$/);
  });

  test("notes are explained, and an opened item lists every text of its group", async () => {
    const data = healthyRobotLog((w) => {
      w.put("/RealOutputs/Alerts/warnings", "string[]", 0, ["Front Camera Disconnected"]);
      w.put("/RealOutputs/Alerts/warnings", "string[]", 8, []);
      w.put("/RealOutputs/Alerts/errors", "string[]", 50, [1, 2, 3, 4, 5, 6, 7].map((n) => `CAN device ${n} not found`));
    });
    await drop([{ name: "robot.wpilog", data }]);
    const group = item("CAN device 1");
    expect(await group.innerText()).toContain("and 4 more");
    expect(await group.innerText()).not.toContain("CAN device 7");
    await group.locator("summary").first().click();
    expect(await group.locator("pre").innerText()).toMatch(/CAN device 1 not found[^]*CAN device 7 not found/);
    expect(await item("Front Camera Disconnected").innerText()).toMatch(/note/i);
    await seen(/A note is something small/);
    await page.getByRole("button", { name: "Start over" }).click();
    await drop([healthy]);
    await seen("Nothing odd found in what could be checked");
    expect(await text("main")).not.toContain("A note is something small");
  });

  test("text from a log is never read as HTML", async () => {
    const bad = "<img src=x onerror=alert(1)>";
    const data = healthyRobotLog((w) => {
      w.put("/RealOutputs/Alerts/errors", "string[]", 40, [bad]);
      w.put("/RealOutputs/Alerts/errors", "string[]", 50, []);
    });
    await drop([{ name: `${bad}.wpilog`, data }]);
    await item(bad).waitFor();
    expect(await page.locator("main img").count()).toBe(0);
  });

  test("the licences travel with the page", async () => {
    await page.getByText("Licences", { exact: true }).click();
    const shown = await page.locator("#licences pre").textContent();
    // Git may have changed the line ends on Windows.
    const file = readFileSync(new URL("../../THIRD-PARTY.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    expect(shown).toBe(file);
    expect(await text("footer")).toMatch(/nothing leaves (this|your) computer/i);
  });
});

test("a crash while checking is explained, and the next drop still works", async () => {
  await page.evaluate(() => {
    const Real = window.Worker;
    let first = true;
    // Stands in for a worker that dies, which no log is known to cause.
    window.Worker = class extends Real {
      override postMessage(message: unknown) {
        if (first) this.dispatchEvent(new ErrorEvent("error", { cancelable: true }));
        else super.postMessage(message);
        first = false;
      }
    };
  });
  await drop([robot]);
  await seen(/Something went wrong/);
  expect(await text("#problem")).toContain("robot.wpilog");
  await drop([healthy]);
  await seen("Nothing odd found in what could be checked");
  expect(await page.locator("#problem").isVisible()).toBe(false);
  // The file that broke it is not tried again.
  expect(await fileRow("robot.wpilog").count()).toBe(0);
});
