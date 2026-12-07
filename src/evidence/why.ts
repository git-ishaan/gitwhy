import { type BlamedLine, type Commit, isUncommitted, type Repo } from "../git/repo.js";
import { type ApiPull, type ApiReviewComment, type ApiUser, type GitHub, HostError, issueRefs, prMentions } from "../host/github.js";
import { type Tracker, trackerKeys } from "../host/trackers.js";
import { type Author, type CommitInfo, EVIDENCE_KINDS, type Evidence, type Guard, type PullRef, type SessionInfo, type WhyAnswer } from "../model.js";
import { readSession } from "../sessions/notes.js";
import { distinctiveIdentifiers, identifiers, isVerbatim, mentions, normalize, quote } from "./quote.js";

export interface WhyContext {
  repo: Repo;
  /** Undefined when the host isn't consulted; `hostNote` says why. */
  host?: GitHub;
  hostNote?: string;
  /** Jira and Linear, when configured (SF3); keys like ENG-123 in commits and PRs are looked up there. */
  trackers?: Tracker[];
  /** Only these project or team keys count as tracker keys (GITWHY_ISSUE_KEYS). */
  trackerKeys?: string[];
  /** Code older than this (days since its last change) gets a "check before changing" guard. */
  guardDays: number;
  now?: Date;
}

/** Commits looked at per question: the ones that last changed the most lines of the range. */
const MAX_COMMITS = 6;
const MAX_ISSUES = 3;
const INCIDENT = /\b(?:incident|outage|post-?mortem|hotfix|regression|sev[- ]?[0-4]|p0)\b/i;

export type Draft = Omit<Evidence, "id"> & { rank: number; source_text: string };

/** A GitHub user as an evidence author; deleted accounts ("ghost", null) have none. */
const by = (u: ApiUser | null | undefined): { author?: Author } => (u?.login ? { author: { name: u.login, url: u.html_url } } : {});

/** Why lines start..end of `file` exist: every receipt found, ranked, quoted and linked. Never a guess. */
export async function why(ctx: WhyContext, file: string, start: number, end: number): Promise<WhyAnswer> {
  const { repo } = ctx;
  const total = await repo.lineCount(file);
  if (start < 1 || end < start || start > total) throw new RangeError(`Lines ${start}-${end} aren't in ${file} (it has ${total} lines).`);
  const last = Math.min(end, total);
  const blamed = await repo.blame(file, start, last);
  const notes: string[] = [];
  let hostNote = ctx.hostNote;

  const byCommit = new Map<string, BlamedLine[]>();
  let uncommitted = 0;
  for (const l of blamed) {
    if (isUncommitted(l.sha)) uncommitted++;
    else byCommit.set(l.sha, [...(byCommit.get(l.sha) ?? []), l]);
  }
  if (uncommitted > 0) notes.push(`${uncommitted} line${uncommitted === 1 ? " isn't" : "s aren't"} committed yet.`);
  const shas = [...byCommit.keys()].sort((a, b) => (byCommit.get(b)?.length ?? 0) - (byCommit.get(a)?.length ?? 0));
  if (shas.length > MAX_COMMITS) notes.push(`${shas.length} commits changed these lines; the ${MAX_COMMITS} that changed the most are shown.`);

  const hints = identifiers(blamed.map((l) => l.text));
  const distinctive = distinctiveIdentifiers(blamed.map((l) => l.text));
  const drafts: Draft[] = [];
  const commits: CommitInfo[] = [];
  const sessions: SessionInfo[] = [];
  const labelsAndTitles: string[] = [];

  // Commits are looked up in parallel; their results are merged in order afterwards, so the output is stable.
  const perCommit = await Promise.all(shas.slice(0, MAX_COMMITS).map((sha) => explainCommit(ctx, sha, byCommit.get(sha) as BlamedLine[], hints, distinctive)));
  for (const r of perCommit) {
    commits.push(r.info);
    drafts.push(...r.mine);
    labelsAndTitles.push(...r.tags);
    if (r.session) sessions.push(r.session);
    notes.push(...r.notes);
    hostNote ??= r.hostFailure;
  }
  if (hostNote) notes.push(`Code host not consulted: ${hostNote}. Only local history is shown.`);

  const evidence = rankChecked(drafts);
  const byDate = [...commits].sort((a, b) => a.date.localeCompare(b.date));
  const status: WhyAnswer["status"] = evidence.length === 0 ? "none" : hostNote || !ctx.host ? "partial" : "found";
  return {
    file,
    start,
    end: last,
    status,
    introduced: byDate[0] ?? null,
    lastChanged: byDate.at(-1) ?? null,
    commits,
    evidence,
    summary: summarize(evidence),
    sessions,
    guard: guard(ctx, byDate.at(-1), [...labelsAndTitles, ...evidence.filter((e) => e.kind !== "commit-message").map((e) => e.quote)]),
    notes,
  };
}

