const isBoundary = (text: string, at: number): boolean => {
  if (at === 0) return true;
  const before = text[at - 1]!;
  if ("/\\-_. ".includes(before)) return true;
  const char = text[at]!;
  return before === before.toLowerCase() && char !== char.toLowerCase();
};

/** Score of matching the query from its first letter at `start`, or null. */
function scoreFrom(query: string, text: string, lower: string, start: number): number | null {
  let score = 0;
  let previous = start - 1;
  for (let q = 0; q < query.length; q++) {
    const at = q === 0 ? start : lower.indexOf(query[q]!, previous + 1);
    if (at < 0) return null;
    if (q > 0 && at === previous + 1) score += 8;
    else score -= Math.min(at - previous - 1, 5);
    if (isBoundary(text, at)) score += 6;
    previous = at;
  }
  return score;
}

function best(query: string, text: string): number | null {
  const lower = text.toLowerCase();
  let top: number | null = null;
  let start = lower.indexOf(query[0]!);
  for (let tries = 0; start >= 0 && tries < 12; tries++) {
    const score = scoreFrom(query, text, lower, start);
    if (score === null) break; // A later start leaves even less to match.
    if (top === null || score > top) top = score;
    start = lower.indexOf(query[0]!, start + 1);
  }
  return top;
}

/** Higher is better, null is no match. The query must be lower case, no spaces. */
export function fuzzyScore(query: string, path: string): number | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const inName = query.includes("/") ? null : best(query, name);
  if (inName !== null) {
    const stem = name.toLowerCase();
    const bonus = stem === query ? 60 : stem.startsWith(query) ? 30 : 0;
    return inName + 40 + bonus - path.length / 20;
  }
  const inPath = best(query, path);
  return inPath === null ? null : inPath - path.length / 20;
}

export function fuzzyRank(query: string, paths: readonly string[], limit: number): string[] {
  const wanted = query.toLowerCase().replaceAll("\\", "/").replace(/\s+/g, "");
  if (wanted === "") return paths.slice(0, limit);
  const scored: { path: string; score: number }[] = [];
  for (const path of paths) {
    const score = fuzzyScore(wanted, path);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
  return scored.slice(0, limit).map((item) => item.path);
}
