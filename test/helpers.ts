import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const made: string[] = [];
export function cleanup(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

export function tempDir(prefix = "gitwhy-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

/** A throwaway repository with deterministic dates. `commit` returns the new commit's sha. */
export class FixtureRepo {
  readonly dir: string;
  private day = 0;

  constructor(remote = "https://github.com/acme/shop.git") {
    this.dir = tempDir();
    this.git("init", "-q", "-b", "main");
    this.git("config", "user.email", "dev@example.com");
    this.git("config", "user.name", "Dev");
    this.git("config", "commit.gpgsign", "false");
    if (remote) this.git("remote", "add", "origin", remote);
  }

  git(...args: string[]): string {
    return this.gitEnv({}, ...args);
  }

  gitEnv(env: NodeJS.ProcessEnv, ...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } }).trim();
  }

  write(files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.dir, path)), { recursive: true });
      writeFileSync(join(this.dir, path), text);
    }
  }

  /** Commits the given files (and any deletions already made) with a date one day after the previous commit. */
  commit(message: string, files: Record<string, string> = {}, env: NodeJS.ProcessEnv = {}): string {
    this.write(files);
    this.git("add", "-A");
    const date = new Date(Date.UTC(2024, 0, 1 + this.day++)).toISOString();
    this.gitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, ...env }, "commit", "-q", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }
}

export interface FakeApi {
  url: string;
  requests: string[];
  routes: Map<string, unknown>;
  /** Respond to every request with this status (e.g. 403 for a rate limit). */
  failWith?: number | undefined;
  close: () => Promise<void>;
}

/** A GitHub REST API stand-in: exact path → JSON body; anything else is a 404. */
export async function fakeGitHub(routes: Record<string, unknown> = {}): Promise<FakeApi> {
  const api: FakeApi = { url: "", requests: [], routes: new Map(Object.entries(routes)), close: async () => {} };
  const server: Server = createServer((req, res) => {
    const path = req.url ?? "/";
    api.requests.push(path);
    if (api.failWith) {
      res.writeHead(api.failWith, { "content-type": "application/json", "x-ratelimit-remaining": "0" });
      return res.end("{}");
    }
    // Diffs are routed as "<path>#diff" (GitHub serves them for Accept: application/vnd.github.diff).
    if (String(req.headers.accept ?? "").includes("diff")) {
      const diff = api.routes.get(`${path}#diff`);
      res.writeHead(diff === undefined ? 404 : 200, { "content-type": "text/plain" });
      return res.end(diff === undefined ? "" : String(diff));
    }
    const body = api.routes.get(path);
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? { message: "Not Found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api.close = () => new Promise((resolve) => server.close(() => resolve()));
  return api;
}

/** Paths the GitHub adapter requests for owner/repo. */
export const R = "/repos/acme/shop";

export function pull(number: number, title: string, body: string, extra: Record<string, unknown> = {}) {
  return { number, title, body, html_url: `https://github.com/acme/shop/pull/${number}`, merged_at: "2024-02-01T00:00:00Z", labels: [], ...extra };
}

export async function run(argv: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number; stdout: string; stderr: string }> {
  const { main } = await import("../src/cli.js");
  let stdout = "";
  let stderr = "";
  const code = await main(argv, { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`), cwd: opts.cwd, env: opts.env ?? {}, isTTY: false });
  return { code, stdout, stderr };
}
