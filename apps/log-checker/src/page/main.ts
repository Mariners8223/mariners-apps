import licences from "../../THIRD-PARTY.md?raw";
import type { FileStatus, InputFile } from "../run/load.ts";
import type { Reply } from "../worker.ts";
import CheckWorker from "../worker.ts?worker&inline";
import { countsText, renderFiles, renderProblem, renderReport, resetFilters } from "./render.ts";
import "./style.css";

interface Dropped {
  file: File;
  /** Null when the browser could not open it. */
  data: Promise<Uint8Array | null>;
}

const UNOPENED = "Could not open this file. If it is a folder, drop the files inside it instead.";
const LEFT_OUT = "Left out, because something went wrong";

/** Every file on the page, oldest first. */
let dropped: Dropped[] = [];
/** The files of the last check that worked. */
let checked: Dropped[] = [];
/** Goes up with every check, so that an older one can see it is no longer wanted. */
let latest = 0;
let worker: Worker | undefined;

const get = (id: string) => document.getElementById(id)!;
const choose = get("choose") as HTMLInputElement;

function add(files: File[]) {
  if (files.length === 0) return;
  for (const file of files) {
    dropped = dropped.filter((old) => !isSame(old.file, file));
    const data = file.arrayBuffer().then(
      (buffer) => new Uint8Array(buffer),
      () => null,
    );
    dropped.push({ file, data });
  }
  void check();
}

function isSame(a: File, b: File): boolean {
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
}

async function check() {
  const turn = ++latest;
  stopWorker();
  const files = dropped;
  busy(true);
  say(files.length === 1 ? "Checking 1 file..." : `Checking ${files.length} files...`);

  const opened = await Promise.all(files.map(async ({ file, data }) => ({ name: file.name, data: await data })));
  if (turn !== latest) return;
  const reply = await askWorker(opened.filter((file): file is InputFile => file.data !== null));
  if (turn !== latest) return;
  stopWorker();
  busy(false);

  if ("error" in reply) {
    // Without the files that broke it, or every later drop would break too.
    const broke = files.filter((file) => !checked.includes(file)).map(({ file }) => file.name);
    dropped = checked;
    renderProblem(get("problem"), broke, reply.error, checked.length > 0);
    if (checked.length === 0) {
      showFiles(broke.map((name) => ({ name, ok: false, message: LEFT_OUT })));
    }
    say("");
    return;
  }

  checked = files;
  get("problem").hidden = true;
  const read = [...reply.files];
  const statuses = opened.map(
    ({ name, data }): FileStatus => (data === null ? { name, ok: false, message: UNOPENED } : read.shift()!),
  );
  showFiles(statuses);
  const usable = statuses.some(({ ok }) => ok);
  renderReport(get("report"), usable ? reply.report : null);
  say(usable ? `Done. Found ${countsText(reply.report)}.` : "None of these files could be read.");
}

/**
 * A new worker each time: stopping it is the only way to end a check that is no longer
 * wanted, and it gives back the memory, which is several times the size of the log.
 */
function askWorker(files: InputFile[]): Promise<Reply> {
  return new Promise((resolve) => {
    const fail = (error: unknown) => resolve({ error: String(error) });
    try {
      worker = new CheckWorker();
      worker.onmessage = ({ data }: MessageEvent<Reply>) => resolve(data);
      worker.onmessageerror = () => fail("The result could not be read");
      worker.onerror = (event) => {
        event.preventDefault();
        fail(event.message || "The check stopped");
      };
      worker.postMessage({ files });
    } catch (error) {
      // Copying a very large log to the worker can run out of memory.
      fail(error);
    }
  });
}

function stopWorker() {
  worker?.terminate();
  worker = undefined;
}

function startOver() {
  latest++;
  stopWorker();
  dropped = [];
  checked = [];
  resetFilters();
  busy(false);
  for (const id of ["problem", "report", "loaded"]) get(id).hidden = true;
  for (const id of ["problem", "report", "files"]) get(id).replaceChildren();
  document.body.classList.remove("started");
  say("");
  choose.focus();
}

function showFiles(statuses: FileStatus[]) {
  renderFiles(get("files"), statuses);
  get("loaded").hidden = false;
  document.body.classList.add("started");
}

function busy(on: boolean) {
  document.body.classList.toggle("busy", on);
  get("report").ariaBusy = String(on);
}

function say(text: string) {
  get("status").textContent = text;
}

choose.addEventListener("change", () => {
  add([...(choose.files ?? [])]);
  // Otherwise choosing the same file again would do nothing.
  choose.value = "";
});
get("clear").addEventListener("click", startOver);

// The whole window takes drops. A file dropped where nothing listens would replace the page.
addEventListener("dragover", (event) => {
  event.preventDefault();
  document.body.classList.add("dragging");
});
addEventListener("dragleave", (event) => {
  // Without a next element the pointer has left the window.
  if (event.relatedTarget === null) document.body.classList.remove("dragging");
});
addEventListener("drop", (event) => {
  event.preventDefault();
  document.body.classList.remove("dragging");
  add([...(event.dataTransfer?.files ?? [])]);
});

document.querySelector("#licences pre")!.textContent = licences;
