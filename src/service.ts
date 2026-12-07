import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { defaultCachePath, Store } from "./cache.js";
import { buildIndex, indexedCount, type IndexReport, searchDecisions } from "./decisions/index.js";
import { type DeletedAnswer, deleted } from "./evidence/deleted.js";
import { why, type WhyContext } from "./evidence/why.js";
import { trackersFromEnv } from "./host/trackers.js";
import { Repo } from "./git/repo.js";
import { findSymbol } from "./git/symbol.js";
import { GitHub, HostError, parseRemote } from "./host/github.js";
import { type Decision, type HistoryEntry, UserError, type WhyAnswer } from "./model.js";

export interface ServiceOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Don't contact the code host; answers use local history and are labeled partial. */
  offline?: boolean;
  refresh?: boolean;
  /** Path of the SQLite cache, or ":memory:". */
  cache?: string;
  guardDays?: number;
  fetch?: typeof fetch;
}

export const DEFAULT_GUARD_DAYS = 90;

/** One repository, its local cache and (when available) its GitHub host: everything the CLI and MCP tools answer from. */
export class GitWhy {
  private constructor(
    readonly repo: Repo,
    readonly store: Store,
    private readonly ctx: WhyContext,
    private readonly cwd: string,
  ) {}

  static async open(opts: ServiceOptions): Promise<GitWhy> {
    const repo = await Repo.open(opts.cwd);
    const store = new Store(opts.cache ?? defaultCachePath(opts.env));
    const remote = parseRemote(await repo.remoteUrl(), opts.env.GITHUB_API_URL);
    const token = opts.env.GITHUB_TOKEN || opts.env.GH_TOKEN || undefined;
    const ctx: WhyContext = { repo, guardDays: opts.guardDays ?? DEFAULT_GUARD_DAYS };
    if (opts.offline) ctx.hostNote = "--offline";
    else if (!remote) ctx.hostNote = "no GitHub remote (origin)";
    else ctx.host = new GitHub(remote, { store, ...(token ? { token } : {}), ...(opts.refresh ? { refresh: true } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
    if (!opts.offline) {
      const trackers = trackersFromEnv(opts.env, store, opts.fetch);
      if (trackers.length) ctx.trackers = trackers;
      const only = opts.env.GITWHY_ISSUE_KEYS?.split(",").map((k) => k.trim().toUpperCase()).filter(Boolean);
      if (only?.length) ctx.trackerKeys = only;
    }
    return new GitWhy(repo, store, ctx, opts.cwd);
  }

  close(): void {
    this.store.close();
  }

  private path(file: string): string {
    return this.repo.relativePath(file, this.cwd);
  }

  whyLine(file: string, line: number): Promise<WhyAnswer> {
    return this.whyRange(file, line, line);
  }

  async whyRange(file: string, start: number, end: number): Promise<WhyAnswer> {
    try {
      return await why(this.ctx, this.path(file), start, end);
    } catch (err) {
      if (err instanceof RangeError) throw new UserError(err.message);
      throw err;
    }
  }

  async whySymbol(file: string, symbol: string): Promise<WhyAnswer & { symbol: string; kind: string; history: HistoryEntry[] }> {
    const rel = this.path(file);
    const text = await readFile(join(this.repo.root, rel), "utf8");
    const range = findSymbol(rel, text, symbol);
    const answer = await why(this.ctx, rel, range.start, range.end);
    // The function's own history: every commit that changed its lines, followed back through edits (git log -L).
    const shas = await this.repo.rangeHistory(rel, range.start, range.end, 20);
    const history: HistoryEntry[] = [];
    for (const sha of shas) {
      const c = await this.repo.commit(sha);
      const pr = await this.repo.prFromHistory(c);
      history.push({ sha, short: sha.slice(0, 7), date: c.date, subject: c.subject, added: 0, removed: 0, ...(pr ? { pr } : {}) });
    }
    return { ...answer, symbol, kind: range.kind, history };
  }

  /**
   * When and why `text` was removed (SF2). `path` limits the search to a file or folder, which may no longer
   * exist (that's often the point), so it's only resolved, not checked.
   */
  async deleted(text: string, path?: string): Promise<DeletedAnswer> {
    let rel: string | undefined;
    if (path) {
      rel = relative(realpathSync.native(this.repo.root), resolve(realpathSync.native(this.cwd), path)).split("\\").join("/");
      if (rel.startsWith("..") || isAbsolute(rel)) throw new UserError(`${path} is outside the repository at ${this.repo.root}.`);
    }
    return deleted(this.ctx, text, rel || undefined);
  }

  /** Key changes to a file: newest first, following renames, with the pull request each came from when known. */
  async historyOf(file: string, limit = 30): Promise<{ file: string; entries: HistoryEntry[]; notes: string[] }> {
    const rel = this.path(file);
    const entries = await this.repo.fileHistory(rel, limit);
    const notes: string[] = [];
    if (this.ctx.host) {
      try {
        for (const e of entries.filter((x) => !x.pr).slice(0, 15)) {
          const pr = (await this.ctx.host.pullsForCommit(e.sha)).find((p) => p.merged_at !== null);
          if (pr) e.pr = pr.number;
        }
      } catch (err) {
        if (!(err instanceof HostError)) throw err;
        notes.push(`Pull requests from commit messages only: ${err.message}.`);
      }
    }
    return { file: rel, entries, notes };
  }

  /** Decision records matching the query. Builds a local-only index on first use. */
  async decisions(query: string): Promise<{ query: string; results: Decision[]; notes: string[] }> {
    const notes: string[] = [];
    if (indexedCount(this.store, this.repo) === 0) {
      const report = await buildIndex(this.repo, this.store, undefined, { pages: 0 });
      notes.push(`Indexed ${report.records} decision${report.records === 1 ? "" : "s"} from docs and commit messages. Run \`gitwhy index\` to add pull requests and issues.`);
    }
    return { query, results: searchDecisions(this.store, this.repo, query), notes };
  }

  index(pages = 3): Promise<IndexReport> {
    return buildIndex(this.repo, this.store, this.ctx.host, { pages });
  }
}
