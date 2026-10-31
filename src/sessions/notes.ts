import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Repo } from "../git/repo.js";
import type { SessionInfo } from "../model.js";

export const NOTES_REF = "agent-sessions";
const MAX_EXCERPT = 400;

/** What a note holds: references only, never transcript text (PRD constraint). */
export interface SessionNote {
  agent: string;
  sessionId: string;
  summaryPath?: string;
  /** sha256 (first 16 hex) of the prompt excerpt, so a later reader can confirm the local transcript still matches. */
  excerptHash?: string;
}

/**
 * The agent session running this process, from the environment the agent gives its shell:
 * GITWHY_AGENT + GITWHY_SESSION_ID (+ GITWHY_SESSION_PATH) for any agent, or Claude Code's CLAUDE_CODE_SESSION_ID.
 */
export function currentSession(env: NodeJS.ProcessEnv): SessionNote | undefined {
  if (env.GITWHY_SESSION_ID) {
    return { agent: env.GITWHY_AGENT || env.AI_AGENT?.split("_")[0] || "agent", sessionId: env.GITWHY_SESSION_ID, ...(env.GITWHY_SESSION_PATH ? { summaryPath: env.GITWHY_SESSION_PATH } : {}) };
  }
  if (env.CLAUDE_CODE_SESSION_ID) {
    const path = findClaudeTranscript(env.CLAUDE_CODE_SESSION_ID, env);
    return { agent: "claude-code", sessionId: env.CLAUDE_CODE_SESSION_ID, ...(path ? { summaryPath: path } : {}) };
  }
  return undefined;
}

/** Claude Code keeps each session at <config>/projects/<folder the session started in>/<session id>.jsonl. */
function findClaudeTranscript(sessionId: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "projects");
  try {
    for (const dir of readdirSync(projects)) {
      const candidate = join(projects, dir, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // No Claude Code folder on this machine.
  }
  return undefined;
}

/** The last prompt the user typed in a transcript (JSONL: Claude Code, Codex and similar), or undefined. */
function lastPrompt(path: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let last: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes('"user"')) continue;
    let rec: { type?: string; message?: { role?: string; content?: unknown }; payload?: { type?: string; role?: string; content?: unknown } };
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = rec.message ?? rec.payload;
    if (!msg || (rec.type !== "user" && msg.role !== "user")) continue;
    const prompt = promptText(msg.content);
    if (prompt) last = prompt;
  }
  return last;
}

/** Typed text only: tool results and injected system reminders aren't the user's prompt. */
function promptText(content: unknown): string | undefined {
  const parts = typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((c) => c?.type === "text" || c?.type === "input_text").map((c) => String(c.text ?? "")) : [];
  const text = parts.filter((p) => !/^\s*<(?:system-reminder|command-|local-command)/.test(p)).join("\n").trim();
  return text || undefined;
}

const hashOf = (excerpt: string) => createHash("sha256").update(excerpt.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
const clip = (s: string) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > MAX_EXCERPT ? `${flat.slice(0, MAX_EXCERPT - 1)}…` : flat;
};

/** Writes the current agent session as a note on `sha`. Returns the note, or undefined when no agent session is running. */
export async function recordSession(repo: Repo, sha: string, env: NodeJS.ProcessEnv): Promise<SessionNote | undefined> {
  const session = currentSession(env);
  if (!session) return undefined;
  const prompt = session.summaryPath ? lastPrompt(session.summaryPath) : undefined;
  const note: SessionNote = prompt ? { ...session, excerptHash: hashOf(prompt) } : session;
  await repo.git(["notes", `--ref=${NOTES_REF}`, "add", "-f", "-m", JSON.stringify(note), sha]);
  return note;
}

/**
 * The session note on a commit. The excerpt is only filled in when the transcript is on this machine and
 * one of its prompts still matches the recorded hash; otherwise just the reference is returned.
 */
export async function readSession(repo: Repo, sha: string): Promise<SessionInfo | undefined> {
  const raw = await repo.note(NOTES_REF, sha);
  if (!raw) return undefined;
  let note: SessionNote;
  try {
    note = JSON.parse(raw) as SessionNote;
  } catch {
    return undefined;
  }
  if (typeof note.agent !== "string" || typeof note.sessionId !== "string") return undefined;
  const info: SessionInfo = { agent: note.agent, sessionId: note.sessionId, commit: sha, ...(note.summaryPath ? { summaryPath: note.summaryPath } : {}) };
  if (note.summaryPath && note.excerptHash) {
    const prompt = matchingPrompt(note.summaryPath, note.excerptHash);
    if (prompt) info.excerpt = clip(prompt);
  }
  return info;
}

/** The prompt in the transcript whose hash matches; the session may have continued after the commit. */
function matchingPrompt(path: string, hash: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"user"')) continue;
    try {
      const rec = JSON.parse(line);
      const msg = rec.message ?? rec.payload;
      if (!msg || (rec.type !== "user" && msg.role !== "user")) continue;
      const prompt = promptText(msg.content);
      if (prompt && hashOf(prompt) === hash) return prompt;
    } catch {
      // Skip lines that aren't JSON.
    }
  }
  return undefined;
}
