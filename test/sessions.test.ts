import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Repo } from "../src/git/repo.js";
import { renderWhy } from "../src/render.js";
import { GitWhy } from "../src/service.js";
import { hookStatus, installHook, NOTES_SYNC, uninstallHook } from "../src/sessions/hook.js";
import { NOTES_REF, readSession } from "../src/sessions/notes.js";
import { cleanup, FixtureRepo, tempDir } from "./helpers.js";

after(cleanup);

const BIN = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const PROMPT = "Add retries for the provider 504s, max 3 attempts";

/** A transcript in Claude Code's JSONL shape: a real prompt, then a tool result (which isn't a prompt). */
function transcript(dir: string, name = "session.jsonl"): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "<system-reminder>context</system-reminder>" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: PROMPT } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }),
    ].join("\n"),
  );
  return path;
}

async function hooked(): Promise<FixtureRepo> {
  const repo = new FixtureRepo("");
  repo.commit("Initial", { "src/retry.js": "export {};\n" });
  await installHook(await Repo.open(repo.dir), process.execPath, BIN);
  return repo;
}

describe("agent session notes (F6)", () => {
  it("records the session behind a commit made by an agent, with references only", async () => {
    const repo = await hooked();
    const path = transcript(tempDir());
    repo.commit("Add retries", { "src/retry.js": "export const retries = 3;\n" }, { GITWHY_AGENT: "codex", GITWHY_SESSION_ID: "sess-123", GITWHY_SESSION_PATH: path });
    const raw = repo.git("notes", `--ref=${NOTES_REF}`, "show", "HEAD");
    const note = JSON.parse(raw);
    assert.deepEqual(Object.keys(note).sort(), ["agent", "excerptHash", "sessionId", "summaryPath"]);
    assert.equal(note.agent, "codex");
    assert.match(note.excerptHash, /^[0-9a-f]{16}$/);
    assert.ok(!raw.includes("retries for the provider"), "notes must not contain transcript text");

    const session = await readSession(await Repo.open(repo.dir), repo.git("rev-parse", "HEAD"));
    assert.equal(session?.excerpt, PROMPT);

    const service = await GitWhy.open({ cwd: repo.dir, env: {}, offline: true, cache: ":memory:" });
    try {
      const a = await service.whyLine("src/retry.js", 1);
      assert.equal(a.sessions[0]?.sessionId, "sess-123");
      assert.ok(a.evidence.some((e) => e.kind === "agent-session" && e.quote === PROMPT));
      // The prompt is printed once, as evidence; the session line points at it.
      const text = renderWhy(a, { color: false, plain: true });
      assert.match(text, /Agent session +\S+ sess-123 \(prompt quoted as E\d+\)/);
      assert.equal(text.split(PROMPT.slice(0, 30)).length - 1, 2, "once as evidence, once in the cited summary");
    } finally {
      service.close();
    }
  });

  it("finds Claude Code's transcript from CLAUDE_CODE_SESSION_ID", async () => {
    const repo = await hooked();
    const config = tempDir();
    mkdirSync(join(config, "projects", "-some-project"), { recursive: true });
    transcript(join(config, "projects", "-some-project"), "0b5c6d1e-aaaa-bbbb-cccc-1234567890ab.jsonl");
    repo.commit("Add retries", { "src/retry.js": "export const retries = 3;\n" }, { CLAUDE_CODE_SESSION_ID: "0b5c6d1e-aaaa-bbbb-cccc-1234567890ab", CLAUDE_CONFIG_DIR: config, GITWHY_SESSION_ID: "" });
    const note = JSON.parse(repo.git("notes", `--ref=${NOTES_REF}`, "show", "HEAD"));
    assert.equal(note.agent, "claude-code");
    assert.match(note.summaryPath, /0b5c6d1e-aaaa-bbbb-cccc-1234567890ab\.jsonl$/);
  });

  it("writes nothing for commits made outside an agent session", async () => {
    const repo = await hooked();
    repo.commit("By hand", { "a.js": "1\n" }, { CLAUDE_CODE_SESSION_ID: "", GITWHY_SESSION_ID: "" });
    assert.throws(() => repo.git("notes", `--ref=${NOTES_REF}`, "show", "HEAD"));
  });

  it("shows only the reference when the transcript isn't on this machine", async () => {
    const repo = await hooked();
    // A native path: Git for Windows' shell rewrites POSIX-looking paths in the environment it passes to hooks.
    const elsewhere = join(tempDir(), "gone", "session.jsonl");
    repo.commit("Add", { "a.js": "1\n" }, { GITWHY_SESSION_ID: "remote-1", GITWHY_SESSION_PATH: elsewhere, AI_AGENT: "" });
    const s = await readSession(await Repo.open(repo.dir), repo.git("rev-parse", "HEAD"));
    assert.deepEqual(s, { agent: "agent", sessionId: "remote-1", summaryPath: elsewhere, commit: repo.git("rev-parse", "HEAD") });
  });

  it("keeps an existing post-commit hook and removes only its own block", async () => {
    const repo = new FixtureRepo("");
    repo.commit("Initial", { "a.js": "1\n" });
    const hookFile = join(repo.dir, ".git", "hooks", "post-commit");
    const original = "#!/bin/sh\necho existing hook\n";
    writeFileSync(hookFile, original, { mode: 0o755 });
    const r = await Repo.open(repo.dir);
    await installHook(r, process.execPath, BIN);
    await installHook(r, process.execPath, BIN); // twice: still one block
    const text = readFileSync(hookFile, "utf8");
    assert.ok(text.startsWith(original));
    assert.equal(text.split("# >>> gitwhy").length, 2);
    assert.equal((await hookStatus(r)).installed, true);
    await uninstallHook(r);
    assert.equal(readFileSync(hookFile, "utf8"), original);
  });

  it("notes survive push and fetch with the documented refspec (A8)", async () => {
    const remote = tempDir();
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const repo = await hooked();
    repo.git("remote", "add", "origin", remote);
    repo.commit("Add retries", { "src/retry.js": "export const retries = 3;\n" }, { GITWHY_SESSION_ID: "sess-shared" });
    const sha = repo.git("rev-parse", "HEAD");
    repo.git("push", "-q", "origin", "main");
    // The documented push command.
    repo.git(...NOTES_SYNC.push.split(" ").slice(1));

    const clone = tempDir();
    execFileSync("git", ["clone", "-q", remote, clone]);
    const cloned = await Repo.open(clone);
    assert.equal(await readSession(cloned, sha), undefined, "notes aren't fetched by default");
    assert.equal((await hookStatus(cloned)).fetchesNotes, false);
    // The documented fetch configuration.
    execFileSync("git", ["config", "--add", "remote.origin.fetch", `+refs/notes/${NOTES_REF}:refs/notes/${NOTES_REF}`], { cwd: clone });
    assert.ok(NOTES_SYNC.fetchConfig.includes(`+refs/notes/${NOTES_REF}:refs/notes/${NOTES_REF}`));
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: clone });
    assert.equal((await readSession(cloned, sha))?.sessionId, "sess-shared");
    assert.equal((await hookStatus(cloned)).fetchesNotes, true);
  });
});
