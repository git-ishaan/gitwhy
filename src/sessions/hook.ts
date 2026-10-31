import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Repo } from "../git/repo.js";
import { NOTES_REF } from "./notes.js";

const BEGIN = "# >>> gitwhy: record the agent session behind each commit";
const END = "# <<< gitwhy";

async function hookPath(repo: Repo): Promise<string> {
  const p = (await repo.git(["rev-parse", "--git-path", "hooks/post-commit"])).trim();
  return isAbsolute(p) ? p : join(repo.root, p);
}

/** The block added to the post-commit hook. It never fails the commit, and does nothing outside an agent session. */
function block(node: string, bin: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `${BEGIN}\n${q(node)} ${q(bin)} note-session >/dev/null 2>&1 || true\n${END}\n`;
}

export interface HookStatus {
  installed: boolean;
  path: string;
  /** git fetch brings the session notes from origin. */
  fetchesNotes: boolean;
}

/**
 * Adds the gitwhy block to .git/hooks/post-commit (or core.hooksPath), keeping any existing hook.
 * `node` and `bin` are absolute paths, so the hook works without gitwhy on PATH.
 */
export async function installHook(repo: Repo, node: string, bin: string): Promise<{ path: string; created: boolean }> {
  const path = await hookPath(repo);
  const existing = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const without = existing === undefined ? undefined : strip(existing);
  mkdirSync(dirname(path), { recursive: true });
  const next = without === undefined || without.trim() === "" ? `#!/bin/sh\n${block(node, bin)}` : `${without.replace(/\n*$/, "\n")}\n${block(node, bin)}`;
  writeFileSync(path, next);
  chmodSync(path, 0o755);
  return { path, created: existing === undefined };
}

/** Removes only the gitwhy block; deletes the hook file if nothing else was in it. */
export async function uninstallHook(repo: Repo): Promise<{ path: string; removed: boolean }> {
  const path = await hookPath(repo);
  if (!existsSync(path)) return { path, removed: false };
  const text = readFileSync(path, "utf8");
  if (!text.includes(BEGIN)) return { path, removed: false };
  const rest = strip(text);
  if (rest.replace(/^#!.*\n?/, "").trim() === "") rmSync(path);
  else writeFileSync(path, rest);
  return { path, removed: true };
}

export async function hookStatus(repo: Repo): Promise<HookStatus> {
  const path = await hookPath(repo);
  const installed = existsSync(path) && readFileSync(path, "utf8").includes(BEGIN);
  const fetch = await repo.git(["config", "--get-all", "remote.origin.fetch"], { allowFail: true });
  return { installed, path, fetchesNotes: fetch.includes(`refs/notes/${NOTES_REF}`) || fetch.includes("refs/notes/*") };
}

function strip(text: string): string {
  const start = text.indexOf(BEGIN);
  if (start === -1) return text;
  const end = text.indexOf(END, start);
  const after = end === -1 ? "" : text.slice(end + END.length).replace(/^\n/, "");
  return (text.slice(0, start).replace(/\n+$/, "\n") + after).replace(/\n{3,}/g, "\n\n");
}

/** Commands to share session notes through a remote (documented; never run without being asked). */
export const NOTES_SYNC = {
  push: `git push origin refs/notes/${NOTES_REF}`,
  fetchConfig: `git config --add remote.origin.fetch '+refs/notes/${NOTES_REF}:refs/notes/${NOTES_REF}'`,
};
