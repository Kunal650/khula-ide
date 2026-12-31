/** Small helpers for building DOM without ever parsing HTML strings. */

export type Child = Node | string | number | null | undefined | false | Child[];

type Handlers = {
  [K in keyof HTMLElementEventMap as `on${K}`]?: (event: HTMLElementEventMap[K]) => void;
};

export type Props = Handlers & {
  class?: string | null | false;
  /** Set as attributes; true becomes "", false/null/undefined leaves it out. */
  [name: string]: unknown;
};

/** Creates an element. Strings become text nodes, so untrusted text is safe. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, props?: Props | null, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on") && typeof value === "function") {
      el.addEventListener(name.slice(2), value as EventListener);
    } else if (name === "class") {
      el.className = String(value);
    } else if (name === "value" && "value" in el) {
      (el as { value: unknown }).value = value;
    } else if (name === "style") {
      // Through the CSSOM: a strict CSP refuses style attributes.
      el.style.cssText = String(value);
    } else {
      el.setAttribute(name, value === true ? "" : String(value));
    }
  }
  append(el, children);
  return el;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function fill(parent: Element, ...children: Child[]): void {
  const fragment = document.createDocumentFragment();
  append(fragment, children);
  parent.replaceChildren(fragment);
}

let ids = 0;
/** A document-unique id for label/aria wiring. */
export const uid = (prefix: string): string => `${prefix}-${++ids}`;

export function debounce<A extends unknown[]>(ms: number, fn: (...args: A) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (...args: A): void => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  run.cancel = (): void => clearTimeout(timer);
  return run;
}

/** Runs `fn` at most once per frame, however often it is asked for. */
export function perFrame(fn: () => void): () => void {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(); });
  };
}

/** Moves focus with arrow keys inside a group with one tab stop. */
export function rovingKeys(
  container: HTMLElement, selector: string, orientation: "horizontal" | "vertical",
): void {
  const [prev, next] = orientation === "horizontal"
    ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
  container.addEventListener("keydown", (event) => {
    if (![prev, next, "Home", "End"].includes(event.key)) return;
    const items = [...container.querySelectorAll<HTMLElement>(selector)]
      .filter((item) => !item.hasAttribute("disabled"));
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    const to = event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
      : (at + (event.key === next ? 1 : -1) + items.length) % items.length;
    items[to]?.focus();
  });
}
