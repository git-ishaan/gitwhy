import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { parseTarget } from "../src/cli.js";
import { prFromMessage, Repo } from "../src/git/repo.js";
import { findSymbol } from "../src/git/symbol.js";
import { cleanup, FixtureRepo } from "./helpers.js";

after(cleanup);

/** A function long enough for git's move/copy detection (it needs about 20 characters per line, several lines). */
const RETRY = `export async function withRetry(call, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 100));
    }
  }
}
`;

describe("line history (A1)", () => {
  it("attributes code moved to another file to the commit that wrote it", async () => {
    const repo = new FixtureRepo();
    const wrote = repo.commit("Retry payment provider calls", { "src/pay.js": `// payments\n${RETRY}` });
    repo.write({ "src/pay.js": "// payments\n" });
    const moved = repo.commit("Move retry helper into its own file", { "src/retry.js": RETRY });
    const blamed = await (await Repo.open(repo.dir)).blame("src/retry.js", 1, 9);
    assert.ok(blamed.every((l) => l.sha === wrote), `expected ${wrote.slice(0, 7)}, got ${[...new Set(blamed.map((l) => l.sha.slice(0, 7)))]} (move commit ${moved.slice(0, 7)})`);
    assert.equal(blamed[0]?.origFile, "src/pay.js");
    assert.equal(blamed[0]?.origLine, 2);
  });

  it("attributes code copied into a new file to the commit that wrote it", async () => {
    const repo = new FixtureRepo();
    const wrote = repo.commit("Retry payment provider calls", { "src/pay.js": RETRY });
    repo.commit("Add shipping client with the same retry", { "src/ship.js": `// shipping\n${RETRY}` });
    const blamed = await (await Repo.open(repo.dir)).blame("src/ship.js", 2, 10);
    assert.ok(blamed.every((l) => l.sha === wrote));
  });

  it("ignores whitespace-only changes", async () => {
    const repo = new FixtureRepo();
    const wrote = repo.commit("Add retry", { "a.js": RETRY });
    repo.commit("Reindent", { "a.js": RETRY.replace(/^ {2}/gm, "    ") });
    const blamed = await (await Repo.open(repo.dir)).blame("a.js", 2, 4);
    assert.ok(blamed.every((l) => l.sha === wrote));
  });

  it("lists every commit that changed a range (git log -L) and a file's history across renames", async () => {
    const repo = new FixtureRepo();
    const a = repo.commit("Add retry", { "a.js": RETRY });
    const b = repo.commit("Cap backoff (#12)", { "a.js": RETRY.replace("2 ** attempt * 100", "Math.min(2 ** attempt * 100, 2000)") });
    repo.git("mv", "a.js", "retry.js");
    repo.commit("Rename");
    const r = await Repo.open(repo.dir);
    assert.deepEqual(await r.rangeHistory("retry.js", 7, 7), [b, a]);
    const history = await r.fileHistory("retry.js");
    assert.deepEqual(history.map((h) => h.subject), ["Rename", "Cap backoff (#12)", "Add retry"]);
    assert.equal(history[1]?.pr, 12);
    assert.equal(history[1]?.added, 1);
  });
});

describe("pull requests from local history", () => {
  it("reads squash and merge commit messages", () => {
    assert.equal(prFromMessage("Retry provider timeouts (#482)"), 482);
    assert.equal(prFromMessage("Merge pull request #482 from acme/retry"), 482);
    assert.equal(prFromMessage("Fix #482 by retrying"), undefined);
  });

  it("reads a PR-URL trailer", async () => {
    const repo = new FixtureRepo();
    const sha = repo.commit("http: fix keep-alive\n\nPR-URL: https://github.com/nodejs/node/pull/51234\nReviewed-By: Someone");
    const r = await Repo.open(repo.dir);
    assert.equal(await r.prFromHistory(await r.commit(sha)), 51234);
  });

  it("finds the merge commit that brought a feature commit into HEAD", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "a.js": "1\n" });
    repo.git("switch", "-qc", "feature");
    const feature = repo.commit("Retry on 504", { "a.js": "1\n2\n" });
    repo.git("switch", "-q", "main");
    repo.commit("Unrelated", { "b.js": "x\n" });
    repo.gitEnv({ GIT_COMMITTER_DATE: "2024-03-01T00:00:00Z", GIT_AUTHOR_DATE: "2024-03-01T00:00:00Z" }, "merge", "-q", "--no-ff", "feature", "-m", "Merge pull request #77 from acme/feature");
    const r = await Repo.open(repo.dir);
    assert.equal(await r.prFromHistory(await r.commit(feature)), 77);
  });

  it("reads merge commits titled after the PR, as Flask's are", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "a.js": "1\n" });
    repo.git("switch", "-qc", "feature");
    const feature = repo.commit("add marker", { "a.js": "1\n2\n" });
    repo.git("switch", "-q", "main");
    repo.git("merge", "-q", "--no-ff", "feature", "-m", "add `versionchanged` for ctx signature change (#6176)");
    const r = await Repo.open(repo.dir);
    assert.equal(await r.prFromHistory(await r.commit(feature)), 6176);
  });
});

describe("symbols and targets", () => {
  const ts = `export class Client {
  private retries = 3;

  async send(body: string): Promise<void> {
    await this.post(body);
  }
}

export const refreshToken = async (token: string) => {
  return token.trim();
};

function helper() {}
`;

  it("finds functions, classes, methods and arrow-function variables in TypeScript", () => {
    assert.deepEqual(findSymbol("a.ts", ts, "Client"), { start: 1, end: 7, kind: "class" });
    assert.deepEqual(findSymbol("a.ts", ts, "send"), { start: 4, end: 6, kind: "method" });
    assert.deepEqual(findSymbol("a.ts", ts, "refreshToken"), { start: 9, end: 11, kind: "variable" });
    assert.deepEqual(findSymbol("a.ts", ts, "helper"), { start: 13, end: 13, kind: "function" });
    assert.throws(() => findSymbol("a.ts", ts, "nope"), /No definition of "nope"/);
  });

  it("finds definitions in other languages by indentation", () => {
    const py = "import os\n\ndef retry(call):\n    for i in range(3):\n        call()\n\nclass Other:\n    pass\n";
    assert.deepEqual(findSymbol("a.py", py, "retry"), { start: 3, end: 5, kind: "definition" });
    const go = "package x\n\nfunc Retry(call func()) {\n\tcall()\n}\n";
    assert.deepEqual(findSymbol("a.go", go, "Retry"), { start: 3, end: 5, kind: "definition" });
  });

  it("parses file:line and file:start-end", () => {
    assert.deepEqual(parseTarget("src/a.ts:42"), { file: "src/a.ts", start: 42, end: 42 });
    assert.deepEqual(parseTarget("src/a.ts:30-48"), { file: "src/a.ts", start: 30, end: 48 });
    assert.deepEqual(parseTarget("src/a.ts"), { file: "src/a.ts" });
    assert.deepEqual(parseTarget("C:\\repo\\a.ts:3"), { file: "C:\\repo\\a.ts", start: 3, end: 3 });
    assert.throws(() => parseTarget("a.ts:9-3"), /range must go forward/);
  });
});
