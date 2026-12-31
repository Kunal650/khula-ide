/** Draws untrusted text so that nothing in it stays unseen. See shared/reveal.ts. */
import { h } from "./dom.ts";
import { proseSegments, segments } from "../../shared/reveal.ts";

function badge(label: string): HTMLElement {
  return h("span", { class: "hidden-char", title: "A character you would not normally see" }, label);
}

/** For commands and diffs: marks spaces, tabs, line ends and hidden characters. */
export function exact(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const parts = segments(text);
  parts.forEach((part, i) => {
    const next = parts[i + 1];
    const trailing = !next || next.kind === "newline" || next.kind === "cr";
    switch (part.kind) {
      case "text": out.append(part.text); break;
      case "space": out.append(h("span", { class: trailing ? "ws-space ws-trailing" : "ws-space" }, part.text)); break;
      case "tab":
        for (const tab of part.text) out.append(h("span", { class: trailing ? "ws-tab ws-trailing" : "ws-tab" }, tab));
        break;
      case "cr": out.append(h("span", { class: "ws-cr" }, part.text)); break;
      case "newline": out.append(h("span", { class: "ws-newline" }, "\n")); break;
      case "hidden": out.append(badge(part.label)); break;
    }
  });
  return out;
}

/** For names and titles: leaves ordinary whitespace alone, shows hidden characters. */
export function label(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  for (const part of proseSegments(text)) out.append(part.kind === "hidden" ? badge(part.label) : part.text);
  return out;
}

/** Replaces hidden characters in every text node under `root` with badges. */
export function revealIn(root: DocumentFragment | Element): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (proseSegments(node.data).some((part) => part.kind === "hidden")) node.replaceWith(label(node.data));
  }
}
