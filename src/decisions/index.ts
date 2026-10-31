import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../cache.js";
import type { Repo } from "../git/repo.js";
import type { GitHub } from "../host/github.js";
import { HostError } from "../host/github.js";
import type { Decision } from "../model.js";
import { normalize, sentences } from "../evidence/quote.js";

/** A sentence that records a choice: "we chose X", "decided to", "instead of", "in favor of", "rather than", "trade-off". */
const DECISION = /\b(?:we(?:'ve| have)? (?:chose|choose|decided|decide|picked|went with|opted|settled on|prefer|use)|decided to|decision(?: is| was|:)|in favou?r of|instead of|rather than|trade-?offs?)\b/i;
const ADR_PATH = /(?:^|\/)(?:adrs?|decisions?|architecture[-_]decisions?|architecture\/decisions)\/[^/]+\.md$|(?:^|\/)ADR[-_ ]?\d+[^/]*\.md$/i;
const DECISION_LOG = /(?:^|\/)decisions?\.md$/i;
const MAX_FILE = 512 * 1024;

export interface IndexReport {
  records: number;
  sources: { files: number; commits: number; pulls: number; issues: number };
  notes: string[];
}

/** Decision statements in one text. ADRs contribute their "Decision" section; decision logs every bullet. */
export function extractDecisions(text: string, kind: Decision["kind"], title: string, location: string | ((line: number) => string), date?: string): Decision[] {
  const at = (needle: string) => {
    if (typeof location === "string") return location;
    const i = text.indexOf(needle);
    return location(i === -1 ? 1 : text.slice(0, i).split("\n").length);
  };
  const out: Decision[] = [];
  const add = (statement: string, needle: string) => {
    const s = normalize(statement);
    if (s.length >= 12 && !out.some((d) => d.statement === s)) out.push({ statement: s, kind, title, location: at(needle), ...(date ? { date } : {}) });
  };
  if (kind === "adr") {
    const section = /^#{1,6}\s*Decision\b[^\n]*\n+([\s\S]*?)(?=\n#{1,6}\s|$)/im.exec(text);
    const first = section?.[1] ? sentences(section[1]).slice(0, 3).join(" ") : undefined;
    if (first) add(first, section?.[1]?.trim().slice(0, 40) ?? "");
  }
  if (kind === "doc" && DECISION_LOG.test(title)) {
    for (const line of text.split("\n")) if (/^\s*[-*]\s+\S/.test(line)) add(line.replace(/^\s*[-*]\s+/, ""), line);
    return out;
  }
  for (const s of sentences(text)) if (DECISION.test(s)) add(s, s.slice(0, 40));
  return out;
}

/** Rebuilds the decision index for this repository: docs and commit messages, plus merged PRs and closed issues from the host. */
export async function buildIndex(repo: Repo, store: Store, host: GitHub | undefined, opts: { pages: number }): Promise<IndexReport> {
  const records: Decision[] = [];
  const report: IndexReport = { records: 0, sources: { files: 0, commits: 0, pulls: 0, issues: 0 }, notes: [] };

  const files = (await repo.git(["ls-files", "-z", "--", "*.md", "*.mdx", "*.markdown"])).split("\0").filter(Boolean);
  for (const path of files) {
    let text: string;
    try {
      text = readFileSync(join(repo.root, path), "utf8");
    } catch {
      continue;
    }
    if (text.length > MAX_FILE) continue;
    const kind: Decision["kind"] = ADR_PATH.test(path) ? "adr" : "doc";
    const title = kind === "adr" ? (/^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? path) : path;
    const found = extractDecisions(text, kind, kind === "adr" ? title : path, (line) => `${path}:${line}`);
    if (found.length > 0) report.sources.files++;
    records.push(...found);
  }

  const log = await repo.git(["log", "-n", "2000", "--format=%x01%H%x00%cI%x00%s%x00%b"], { allowFail: true });
  for (const entry of log.split("\x01")) {
    const [sha, date, subject = "", body = ""] = entry.split("\0");
    if (!sha || !body.trim()) continue;
    const found = extractDecisions(`${subject}\n\n${body}`, "commit", subject, sha, date);
    if (found.length > 0) report.sources.commits++;
    records.push(...found);
  }

  if (host) {
    try {
      for (const p of await host.closedPulls(opts.pages)) {
        const found = extractDecisions(`${p.title}\n\n${p.body ?? ""}`, "pr", `PR #${p.number} ${p.title}`, p.html_url, p.merged_at ?? undefined);
        if (found.length > 0) report.sources.pulls++;
        records.push(...found);
      }
      for (const i of await host.closedIssues(opts.pages)) {
        const found = extractDecisions(`${i.title}\n\n${i.body ?? ""}`, "issue", `Issue #${i.number} ${i.title}`, i.html_url, i.closed_at ?? i.created_at);
        if (found.length > 0) report.sources.issues++;
        records.push(...found);
      }
    } catch (err) {
      if (!(err instanceof HostError)) throw err;
      report.notes.push(`Pull requests and issues weren't indexed: ${err.message}.`);
    }
  } else report.notes.push("Pull requests and issues weren't indexed: no GitHub remote, or --offline.");

  const del = store.db.prepare("DELETE FROM decisions WHERE repo = ?");
  const ins = store.db.prepare("INSERT INTO decisions (repo, statement, kind, title, location, date) VALUES (?, ?, ?, ?, ?, ?)");
  store.db.exec("BEGIN");
  try {
    del.run(repo.root);
    for (const d of records) ins.run(repo.root, d.statement, d.kind, d.title, d.location, d.date ?? null);
    store.db.exec("COMMIT");
  } catch (err) {
    store.db.exec("ROLLBACK");
    throw err;
  }
  report.records = records.length;
  return report;
}

export function indexedCount(store: Store, repo: Repo): number {
  return (store.db.prepare("SELECT count(*) AS n FROM decisions WHERE repo = ?").get(repo.root) as { n: number }).n;
}

/** Decisions matching every word of the query (porter-stemmed); falls back to any word. Best matches first. */
export function searchDecisions(store: Store, repo: Repo, query: string, limit = 10): Decision[] {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []).slice(0, 12);
  if (words.length === 0) return [];
  const terms = words.map((w) => `"${w.replace(/"/g, "")}"`);
  const select = store.db.prepare("SELECT statement, kind, title, location, date FROM decisions WHERE repo = ? AND decisions MATCH ? ORDER BY bm25(decisions) LIMIT ?");
  let rows = select.all(repo.root, terms.join(" AND "), limit) as Record<string, string | null>[];
  if (rows.length === 0 && terms.length > 1) rows = select.all(repo.root, terms.join(" OR "), limit) as Record<string, string | null>[];
  return rows.map((r) => ({ statement: r.statement as string, kind: r.kind as Decision["kind"], title: r.title as string, location: r.location as string, ...(r.date ? { date: r.date } : {}) }));
}
