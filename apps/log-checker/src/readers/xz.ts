import { isOutOfMemory } from "../outOfMemory.ts";
import * as xz from "xz-decompress";

// The package is CommonJS: Node puts its exports under `default`, bundlers may not.
const { XzReadableStream } = (xz as unknown as { default?: typeof xz }).default ?? xz;

/** A damaged or cut-off file gives what could be unpacked, with truncated set. */
export async function unpackXz(data: Uint8Array): Promise<{ data: Uint8Array; truncated: boolean }> {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const chunks: Uint8Array[] = [];
  let truncated = false;
  // Read chunk by chunk: collecting the stream in one call would lose everything on an error.
  try {
    const reader = new XzReadableStream(input).getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
  } catch (error) {
    // Too big is not the same as cut off.
    if (isOutOfMemory(error)) throw error;
    truncated = true;
  }

  const out = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return { data: out, truncated };
}
