/** Model output to DOM: marked, then DOMPurify, then our own link rules. */
import DOMPurify from "dompurify";
import { Marked } from "marked";
import { h } from "./dom.ts";
import { exact, revealIn } from "./visible.ts";

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const EXTERNAL = /^(https?:|mailto:)/i;

const marked = new Marked({
  gfm: true,
  renderer: {
    // Raw HTML, comments and link definitions would vanish when rendered. Show them.
    html: ({ raw }) => escapeHtml(raw),
    def: ({ raw }) => `<p>${escapeHtml(raw)}</p>`,
    // Never load images: a remote one tells its server what was said here.
    image: ({ href, text }) => `<em>[image: ${escapeHtml(text || "untitled")}, ${escapeHtml(href)}]</em>`,
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens);
      const safe = EXTERNAL.test(href) || decodePath(href) !== null;
      return safe ? `<a href="${escapeHtml(href)}">${text}</a>` : `${text} (${escapeHtml(href)})`;
    },
    checkbox: ({ checked }) => (checked ? "\u2611 " : "\u2610 "),
  },
});

const TAGS = [
  "a", "blockquote", "br", "code", "del", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li",
  "ol", "p", "pre", "strong", "table", "tbody", "td", "th", "thead", "tr", "ul",
];

export interface MarkdownOptions {
  /** Write every link's address next to it, for text that is about to be approved. */
  showAddresses?: boolean;
  openFile?: (path: string) => void;
}

const looksLikeAddress = (text: string): boolean => /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)+(\/|$)/i.test(text.trim());

function wireLink(link: HTMLAnchorElement, options: MarkdownOptions): void {
  const href = link.getAttribute("href") ?? "";
  if (EXTERNAL.test(href)) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = href;
    const text = link.textContent ?? "";
    // Text that claims to be a different address gets the real one beside it.
    if (text !== href && (options.showAddresses || looksLikeAddress(text))) {
      link.after(h("span", { class: "link-address" }, ` (${href})`));
    }
    return;
  }
  const path = decodePath(href);
  const { openFile } = options;
  if (path && openFile) {
    const button = h("button", { type: "button", class: "file-link", title: `Open ${path}`, onclick: () => openFile(path) });
    button.append(...link.childNodes);
    link.replaceWith(button);
  } else {
    link.replaceWith(...link.childNodes);
  }
}

/** A project path from a relative link, or null for anything else. */
function decodePath(href: string): string | null {
  if (!href || /^[a-z][a-z0-9+.-]*:|^[/#?\\]/i.test(href)) return null;
  try {
    return decodeURIComponent(href.replace(/[#?].*$/, "")).replace(/^\.\//, "") || null;
  } catch {
    return null;
  }
}

export function renderMarkdown(source: string, options: MarkdownOptions = {}): DocumentFragment {
  let html: string;
  try {
    html = marked.parse(source, { async: false });
  } catch {
    html = `<p>${escapeHtml(source)}</p>`;
  }
  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: TAGS,
    ALLOWED_ATTR: ["href", "start"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) return document.createDocumentFragment();
  for (const link of fragment.querySelectorAll("a")) wireLink(link, options);
  for (const block of fragment.querySelectorAll("table")) {
    const box = h("div", { class: "table-scroll", tabindex: "0", role: "group", "aria-label": "Table" });
    block.replaceWith(box);
    box.append(block);
  }
  for (const block of fragment.querySelectorAll("pre")) block.tabIndex = 0;
  revealIn(fragment);
  return fragment;
}

export const renderSource = (source: string): HTMLElement =>
  h("pre", { class: "exact", tabindex: "0" }, exact(source));
