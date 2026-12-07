import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { type HistoryEntry, UserError } from "../model.js";

const run = promisify(execFile);
/** Field separator in git output; format strings use git's own %x00 escape, since arguments can't contain NUL. */
const NUL = "\x00";
const UNCOMMITTED = /^0{40}$/;

/** One line of `git blame --porcelain`: which commit last changed it, and where the line was in that commit. */
export interface BlamedLine {
  line: number;
  sha: string;
  origFile: string;
  origLine: number;
  text: string;
}

export interface Commit {
  sha: string;
  date: string;
  author: string;
  subject: string;
  body: string;
  parents: string[];
}

export class Repo {
  private constructor(readonly root: string) {}

  /** The repository that contains `cwd`. */
  static async open(cwd: string): Promise<Repo> {
    try {
      const { stdout } = await run("git", ["rev-parse", "--show-toplevel"], { cwd });
      return new Repo(stdout.trim());
    } catch {
      throw new UserError("Not inside a git repository. Run gitwhy from your project folder.");
    }
  }

  async git(args: string[], opts: { allowFail?: boolean } = {}): Promise<string> {
    try {
      const { stdout } = await run("git", args, { cwd: this.root, maxBuffer: 256 * 1024 * 1024 });
      return stdout;
    } catch (err) {
      if (opts.allowFail) return "";
      const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim();
      throw new UserError(`git ${args[0]} failed: ${stderr || (err as Error).message}`);
    }
  }

  /** A path from the user (absolute, or relative to `cwd`) → a path relative to the repository root, checked to exist. */
  relativePath(file: string, cwd: string): string {
    const abs = isAbsolute(file) ? file : resolve(cwd, file);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new UserError(`${file} doesn't exist. Give a path to a file in the repository.`);
    // Resolve both sides the same way git does: symlinks (macOS /var is /private/var) and Windows 8.3 short names (RUNNER~1).
    const rel = relative(realpathSync.native(this.root), realpathSync.native(abs)).split("\\").join("/");
    if (rel.startsWith("..") || isAbsolute(rel)) throw new UserError(`${file} is outside the repository at ${this.root}.`);
    return rel;
  }

  async lineCount(file: string): Promise<number> {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(resolve(this.root, file), "utf8");
    return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  }

  /**
   * Blame with whitespace ignored and moves/copies detected (-w -M -C -C), so code that was moved or
   * copied from another file is attributed to the commit that first wrote it.
   */
  async blame(file: string, start: number, end: number): Promise<BlamedLine[]> {
    const out = await this.git(["blame", "-w", "-M", "-C", "-C", "--porcelain", "-L", `${start},${end}`, "--", file]);
    const lines: BlamedLine[] = [];
    const filenames = new Map<string, string>();
    let current: Partial<BlamedLine> | undefined;
    for (const raw of out.split("\n")) {
      const header = /^([0-9a-f]{40}) (\d+) (\d+)(?: \d+)?$/.exec(raw);
      if (header) {
        current = { sha: header[1] as string, origLine: Number(header[2]), line: Number(header[3]) };
        continue;
      }
      if (!current) continue;
      if (raw.startsWith("filename ")) filenames.set(current.sha as string, raw.slice(9));
      else if (raw.startsWith("\t")) {
        lines.push({ ...(current as BlamedLine), origFile: filenames.get(current.sha as string) ?? file, text: raw.slice(1) });
        current = undefined;
      }
    }
    return lines;
  }

  async commit(sha: string): Promise<Commit> {
    const out = await this.git(["show", "-s", "--format=%H%x00%cI%x00%P%x00%an%x00%s%x00%b", sha]);
    const [full = sha, date = "", parents = "", author = "", subject = "", body = ""] = out.split(NUL);
    return { sha: full, date, author, parents: parents.split(" ").filter(Boolean), subject, body: body.trim() };
  }

  /** Every commit that changed lines start..end, newest first (git log -L follows the range back through edits). */
  async rangeHistory(file: string, start: number, end: number, limit = 50): Promise<string[]> {
    const out = await this.git(["log", "-L", `${start},${end}:${file}`, "-s", `--format=%H`, `-n`, String(limit)], { allowFail: true });
    return out.split("\n").filter((l) => /^[0-9a-f]{40}$/.test(l));
  }