/** Commits a pull request is checked against when matching by change; bigger ones are only compared as a whole. */
const MAX_PR_COMMITS = 10;

interface FoundPull {
  pull: ApiPull;
  via: PullRef["via"];
  /** Shown with the answer when GitHub itself doesn't link the commit to the pull request. */
  note?: string;
}

/**
 * The pull request a commit came from. GitHub's commit → PR link covers merge, squash and button rebases; the
 * history covers "(#12)", PR-URL trailers and merge commits. Commits rebased or cherry-picked by hand (curl,
 * for one) have neither, so the commit message's "Closes #12" and a search by title are tried, and a candidate
 * is only accepted when the change is provably the same (git patch-id) or the message closes an unmerged PR.
 */
export interface CommitExplanation {
  info: CommitInfo;
  mine: Draft[];
  /** PR and issue titles and labels, for the incident guard. */
  tags: string[];
  session?: SessionInfo;
  hostFailure?: string;
  /** Shown with the answer: how a PR was matched, a tracker that couldn't be read. */
  notes: string[];
}

/**
 * Everything recorded about why one commit changed `lines`: its pull request (description and review threads on
 * those lines), linked issues, the commit message and any agent session. Shared by `why` and `deleted`.
 */
export async function explainCommit(ctx: WhyContext, sha: string, lines: BlamedLine[], hints: Set<string>, distinctive: Set<string>): Promise<CommitExplanation> {
  const { repo } = ctx;
  const mine: Draft[] = [];
  const tags: string[] = [];
  let hostFailure: string | undefined;
  const commit = await repo.commit(sha);
  const info: CommitInfo = { sha, short: sha.slice(0, 7), date: commit.date, subject: commit.subject, body: commit.body, lines: lines.length };
  const notes: string[] = [];
  let prText = "";
  if (ctx.host && !ctx.hostNote) {
    try {
      const found = await findPull(ctx, commit);
      const pull = found?.pull;
      if (found && pull) {
        info.pr = pullRef(pull, found.via);
        if (found.note) notes.push(found.note);
        prText = `${pull.title}\n${pull.body ?? ""}`;
        mine.push(...(await pullEvidence(ctx.host, pull, lines, sha, hints)));
        tags.push(pull.title, ...(pull.labels ?? []).map((l) => l.name));
        const refs = issueRefs(`${pull.title}\n${pull.body ?? ""}\n${commit.subject}\n${commit.body}`, ctx.host.remote).filter((n) => n !== pull.number);
        for (const n of refs.slice(0, MAX_ISSUES)) {
          const issue = await issueEvidence(ctx.host, n, sha, hints, distinctive);
          mine.push(...issue.drafts);
          tags.push(...issue.labels);
        }
      }
    } catch (err) {
      if (!(err instanceof HostError)) throw err;
      hostFailure = err.message;
    }
  }
  if (!info.pr) {
    // Without the host, a squash "(#12)" or a "Merge pull request #12" merge commit still names the PR.
    const n = await repo.prFromHistory(commit);
    if (n) info.pr = { number: n, title: commit.subject, url: ctx.host ? `${ctx.host.remote.web}/${ctx.host.remote.owner}/${ctx.host.remote.repo}/pull/${n}` : "", labels: [], via: "message" };
  }
  if (ctx.trackers?.length) {
    const keys = trackerKeys(`${commit.subject}\n${commit.body}\n${prText}`, ctx.trackerKeys).slice(0, MAX_ISSUES);
    try {
      for (const key of keys) {
        const found = await trackerEvidence(ctx.trackers, key, sha, hints);
        mine.push(...found.drafts);
        tags.push(...found.labels);
      }
    } catch (err) {
      if (!(err instanceof HostError)) throw err;
      notes.push(`Issue tracker not consulted: ${err.message}.`);
    }
  }
  const message = commitEvidence(commit, info, Boolean(ctx.hostNote ?? hostFailure) || !ctx.host, hints);
  if (message) mine.push(message);
  const session = await readSession(repo, sha);
  if (session?.excerpt) mine.push({ kind: "agent-session", source: `${session.agent} session ${session.sessionId.slice(0, 8)}`, quote: session.excerpt, commit: sha, rank: 0, source_text: session.excerpt });
  return { info, mine, tags, ...(session ? { session } : {}), ...(hostFailure ? { hostFailure } : {}), notes };
}

