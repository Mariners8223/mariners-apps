/** `digits` decimals, or one more when that would make a value past a limit look like it is not. */
export function format(value: number, digits: number, ...limits: number[]): string {
  const shown = value.toFixed(digits);
  const under = limits.some((limit) => value < limit && Number(shown) >= limit);
  const over = limits.some((limit) => value > limit && Number(shown) <= limit);
  if (!under && !over) return shown;
  // Cut towards the value's side, so that 6.999 does not become 7.00.
  const scale = 10 ** (digits + 1);
  const cut = under ? Math.floor(value * scale + 1e-6) : Math.ceil(value * scale - 1e-6);
  return (cut / scale).toFixed(digits + 1);
}
