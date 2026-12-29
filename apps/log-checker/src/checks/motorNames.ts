import type { Source } from "../run/load.ts";

const FIELD = /^Motors\/(.+)\/CurrentDraw$/i;

/** Every motor logs its current, so that field names them all. A name may hold "/". */
export function motorNames(robot: Source): string[] {
  return robot.names("Motors/").flatMap((field) => FIELD.exec(field)?.[1] ?? []);
}

export function shortName(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

/** The name without front/back, left/right and numbers: motors that should work about equally hard. */
export function partnerGroup(name: string): string {
  return name
    .split("/")
    .map((part) =>
      // Words, so that the "back" in "Feedback" stays.
      (part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [])
        .filter((word) => !/^(front|back|rear|left|right)$/i.test(word))
        .join(" "),
    )
    .join("/");
}