/** Ranked evidence with IDs from E<first>, after checking every quote is verbatim. */
export function rankChecked(drafts: Draft[], first = 1): Evidence[] {
  const evidence = rank(drafts).map((e, i) => ({ ...e, id: `E${first + i}` }));
  for (const e of evidence) if (!isVerbatim(e.quote, (drafts.find((d) => d.quote === e.quote) as Draft).source_text)) throw new Error(`internal: quote for ${e.source} isn't verbatim`);
  return evidence;
}

async function findPull(ctx: WhyContext, commit: Commit): Promise<FoundPull | undefined> {
  const host = ctx.host as GitHub;
  const associated = (await host.pullsForCommit(commit.sha)).find((p) => p.merged_at !== null);
  if (associated) {
    const p = await host.pull(associated.number);
    if (p) return { pull: p, via: "host" };
  }
  // Merge commits made outside GitHub's merge button, or forks: the number in the history.
  const n = await ctx.repo.prFromHistory(commit);
  if (n) {
    const p = await host.pull(n);
    if (p) return { pull: p, via: "message" };
  }
  if (commit.parents.length !== 1) return undefined;
  let localId: string | undefined | null = null;
  const local = async () => (localId === null ? (localId = await ctx.repo.patchId(commit.sha)) : localId);
  const short = commit.sha.slice(0, 7);
  for (const m of prMentions(`${commit.subject}\n${commit.body}`, host.remote).slice(0, 3)) {
    const p = await host.pull(m.number);
    if (!p) continue; // an issue, not a pull request
    if (await sameChange(ctx, p.number, await local())) return { pull: p, via: "patch-id", note: `PR #${p.number} has the same change as commit ${short} (git patch-id); GitHub doesn't link them.` };
    // "Closes #12" on a pull request that was closed without merging: the change was landed by hand.
    if (m.closing && p.merged_at === null) return { pull: p, via: "message", note: `PR #${p.number} is closed by commit ${short}'s message; GitHub doesn't link them.` };
  }
  // Nothing in the message: a pull request with the commit's title, accepted only if its change is identical.
  let candidates: number[] = [];
  try {
    candidates = await host.searchPulls(commit.subject);
  } catch (err) {
    if (!(err instanceof HostError)) throw err;
  }
  for (const c of candidates.slice(0, 2)) {
    if (!(await sameChange(ctx, c, await local()))) continue;
    const p = await host.pull(c);
    if (p) return { pull: p, via: "patch-id", note: `PR #${p.number} has the same change as commit ${short} (git patch-id); GitHub doesn't link them.` };
  }
  return undefined;
}

/** True when the pull request's whole diff, or one of its commits, is the same change as the local commit. */
async function sameChange(ctx: WhyContext, number: number, localId: string | undefined): Promise<boolean> {
  if (!localId) return false;
  const host = ctx.host as GitHub;
  try {
    const whole = await host.diff(`/pulls/${number}`);
    if (whole && (await ctx.repo.patchIdOf(whole)) === localId) return true;
    const commits = await host.pullCommits(number);
    if (commits.length > MAX_PR_COMMITS) return false;
    for (const c of commits) {
      const d = await host.diff(`/commits/${c.sha}`);
      if (d && (await ctx.repo.patchIdOf(d)) === localId) return true;
    }
  } catch (err) {
    // A diff GitHub won't serve (too large) or a rate limit: the match just isn't proven.
    if (!(err instanceof HostError)) throw err;
  }
  return false;
}

