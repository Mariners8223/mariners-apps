type Child = Node | string | false | null | undefined;

/** Text children become text nodes, so nothing from a log is ever read as HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const out = Object.assign(document.createElement(tag), props);
  out.append(...children.filter((child) => child !== false && child !== null && child !== undefined));
  return out;
}
