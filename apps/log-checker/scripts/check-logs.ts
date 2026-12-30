/** Prints what the page shows, for logs on disk. See the README for how to run it. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { countsText, GROUPS, howOften, LOG_NAMES, NOTE_HELP, SEVERITIES } from "../src/page/render.ts";
import { buildReport, type Report } from "../src/report.ts";
import { type FileStatus, type InputFile, loadRun } from "../src/run/load.ts";

const USAGE = "Usage: npm run check-logs -- <a folder of logs, or the log files of one run>";
const ROBOT_LOG = /\.(wpilog|wpilogxz)$/i;

// npm runs scripts in the app folder. Paths are meant from where the command was typed.
const from = process.env.INIT_CWD ?? process.cwd();

async function main(args: string[]): Promise<number> {
  if (args.length === 0) {
    console.error(USAGE);
    return 1;
  }
  const folders: string[] = [];
  const files: string[] = [];
  for (const arg of args) {
    const found = statSync(resolve(from, arg), { throwIfNoEntry: false });
    if (found === undefined) {
      console.error(`Cannot open ${arg}`);
      return 1;
    }
    (found.isDirectory() ? folders : files).push(arg);
  }

  let read = false;
  // Files given by name are one run, the way the page takes them.
  if (files.length > 0) {
    const result = await check(files.map((file) => resolve(from, file)));
    read = show(result.files, result.report);
  }
  for (const folder of folders) read = (await checkFolder(folder)) || read;
  return read ? 0 : 1;
}

/** Each robot log on its own: the logs in a folder are seldom from one run. */
async function checkFolder(folder: string): Promise<boolean> {
  const root = resolve(from, folder);
  const logs = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => ROBOT_LOG.test(name) && statSync(join(root, name)).isFile())
    .sort();
  if (logs.length === 0) console.log(`No .wpilog or .wpilogxz files in ${folder}`);

  let read = false;
  const others: string[] = [];
  for (const log of logs) {
    const path = join(root, log);
    const { files, report } = await check([path]);
    if (files[0].kind === "ds") {
      others.push(relative(root, path));
      continue;
    }
    console.log(`=== ${log} ===`);
    read = show(files, report) || read;
    console.log("");
  }
  if (others.length > 0) console.log(`Not a robot log, so not checked on its own: ${others.join(", ")}`);
  return read;
}

async function check(paths: string[]) {
  const input: InputFile[] = paths.map((path) => ({ name: basename(path), data: readFileSync(path) }));
  const { run, files } = await loadRun(input);
  return { files, report: buildReport(run) };
}

/** False when no file could be read. */
function show(files: FileStatus[], report: Report): boolean {
  for (const { name, message, kind } of files) {
    console.log(`${kind === undefined ? "Unknown file" : LOG_NAMES[kind]}  ${name}  ${message}`);
  }
  if (!files.some(({ ok }) => ok)) {
    console.log("None of these files could be read, so nothing was checked.");
    return false;
  }

  const { items, messages, skipped, aligned } = report;
  for (const message of messages) console.log(message);
  console.log(`\n${countsText(report)}`);
  if (items.length === 0) {
    console.log("\nNothing odd found in what could be checked");
    console.log("This does not mean the robot is healthy. The list below shows what could not be checked.");
  }
  if (items.some(({ severity }) => severity === "note")) console.log(NOTE_HELP);
  for (const item of items) {
    const { severity, when, group, source, title, detail, allTexts, related, count } = item;
    // Two clocks in one list: the same time in each log is then a different moment.
    const log = aligned ? [] : [LOG_NAMES[source]];
    console.log(`\n${[SEVERITIES[severity].name.toUpperCase(), when, ...log, GROUPS[group], title].join("  ")}`);
    // Nothing can be opened here, so the page's shorter list would hide the rest.
    const all = allTexts === undefined ? [] : [`All ${allTexts.length} texts from the log:`, ...allTexts];
    const lines = [...detail, ...all, ...(count > 1 ? [howOften(item)] : []), ...related.map(({ text }) => text)];
    for (const line of lines) console.log(`    ${line.replaceAll("\n", "\n    ")}`);
  }

  console.log("\nCould not check");
  if (skipped.length === 0) console.log("  Every check had what it needs.");
  for (const { what, why } of skipped) console.log(`  ${what}: ${why}`);
  return true;
}

process.exitCode = await main(process.argv.slice(2));
