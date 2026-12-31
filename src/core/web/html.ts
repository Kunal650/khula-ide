/** The readable text of an HTML page, with headings, lists, code and links marked as in Markdown. */
import { Parser } from "htmlparser2";

const SKIPPED = new Set(["script", "style", "noscript", "template", "svg", "math", "iframe", "object", "canvas", "video", "audio", "select", "button", "dialog"]);
const BLOCKS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "aside", "nav", "ul", "ol", "dl", "dd", "dt", "table", "form", "fieldset",
  "blockquote", "figure", "figcaption", "details", "summary", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "address",
]);
/** Elements without an end: they must not count as open. */
const EMPTY = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** A <main> with less than this is a frame that a script would fill. */
const ENOUGH = 200;
const MAX_LINK = 500;
const PIECE = 32 * 1024;
const MAX_MS = 2_000;

const isHidden = (name: string, attributes: Record<string, string>): boolean =>
  SKIPPED.has(name) || "hidden" in attributes || attributes["aria-hidden"] === "true"
  || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attributes.style ?? "");

export function htmlToText(html: string, base: URL): { title: string; text: string; cut: boolean } {
  let title = "";
  let inTitle = false;
  /** Only ever added to: cutting a long text again and again would take minutes for a page made to do that. */
  const out: string[] = [];
  /** How the text ends now. */
  let newlines = 2;
  let spaced = true;
  /** Names of open elements inside a part that is left out. */
  let hidden: string[] = [];
  let pre = 0;
  let lists = 0;
  let main: { from: number; to: number | null } | null = null;
  const links: (string | null)[] = [];

  const put = (text: string): void => {
    if (!text) return;
    out.push(text);
    const tail = /\n{0,2}$/.exec(text.slice(-2))![0].length;
    newlines = tail === text.length ? Math.min(2, newlines + tail) : tail;
    spaced = /\s/.test(text.at(-1)!);
  };
  const lines = (count: number): void => put("\n".repeat(Math.max(0, count - newlines)));
  const add = (text: string): void => {
    if (pre) return put(text);
    const flat = text.replace(/[\s\u00a0]+/g, " ");
    put(spaced ? flat.trimStart() : flat);
  };
  const target = (href: string | undefined): string | null => {
    if (!href || href.startsWith("#") || pre) return null;
    try {
      const url = new URL(href, base);
      return /^https?:$/.test(url.protocol) && url.href.length <= MAX_LINK ? url.href : null;
    } catch {
      return null; // Not an address: the text says enough.
    }
  };

  const parser = new Parser({
    onopentag(name, attributes) {
      if (hidden.length > 0) {
        if (!EMPTY.has(name)) hidden.push(name);
        return;
      }
      if (name === "title" && !title) {
        inTitle = true;
        return;
      }
      if (isHidden(name, attributes)) {
        if (!EMPTY.has(name)) hidden = [name];
        return;
      }
      if (BLOCKS.has(name)) lines(/^d[dt]$/.test(name) || (lists && /^[uo]l$/.test(name)) ? 1 : 2);
      if (name === "main" && !main) main = { from: out.length, to: null };
      if (/^h[1-6]$/.test(name)) put(`${"#".repeat(Number(name[1]))} `);
      else if (name === "ul" || name === "ol") lists++;
      else if (name === "li") {
        lines(1);
        put(`${"  ".repeat(Math.min(10, Math.max(0, lists - 1)))}- `);
      } else if (name === "br") put("\n");
      else if (name === "tr") lines(1);
      else if ((name === "td" || name === "th") && !newlines) put(" | ");
      else if (name === "pre") {
        if (!pre++) put("```\n");
      } else if (name === "code" && !pre) put("`");
      else if (name === "img" && attributes.alt?.trim()) add(`[Image: ${attributes.alt.trim()}]`);
      else if (name === "a") {
        const href = target(attributes.href);
        links.push(href);
        if (href) put("[");
      }
    },
    ontext(text) {
      if (inTitle) title += text;
      else if (hidden.length === 0) add(text);
    },
    onclosetag(name) {
      if (hidden.length > 0) {
        if (!EMPTY.has(name)) hidden.pop();
        return;
      }
      if (name === "title") {
        inTitle = false;
        return;
      }
      if (name === "a") {
        const href = links.pop();
        if (href) put(`](${href})`);
      } else if (name === "code" && !pre) put("`");
      else if (name === "pre" && pre && !--pre) {
        lines(1);
        put("```");
      } else if (name === "ul" || name === "ol") lists = Math.max(0, lists - 1);
      if (BLOCKS.has(name)) lines(lists ? 1 : 2);
      if (name === "main" && main && main.to === null) main.to = out.length;
    },
  }, { decodeEntities: true });

  // The parser itself slows down on elements nested a hundred thousand deep, so there is an end to it.
  const late = performance.now() + MAX_MS;
  let at = 0;
  for (; at < html.length && performance.now() < late; at += PIECE) parser.write(html.slice(at, at + PIECE));
  parser.end();
  const whole = main as { from: number; to: number | null } | null;
  const chosen = whole ? out.slice(whole.from, whole.to ?? undefined).join("") : "";
  const text = (chosen.trim().length >= ENOUGH ? chosen : out.join(""))
    .replace(/\[\s{0,20}\]\([^)\s]{0,600}\)/g, "") // Links around a picture without words.
    .split("\n").map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title: title.replace(/\s+/g, " ").trim().slice(0, 300), text, cut: at < html.length };
}