const pullRef = (p: ApiPull, via: PullRef["via"]): PullRef => ({ number: p.number, title: p.title, url: p.html_url, labels: (p.labels ?? []).map((l) => l.name), via, ...(p.merged_at ? { mergedAt: p.merged_at } : {}) });

/** The PR description, and review threads on the asked lines (matched by path and line, or by the line's text in the diff hunk). */
async function pullEvidence(host: GitHub, pull: ApiPull, lines: BlamedLine[], sha: string, hints: Set<string>): Promise<Draft[]> {
  const out: Draft[] = [];
  const comments = await host.reviewComments(pull.number);
  const files = new Set(lines.map((l) => l.origFile));
  const texts = lines.map((l) => normalize(l.text)).filter((t) => t.length >= 6);
  const onLines = (c: ApiReviewComment) => {
    if (!files.has(c.path)) return false;
    const hunkLast = normalize((c.diff_hunk.split("\n").at(-1) ?? "").replace(/^[+\- ]/, ""));
    if (hunkLast.length >= 6 && texts.includes(hunkLast)) return true;
    const lo = c.original_start_line ?? c.start_line ?? c.original_line ?? c.line;
    const hi = c.original_line ?? c.line;
    return lo !== null && lo !== undefined && hi !== null && hi !== undefined && lines.some((l) => l.origLine >= lo - 1 && l.origLine <= hi + 1);
  };
  const roots = new Set(comments.filter((c) => !c.in_reply_to_id && onLines(c)).map((c) => c.id));
  for (const c of comments) {
    if (!(roots.has(c.id) || (c.in_reply_to_id !== undefined && roots.has(c.in_reply_to_id)))) continue;
    const q = quote(c.body, hints);
    if (!q) continue;
    const line = c.original_line ?? c.line;
    out.push({ kind: "review-comment", source: `PR #${pull.number} review${line ? ` on L${line}` : ""}`, quote: q, url: c.html_url, commit: sha, date: c.created_at, ...by(c.user), rank: 0, source_text: c.body });
  }
  const body = pull.body?.trim() ? pull.body : pull.title;
  const q = quote(body, hints);
  if (q) out.push({ kind: "pr-description", source: `PR #${pull.number} "${pull.title}"`, quote: q, url: pull.html_url, commit: sha, ...(pull.merged_at ? { date: pull.merged_at } : {}), ...by(pull.user), rank: 0, source_text: body });
  return out;
}

async function issueEvidence(host: GitHub, n: number, sha: string, hints: Set<string>, distinctive: Set<string>): Promise<{ drafts: Draft[]; labels: string[] }> {
  const issue = await host.issue(n);
  // References to other pull requests aren't issues; their own commits explain them.
  if (!issue || issue.pull_request) return { drafts: [], labels: [] };
  const drafts: Draft[] = [];
  const text = `${issue.title}\n\n${issue.body ?? ""}`;
  const q = quote(text, hints);
  if (q) drafts.push({ kind: "issue", source: `Issue #${n} "${issue.title}"`, quote: q, url: issue.html_url, commit: sha, date: issue.created_at, ...by(issue.user), rank: 0, source_text: text });
  const comments = await host.issueComments(n);
  // Only discussion about this code: a comment must name a distinctive identifier from the asked lines.
  for (const c of comments.slice(0, 20)) {
    if (!mentions(c.body, distinctive) || drafts.length >= 4) continue;
    const cq = quote(c.body, hints);
    if (cq) drafts.push({ kind: "issue-comment", source: `Issue #${n} comment`, quote: cq, url: c.html_url, commit: sha, date: c.created_at, ...by(c.user), rank: 0, source_text: c.body });
  }
  return { drafts, labels: [issue.title, ...(issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name))] };
}

