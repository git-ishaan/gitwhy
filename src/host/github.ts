import type { Store } from "../cache.js";

export interface Remote {
  owner: string;
  repo: string;
  api: string;
  web: string;
}

/** A failure to reach or use the host. The answer is then built from local history and labeled partial. */
export class HostError extends Error {
  override name = "HostError";
}

/** github.com and GitHub Enterprise remotes, in https, ssh and scp-like forms. */
export function parseRemote(url: string | undefined, apiOverride?: string): Remote | undefined {
  if (!url) return undefined;
  const m = /^(?:(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|[^@/]+@([^:]+):)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) return undefined;
  const host = (m[1] ?? m[2] ?? "").toLowerCase();
  if (!host.includes("github")) return undefined;
  const api = apiOverride ?? (host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`);
  return { owner: m[3] as string, repo: m[4] as string, api: api.replace(/\/+$/, ""), web: `https://${host}` };
}

export interface ApiPull {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  merged_at: string | null;
  labels?: { name: string }[];
}

export interface ApiReviewComment {
  id: number;
  path: string;
  line: number | null;
  original_line: number | null;
  start_line?: number | null;
  original_start_line?: number | null;
  body: string;
  diff_hunk: string;
  html_url: string;
  created_at: string;
  in_reply_to_id?: number;
}

export interface ApiIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  created_at: string;
  closed_at?: string | null;
  labels?: ({ name: string } | string)[];
  pull_request?: unknown;
}

export interface ApiComment {
  body: string;
  html_url: string;
  created_at: string;
}

export interface GitHubOptions {
  token?: string;
  store?: Store;
  /** Ignore cached answers (they're still refreshed in the cache). */
  refresh?: boolean;
  fetch?: typeof fetch;
}

export class GitHub {
  constructor(
    readonly remote: Remote,
    private readonly opts: GitHubOptions,
  ) {}

  private get base() {
    return `${this.remote.api}/repos/${this.remote.owner}/${this.remote.repo}`;
  }

  /** GET with the local cache. A 404 is an answer ("no such PR") and is cached too; rate limits and outages aren't. */
  async get<T>(path: string): Promise<T | undefined> {
    const url = path.startsWith("http") ? path : `${this.base}${path}`;
    const cached = this.opts.refresh ? undefined : this.opts.store?.getHttp(url);
    if (cached) return cached.status === 404 ? undefined : (JSON.parse(cached.body) as T);
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(url, {
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "gitwhy (+https://github.com/git-ishaan/gitwhy)",
          ...(this.opts.token ? { authorization: `Bearer ${this.opts.token}` } : {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new HostError(`couldn't reach ${new URL(url).host} (${(err as Error).message})`);
    }
    if (res.status === 404 || res.status === 422) {
      this.opts.store?.putHttp(url, 404, "");
      return undefined;
    }
    if (res.status === 401) throw new HostError("GitHub rejected the token (401). Check GITHUB_TOKEN");
    if (res.status === 403 || res.status === 429) {
      const limited = res.headers.get("x-ratelimit-remaining") === "0" || res.status === 429;
      throw new HostError(limited ? "GitHub API rate limit reached; set GITHUB_TOKEN (or GH_TOKEN) to raise it" : "GitHub refused the request (403); a private repository needs GITHUB_TOKEN");
    }
    if (!res.ok) throw new HostError(`GitHub answered ${res.status}`);
    const body = await res.text();
    this.opts.store?.putHttp(url, res.status, body);
    return JSON.parse(body) as T;
  }

  /** Pull requests GitHub associates with a commit: works for merge, squash and rebase merges. Merged ones first. */
  async pullsForCommit(sha: string): Promise<ApiPull[]> {
    const pulls = (await this.get<ApiPull[]>(`/commits/${sha}/pulls`)) ?? [];
    return [...pulls].sort((a, b) => Number(b.merged_at !== null) - Number(a.merged_at !== null));
  }

  pull(number: number): Promise<ApiPull | undefined> {
    return this.get<ApiPull>(`/pulls/${number}`);
  }

  async reviewComments(number: number): Promise<ApiReviewComment[]> {
    const out: ApiReviewComment[] = [];
    for (let page = 1; page <= 3; page++) {
      const batch = (await this.get<ApiReviewComment[]>(`/pulls/${number}/comments?per_page=100&page=${page}`)) ?? [];
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  issue(number: number): Promise<ApiIssue | undefined> {
    return this.get<ApiIssue>(`/issues/${number}`);
  }

  async issueComments(number: number): Promise<ApiComment[]> {
    return (await this.get<ApiComment[]>(`/issues/${number}/comments?per_page=50`)) ?? [];
  }

  /** Recently closed pull requests, newest first, for the decision index. */
  async closedPulls(pages: number): Promise<ApiPull[]> {
    const out: ApiPull[] = [];
    for (let page = 1; page <= pages; page++) {
      const batch = (await this.get<ApiPull[]>(`/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`)) ?? [];
      out.push(...batch.filter((p) => p.merged_at !== null));
      if (batch.length < 100) break;
    }
    return out;
  }

  /** Recently closed issues (not pull requests), for the decision index. */
  async closedIssues(pages: number): Promise<ApiIssue[]> {
    const out: ApiIssue[] = [];
    for (let page = 1; page <= pages; page++) {
      const batch = (await this.get<ApiIssue[]>(`/issues?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`)) ?? [];
      out.push(...batch.filter((i) => !i.pull_request));
      if (batch.length < 100) break;
    }
    return out;
  }
}

/** Issue numbers a text refers to: "#77", "fixes #77", "owner/repo#77" and full issue URLs for this repository. */
export function issueRefs(text: string, remote?: Remote): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(/(?:^|[\s(,:])(?:([\w.-]+)\/([\w.-]+))?#(\d+)\b/g)) {
    if (m[1] && remote && (m[1].toLowerCase() !== remote.owner.toLowerCase() || (m[2] ?? "").toLowerCase() !== remote.repo.toLowerCase())) continue;
    out.add(Number(m[3]));
  }
  if (remote) {
    const prefix = `${remote.web}/${remote.owner}/${remote.repo}/`.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    for (const m of text.matchAll(new RegExp(`${prefix}(?:issues|pull)/(\\d+)`, "gi"))) out.add(Number(m[1]));
  }
  return [...out].sort((a, b) => a - b);
}
