/** Words that tend to carry the reason in a PR description, issue or commit message. */
const REASON = /\b(?:because|so that|in order to|to (?:avoid|prevent|fix|handle|support|work around|keep)|work-?around|otherwise|due to|caused?|since|incident|outage|bug|regression|fix(?:es|ed)?|prevents?|avoids?|required?|requirements?|limits?|rate[- ]limit\w*|timeouts?|race|deadlock|security|compat\w*|crash\w*|leak\w*|edge case|we (?:chose|decided|need)|decided|instead of|rather than|so|under load|times? out|fail\w*|broke\w*|slow\w*|flaky|errors?)\b/gi;
const MAX_SENTENCE = 300;
/**
 * Lines that only point elsewhere: "Fixes #8188", "Closes #8191", "Reported-by: Name", "Signed-off-by: …",
 * "Ref: https://…". They're how projects link records, not reasons, so they're never quoted.
 */
const REFERENCES_ONLY = /^\s*(?:(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|ref(?:s)?|see|follow-up to|part of)\s*:?\s*(?:#\d+|[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+|[0-9a-f]{7,40})|[A-Z][\w-]*-by:\s*.*|(?:PR-URL|Bug|URL|Change-Id):\s*\S+)[\s,.]*)+$/i;

/** Collapses whitespace: quotes are compared with their source this way. */
export const normalize = (s: string) => s.replace(/\s+/g, " ").trim();

/** Sentences of a Markdown text, skipping template noise: HTML comments, headings, checklists, images and code blocks. */
export function sentences(text: string): string[] {
  const cleaned = text.replace(/<!--[\s\S]*?-->/g, "\n\n").replace(/```[\s\S]*?```/g, "\n\n").replace(/\r\n?/g, "\n");
  const out: string[] = [];
  for (const block of cleaned.split(/\n\s*\n/)) {
    for (const rawLine of block.split(/\n(?=\s*(?:[-*+]|\d+\.)\s)/)) {
      const line = rawLine.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "");
      if (/^\s*#{1,6}\s/.test(line) || /^\s*\[[ xX]\]/.test(line) || /^\s*!\[/.test(line) || /^\s*(?:\||---)/.test(line)) continue;
      if (REFERENCES_ONLY.test(line)) continue;
      for (const s of normalize(line).split(/(?<=[.!?])\s+(?=[A-Z0-9"'`(\[])/)) if (s.length >= 3 && !REFERENCES_ONLY.test(s) && !s.endsWith(":")) out.push(s); // "…included:" introduces a reason, it isn't one
    }
  }
  return out;
}

/** Identifiers in code lines, for matching sentences that talk about them. */
export function identifiers(code: string[]): Set<string> {
  const words = new Set<string>();
  for (const line of code) for (const m of line.matchAll(/[A-Za-z_$][\w$]{3,}/g)) words.add(m[0].toLowerCase());
  for (const common of ["const", "return", "function", "async", "await", "this", "export", "import", "from", "true", "false", "null", "undefined", "else", "case", "break", "throw", "catch", "class", "public", "private", "static", "string", "number", "void", "self", "None", "def"]) words.delete(common.toLowerCase());
  return words;
}

function score(sentence: string, hints: Set<string>): number {
  let s = Math.min(3, sentence.match(REASON)?.length ?? 0) * 2;
  for (const m of sentence.matchAll(/[A-Za-z_$][\w$]{3,}/g)) if (hints.has(m[0].toLowerCase())) s += 3;
  if (sentence.length < 15) s -= 1;
  return s;
}

const clip = (s: string) => (s.length > MAX_SENTENCE ? `${s.slice(0, MAX_SENTENCE - 1).trimEnd()}…` : s);

/**
 * A verbatim excerpt of `text`: the (up to two) sentences most likely to hold the reason, in their original order,
 * joined with " … ". Falls back to the first sentence.
 */
export function quote(text: string, hints: Set<string> = new Set()): string | undefined {
  const all = sentences(text);
  if (all.length === 0) return undefined;
  const ranked = all.map((s, i) => ({ s, i, score: score(s, hints) })).filter((x) => x.score > 0);
  if (ranked.length === 0) return clip(all[0] as string);
  const best = ranked.sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 2).sort((a, b) => a.i - b.i);
  return best.map((x) => clip(x.s)).join(" … ");
}

/** Identifiers specific enough to show a comment is about this code: camelCase or snake_case, 6+ characters ("exitOverride", not "commander"). */
export function distinctiveIdentifiers(code: string[]): Set<string> {
  const out = new Set<string>();
  for (const line of code) for (const m of line.matchAll(/[A-Za-z_$][\w$]{5,}/g)) if (/[a-z][A-Z]|[a-zA-Z]_[a-zA-Z]/.test(m[0])) out.add(m[0].toLowerCase());
  return out;
}

/** True when the text names at least one of the given identifiers. */
export function mentions(text: string, hints: Set<string>): boolean {
  for (const m of text.matchAll(/[A-Za-z_$][\w$]{3,}/g)) if (hints.has(m[0].toLowerCase())) return true;
  return false;
}

/** True when every part of `excerpt` (split on " … ", with "…" clips removed) appears in `source`. */
export function isVerbatim(excerpt: string, source: string): boolean {
  const haystack = normalize(source);
  return excerpt.split(" … ").every((part) => haystack.includes(normalize(part.replace(/…$/, ""))));
}
