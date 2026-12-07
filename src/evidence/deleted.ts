import type { BlamedLine, Repo } from "../git/repo.js";
import { type CommitInfo, type Evidence, UserError } from "../model.js";
import { distinctiveIdentifiers, identifiers } from "./quote.js";
import { type Draft, explainCommit, rankChecked, summarize, type WhyContext } from "./why.js";

export interface RemovedFile {
  path: string;
  /** Line numbers are in the file as it was just before the removal. */
  lines: { line: number; text: string }[];
}

export interface Removal {
  commit: CommitInfo;
  files: RemovedFile[];
  /** The commit that first added the text to the file that lost the most lines, when found. */
  introduced: CommitInfo | null;
  evidence: Evidence[];
  summary: { text: string; cites: string[] }[];
}

export interface DeletedAnswer {
  query: string;
  path?: string;
  /** found: a recorded reason for a removal. partial: the code host wasn't consulted. none: no removal, or no recorded reason. */
  status: "found" | "partial" | "none";
  /** Files at HEAD that still contain the text (up to 10). */
  stillPresent: string[];
  removals: Removal[];
  notes: string[];
}

/** Commits that changed the text, newest first, that are read; and removals explained. */
const SCAN = 60;
const MAX_REMOVALS = 3;
const MAX_LINES = 8;

/**
 * SF2: when and why `text` was removed. git's pickaxe (-S) finds the commits that changed how often the text
 * appears; a commit counts as a removal when its diff takes out more copies than it adds (a move or an edit that
 * keeps the text doesn't). Each removal gets the same receipts as `why`: its pull request, review threads on the
 * removed lines, linked issues and the commit message.
 */
export async function deleted(ctx: WhyContext, text: string, path?: string): Promise<DeletedAnswer> {
  if (text.includes("\n")) throw new UserError("Search for one line of text at a time.");
  if (text.trim().length < 3) throw new UserError("Give at least 3 characters to search for.");
  const { repo } = ctx;
  const scope = path ? ["--", path] : [];
  const notes: string[] = [];

  const shas = (await repo.git(["log", `-S${text}`, "--no-merges", "-n", String(SCAN), "--format=%H", ...scope], { allowFail: true })).split("\n").filter((l) => /^[0-9a-f]{40}$/.test(l));
  if (shas.length === SCAN) notes.push(`Only the ${SCAN} most recent commits that changed this text were checked.`);
  const removals: { sha: string; files: RemovedFile[] }[] = [];
  for (const sha of shas) {
    const change = await countChange(repo, sha, text, path);
    if (change.removed.length > change.added) removals.push({ sha, files: change.removed });
  }
  if (removals.length > MAX_REMOVALS) notes.push(`${removals.length} commits removed this text; the ${MAX_REMOVALS} most recent are shown.`);

  const stillPresent = (await repo.git(["grep", "-F", "-l", "-e", text, "HEAD", ...scope], { allowFail: true }))
    .split("\n")
    .filter(Boolean)
    .map((l) => l.replace(/^HEAD:/, ""))
    .slice(0, 10);

  const out: Removal[] = [];
  let hostNote = ctx.hostNote;
  let next = 1;
  for (const r of removals.slice(0, MAX_REMOVALS)) {
    const removedText = r.files.flatMap((f) => f.lines.map((l) => l.text));
    const lines: BlamedLine[] = r.files.flatMap((f) => f.lines.map((l) => ({ line: l.line, sha: r.sha, origFile: f.path, origLine: l.line, text: l.text })));
    const explained = await explainCommit(ctx, r.sha, lines, identifiers(removedText), distinctiveIdentifiers(removedText));
    hostNote ??= explained.hostFailure;
    if (explained.viaNote) notes.push(explained.viaNote);
    const evidence = rankChecked(explained.mine as Draft[], next);
    next += evidence.length;
    out.push({
      commit: explained.info,
      files: r.files.map((f) => ({ path: f.path, lines: f.lines.slice(0, MAX_LINES) })),
      // The file that lost the most lines is where the code lived (not a README mentioning it).
      introduced: await introducedIn(ctx, text, r.sha, [...r.files].sort((a, b) => b.lines.length - a.lines.length)[0]?.path),
      evidence,
      summary: summarize(evidence),
    });
  }
  if (hostNote) notes.push(`Code host not consulted: ${hostNote}. Only local history is shown.`);
  const anyEvidence = out.some((r) => r.evidence.length > 0);
  const status: DeletedAnswer["status"] = !anyEvidence ? "none" : hostNote || !ctx.host ? "partial" : "found";
  return { query: text, ...(path ? { path } : {}), status, stillPresent, removals: out, notes };
}

/** Lines containing `text` that a commit removed (with their old line numbers), and how many it added. */
async function countChange(repo: Repo, sha: string, text: string, path?: string): Promise<{ removed: RemovedFile[]; added: number }> {
  const diff = await repo.git(["show", "--format=", "-U0", "--no-color", "--no-ext-diff", "--no-renames", sha, ...(path ? ["--", path] : [])], { allowFail: true });
  const removed = new Map<string, RemovedFile>();
  let added = 0;
  let file = "";
  let oldLine = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("--- ")) {
      file = raw.slice(4).replace(/^a\//, "");
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      // A new file has no old path; its additions still count.
      if (file === "/dev/null") file = raw.slice(4).replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      inHunk = true;
      oldLine = Number(hunk[1]);
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("-")) {
      if (raw.includes(text)) {
        const f = removed.get(file) ?? { path: file, lines: [] };
        f.lines.push({ line: oldLine, text: raw.slice(1) });
        removed.set(file, f);
      }
      oldLine++;
    } else if (raw.startsWith("+") && raw.includes(text)) added++;
  }
  return { removed: [...removed.values()], added };
}

/** The oldest commit before `removal` that changed the text's count in `file`: where it was first added. */
async function introducedIn(ctx: WhyContext, text: string, removal: string, file: string | undefined): Promise<CommitInfo | null> {
  const { repo } = ctx;
  if (!file) return null;
  const out = await repo.git(["log", `-S${text}`, "--no-merges", "--format=%H", `${removal}^`, "--", file], { allowFail: true });
  const oldest = out.split("\n").filter((l) => /^[0-9a-f]{40}$/.test(l)).at(-1);
  if (!oldest) return null;
  const c = await repo.commit(oldest);
  const pr = await repo.prFromHistory(c);
  return { sha: c.sha, short: c.sha.slice(0, 7), date: c.date, subject: c.subject, body: c.body, lines: 0, ...(pr ? { pr: { number: pr, title: c.subject, url: ctx.host ? `${ctx.host.remote.web}/${ctx.host.remote.owner}/${ctx.host.remote.repo}/pull/${pr}` : "", labels: [], via: "message" as const } } : {}) };
}
