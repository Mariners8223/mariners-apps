/**
 * Whether an error means that something did not fit in memory. Damaged files give RangeErrors
 * too, about a place outside the data, so only the words browsers use for this count.
 */
export function isOutOfMemory(error: unknown): boolean {
  return error instanceof Error && /allocat|out of memory|invalid (array|string) length/i.test(error.message);
}
