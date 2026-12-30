import { buildReport, type Report } from "./report.ts";
import { type FileStatus, type InputFile, loadRun } from "./run/load.ts";

export type Reply = { report: Report; files: FileStatus[] } | { error: string };

addEventListener("message", async ({ data }: MessageEvent<{ files: InputFile[] }>) => {
  postMessage(await check(data.files));
});

async function check(input: InputFile[]): Promise<Reply> {
  try {
    const { run, files } = await loadRun(input);
    return { report: buildReport(run), files };
  } catch (error) {
    console.error(error);
    return { error: String(error) };
  }
}
