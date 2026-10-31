import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** How long a cached host answer is reused. Merged pull requests rarely change; issues can, so a week is the compromise. */
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function defaultCachePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GITWHY_CACHE) return env.GITWHY_CACHE;
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "gitwhy", "cache.db");
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "gitwhy", "cache.db");
}

/**
 * node:sqlite prints an "experimental" warning on some Node versions. It's loaded lazily and that one
 * warning is filtered, so other warnings still show.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (/SQLite/i.test(text)) return;
    (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = original;
  }
}

/** Local SQLite store: host API answers keyed by URL, and the decision index. Nothing in it leaves the machine. */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS http (key TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, fetched_at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS decisions USING fts5(repo UNINDEXED, statement, kind UNINDEXED, title, location UNINDEXED, date UNINDEXED, tokenize = 'porter');
    `);
  }

  getHttp(key: string): { status: number; body: string } | undefined {
    const row = this.db.prepare("SELECT status, body, fetched_at FROM http WHERE key = ?").get(key) as { status: number; body: string; fetched_at: number } | undefined;
    if (!row || Date.now() - row.fetched_at > TTL_MS) return undefined;
    return { status: row.status, body: row.body };
  }

  putHttp(key: string, status: number, body: string): void {
    this.db.prepare("INSERT OR REPLACE INTO http (key, status, body, fetched_at) VALUES (?, ?, ?, ?)").run(key, status, body, Date.now());
  }

  close(): void {
    this.db.close();
  }
}