/** A Jira or Linear issue as evidence: the first configured tracker that has the key answers. */
async function trackerEvidence(trackers: Tracker[], key: string, sha: string, hints: Set<string>): Promise<{ drafts: Draft[]; labels: string[] }> {
  for (const t of trackers) {
    const issue = await t.issue(key);
    if (!issue) continue;
    const text = `${issue.title}\n\n${issue.text}`;
    const q = quote(text, hints);
    const drafts: Draft[] = q ? [{ kind: "issue", source: `${t.name} ${issue.key} "${issue.title}"`, quote: q, url: issue.url, commit: sha, ...(issue.created ? { date: issue.created } : {}), ...(issue.author ? { author: { name: issue.author } } : {}), rank: 0, source_text: text }] : [];
    return { drafts, labels: [issue.title] };
  }
  return { drafts: [], labels: [] };
}

/**
 * The commit message is evidence when it says more than a subject, or when it's all there is (offline).
 * Online, a bare subject with no PR is "no recorded reason".
 */
function commitEvidence(commit: Commit, info: CommitInfo, localOnly: boolean, hints: Set<string>): Draft | undefined {
  const text = commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject;
  if (!commit.body && !localOnly) return undefined;
  const q = quote(text, hints);
  return q ? { kind: "commit-message", source: `Commit ${info.short}`, quote: q, commit: commit.sha, date: commit.date, ...(commit.author ? { author: { name: commit.author } } : {}), rank: 0, source_text: text } : undefined;
}

function rank(drafts: Draft[]): Evidence[] {
  const seen = new Set<string>();
  return drafts
    .filter((d) => {
      const key = `${d.kind}\0${d.url ?? d.commit}\0${d.quote}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((d, i) => ({ d, i }))
    .sort((a, b) => EVIDENCE_KINDS.indexOf(a.d.kind) - EVIDENCE_KINDS.indexOf(b.d.kind) || a.i - b.i)
    .map(({ d }, i) => {
      const { rank: _rank, source_text: _text, ...e } = d;
      return { id: `E${i + 1}`, ...e };
    });
}

/**
 * A summary made only of quoted sentences: the first sentence of the top receipt of each kind, each citing it.
 * It can't say anything the receipts don't.
 */
export function summarize(evidence: Evidence[]): WhyAnswer["summary"] {
  const out: WhyAnswer["summary"] = [];
  const kinds = new Set<string>();
  for (const e of evidence) {
    // Issue comments are discussion, not the recorded reason; they stay in the evidence list only.
    if (e.kind === "issue-comment" || kinds.has(e.kind) || out.length >= 3) continue;
    kinds.add(e.kind);
    const first = e.quote.split(" … ")[0] as string;
    out.push({ text: first, cites: [e.id] });
  }
  return out;
}

/** Every summary sentence cites existing evidence and appears verbatim in it. */
export function validateSummary(summary: WhyAnswer["summary"], evidence: Evidence[]): string[] {
  const problems: string[] = [];
  for (const s of summary) {
    if (s.cites.length === 0) problems.push(`uncited: "${s.text}"`);
    for (const id of s.cites) {
      const e = evidence.find((x) => x.id === id);
      if (!e) problems.push(`cites missing ${id}: "${s.text}"`);
      else if (!normalize(e.quote).includes(normalize(s.text.replace(/…$/, "")))) problems.push(`not in ${id}: "${s.text}"`);
    }
  }
  return problems;
}

function guard(ctx: WhyContext, newest: CommitInfo | undefined, texts: string[]): Guard {
  const now = ctx.now ?? new Date();
  const ageDays = newest ? Math.max(0, Math.floor((now.getTime() - Date.parse(newest.date)) / 86_400_000)) : 0;
  const incidentLinked = texts.some((t) => INCIDENT.test(t));
  const old = newest !== undefined && ageDays >= ctx.guardDays;
  const reason = incidentLinked ? "a pull request or issue behind these lines mentions an incident, outage, regression or hotfix" : old ? `unchanged for ${ageDays} days (threshold ${ctx.guardDays})` : undefined;
  return { ageDays, incidentLinked, checkBeforeChanging: incidentLinked || old, ...(reason ? { reason } : {}) };
}
