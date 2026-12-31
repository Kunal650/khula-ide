/** A draggable, keyboard-operable divider that sets one panel's size. */
import { h } from "../lib/dom.ts";

export interface SplitterOptions {
  label: string;
  /** Which way dragging makes the panel larger. */
  grows: "right" | "left" | "up";
  controls: string;
  get: () => number;
  set: (size: number) => void;
  limits: () => [min: number, max: number];
  /** Double click or Enter. */
  collapse: () => void;
}

export function splitter(options: SplitterOptions): HTMLElement {
  const vertical = options.grows !== "up";
  const bar = h("div", {
    class: `splitter ${vertical ? "splitter-v" : "splitter-h"}`,
    role: "separator", tabindex: "0", "aria-label": options.label, "aria-controls": options.controls,
    "aria-orientation": vertical ? "vertical" : "horizontal",
    title: "Drag to resize, double click to hide",
  });
  const apply = (size: number): void => {
    const [min, max] = options.limits();
    options.set(Math.round(Math.max(min, Math.min(max, size))));
    describe();
  };
  const describe = (): void => {
    const [min, max] = options.limits();
    bar.setAttribute("aria-valuemin", String(min));
    bar.setAttribute("aria-valuemax", String(max));
    bar.setAttribute("aria-valuenow", String(options.get()));
  };
  bar.addEventListener("focus", describe);
  bar.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    bar.focus();
    bar.setPointerCapture(event.pointerId);
    bar.classList.add("dragging");
    const from = vertical ? event.clientX : event.clientY;
    const size = options.get();
    const sign = options.grows === "right" ? 1 : -1;
    const move = (e: PointerEvent): void => apply(size + sign * ((vertical ? e.clientX : e.clientY) - from));
    const end = (): void => {
      bar.classList.remove("dragging");
      bar.removeEventListener("pointermove", move);
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("lostpointercapture", end, { once: true });
  });
  bar.addEventListener("dblclick", options.collapse);
  bar.addEventListener("keydown", (event) => {
    const [grow, shrink] = { right: ["ArrowRight", "ArrowLeft"], left: ["ArrowLeft", "ArrowRight"], up: ["ArrowUp", "ArrowDown"] }[options.grows];
    const step = event.shiftKey ? 80 : 20;
    if (event.key === grow) apply(options.get() + step);
    else if (event.key === shrink) apply(options.get() - step);
    else if (event.key === "Enter") options.collapse();
    else return;
    event.preventDefault();
  });
  describe();
  return bar;
}
