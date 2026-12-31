import type { CompletionItem, Position } from "../../shared/protocol.ts";
import { completionDefaults, isObj, list, toCompletion } from "./convert.ts";

const MAX_ITEMS = 500;
/** How many are completed with documentation and imports before they are sent. */
const MAX_RESOLVED = 40;

type Raw = Record<string, unknown>;

export interface CompletionAnswer {
  items: CompletionItem[];
  incomplete: boolean;
}

/** The part of a name that is already typed before the cursor. */
export const typedBefore = (line: string, column: number): string =>
  /[\p{L}\p{N}_$]*$/u.exec(line.slice(0, column - 1))![0];

/** 0 is the best match, null is none: the typed letters must appear in order. */
function rank(name: string, typed: string): number | null {
  if (name.startsWith(typed)) return 0;
  const lower = name.toLowerCase();
  const wanted = typed.toLowerCase();
  if (lower.startsWith(wanted)) return 1;
  let at = 0;
  for (const letter of wanted) {
    at = lower.indexOf(letter, at) + 1;
    if (at === 0) return null;
  }
  return 2;
}

const text = (value: unknown, or = ""): string => (typeof value === "string" ? value : or);

/** TypeScript tells about a needed import only when the item is resolved. */
const lacksImport = (item: Raw): boolean =>
  isObj(item.data) && item.data.autoImport !== undefined && item.additionalTextEdits === undefined;

/**
 * Picks the best matches out of a list that can have tens of thousands of items,
 * and completes them, as the protocol has no second step for that.
 */
export async function completions(answer: unknown, typed: string, at: Position,
  resolve: ((item: Raw) => Promise<unknown>) | null): Promise<CompletionAnswer> {
  const all = (Array.isArray(answer) ? answer : isObj(answer) ? list(answer.items) : []).filter(isObj);
  const defaults = completionDefaults(answer);
  const ranked = all
    .flatMap((item) => {
      const score = rank(text(item.filterText, text(item.label)), typed);
      return score === null ? [] : [{ item, score, order: text(item.sortText, text(item.label)) }];
    })
    .sort((a, b) => a.score - b.score || (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
    .map(({ item }) => item);

  const best = new Set([...ranked.slice(0, MAX_RESOLVED), ...ranked.filter(lacksImport).slice(0, MAX_RESOLVED)]);
  const complete = new Map<Raw, Raw>();
  if (resolve) {
    const data = isObj(answer) && isObj(answer.itemDefaults) ? answer.itemDefaults.data : undefined;
    await Promise.all([...best].map(async (item) => {
      const result = await resolve(data === undefined ? item : { data, ...item }).catch(() => null);
      if (isObj(result)) complete.set(item, { ...item, ...result });
    }));
  }

  const items: CompletionItem[] = [];
  let left = ranked.length;
  for (const raw of ranked) {
    if (items.length >= MAX_ITEMS) break;
    left--;
    const item = complete.get(raw) ?? raw;
    // Without its import it would insert a name that does not exist. It comes
    // back when more letters narrow the list down.
    if (lacksImport(item) && !(complete.has(raw))) { left++; continue; }
    const converted = toCompletion(item, defaults, at);
    if (converted) items.push(converted);
  }
  const incomplete = (isObj(answer) && answer.isIncomplete === true) || left > 0
    // Those that do not match now can match after a letter is deleted.
    || ranked.length < all.length;
  return { items, incomplete };
}