  /** Key changes to a file, following renames: newest first, with line counts and any pull request number in the message. */
  async fileHistory(file: string, limit = 30): Promise<HistoryEntry[]> {
    // Each commit starts with \x01; its fields are NUL-separated, followed by --numstat lines.
    const out = await this.git(["log", "--follow", "-n", String(limit), "--numstat", "--format=%x01%H%x00%cI%x00%s", "--", file]);
    const entries: HistoryEntry[] = [];
    for (const block of out.split("\x01")) {
      const [sha, date, rest = ""] = block.split(NUL);
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
      const [subject = "", ...stats] = rest.split("\n");
      let added = 0;
      let removed = 0;
      for (const s of stats) {
        const m = /^(\d+|-)\t(\d+|-)\t/.exec(s);
        if (m) {
          added += m[1] === "-" ? 0 : Number(m[1]);
          removed += m[2] === "-" ? 0 : Number(m[2]);
        }
      }
      const pr = prFromMessage(subject);
      entries.push({ sha, short: sha.slice(0, 7), date: date ?? "", subject, added, removed, ...(pr ? { pr } : {}) });
    }
    return entries;
  }

  /**
   * The pull request a commit arrived in, from local history alone: its own message ("Fix x (#12)" from a squash
   * merge), a PR-URL trailer, or the merge commit that brought it into HEAD ("Merge pull request #12 from …" or "Add x (#12)").
   */
  async prFromHistory(commit: Commit): Promise<number | undefined> {
    const own = prFromMessage(commit.subject);
    if (own) return own;
    // Projects that land commits with a tool (Node.js, for one) record the PR in a trailer.
    const trailer = /^PR-URL:\s*\S+\/pull\/(\d+)\s*$/m.exec(commit.body);
    if (trailer) return Number(trailer[1]);
    // The merge that brought the commit in: the oldest commit on the first-parent line that descends from it. Its
    // first parent can't descend from the commit (it would be older on that line), so no ancestry check is needed.
    // Only that merge counts; later merges on a linear history also descend from the commit (curl: 2000–2010 commits
    // were credited to PR #19, "typo", from 2011). "Merge branch 'dev'" carries no number: follow its merged side.
    // (git's --first-parent can't be combined with --ancestry-path here: it limits ancestry to first parents too.)
    let tip = "HEAD";
    for (let depth = 0; depth < 3; depth++) {
      const mainline = new Set((await this.git(["rev-list", "--first-parent", `${commit.sha}..${tip}`], { allowFail: true })).split("\n").filter(Boolean));
      const descendants = await this.git(["log", "--ancestry-path", "--topo-order", "--reverse", "--format=%H%x00%P%x00%s", `${commit.sha}..${tip}`], { allowFail: true });
      const line = descendants.split("\n").find((l) => mainline.has(l.slice(0, l.indexOf(NUL))));
      if (!line) return undefined;
      const [, parents = "", subject = ""] = line.split(NUL);
      const [first, merged] = parents.split(" ");
      if (!merged || first === commit.sha) return undefined; // landed directly on this line
      const n = prFromMessage(subject);
      if (n) return n;
      tip = merged;
    }
    return undefined;
  }

  /** git's stable patch ID of a commit's change: equal for the same change after a rebase or cherry-pick. */
  async patchId(sha: string): Promise<string | undefined> {
    const diff = await this.git(["diff-tree", "-p", "--no-color", "--no-commit-id", "-r", sha], { allowFail: true });
    return diff ? this.patchIdOf(diff) : undefined;
  }

  /** Patch ID of a unified diff (for example a pull request's diff from the host). */
  patchIdOf(diff: string): Promise<string | undefined> {
    return new Promise((resolvePromise) => {
      const child = spawn("git", ["patch-id", "--stable"], { cwd: this.root });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.on("error", () => resolvePromise(undefined));
      child.on("close", () => resolvePromise(/^[0-9a-f]{40}/.exec(out)?.[0]));
      child.stdin.on("error", () => {});
      child.stdin.end(diff);
    });
  }

  async remoteUrl(): Promise<string | undefined> {
    for (const name of ["origin", "upstream"]) {
      const url = (await this.git(["remote", "get-url", name], { allowFail: true })).trim();
      if (url) return url;
    }
    const first = (await this.git(["remote"], { allowFail: true })).split("\n")[0];
    return first ? (await this.git(["remote", "get-url", first], { allowFail: true })).trim() || undefined : undefined;
  }

  /** The note attached to a commit in refs/notes/<ref>, if any. */
  async note(ref: string, sha: string): Promise<string | undefined> {
    const out = await this.git(["notes", `--ref=${ref}`, "show", sha], { allowFail: true });
    return out.trim() || undefined;
  }
}

export const isUncommitted = (sha: string) => UNCOMMITTED.test(sha);

/** "Fix retries (#482)" → 482; "Merge pull request #482 from x/y" → 482. */
export function prFromMessage(subject: string): number | undefined {
  const m = /\(#(\d+)\)\s*$/.exec(subject) ?? /^Merge pull request #(\d+)/.exec(subject);
  return m ? Number(m[1]) : undefined;
}
