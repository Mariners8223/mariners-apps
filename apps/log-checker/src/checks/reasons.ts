import type { Run, Source } from "../run/load.ts";

/** Whether the log has one of these fields, but in a form this page cannot read. */
function unreadable(source: Source | null, fields: string[]): boolean {
  const names = [...(source?.log.undecoded ?? [])];
  return fields.some((field) => names.some((name) => field === name || field.startsWith(`${name}/`)));
}

/**
 * Why something was not checked. `fields` are the ones it would be in. Names the log when there is
 * only one, so that nobody looks for a second.
 */
export function notRecorded({ robot, ds }: Run, what: string, fields: string[]): string {
  if (unreadable(ds, fields)) return missingInDs(ds!, fields);
  if (robot !== null && ds !== null) return `Neither log records ${what}`;
  return `The ${robot === null ? "Driver Station" : "robot"} log does not record ${what}`;
}

export function missingInDs(ds: Source, fields: string[]): string {
  return unreadable(ds, fields)
    ? "The Driver Station log has it, but this page could not read it"
    : "The Driver Station log does not record it";
}
