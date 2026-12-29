import type { Source } from "../run/load.ts";

const FIELD = /^Motors\/(.+)\/CurrentDraw$/i;

/** Every motor logs its current, so that field names them all. A name may hold "/". */
export function motorNames(robot: Source): string[] {
  return robot.names("Motors/").flatMap((field) => FIELD.exec(field)?.[1] ?? []);
}

export function shortName(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}
