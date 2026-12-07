import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { validateSummary } from "../src/evidence/why.js";
import { renderDeleted } from "../src/render.js";
import { GitWhy } from "../src/service.js";
import { cleanup, type FakeApi, FixtureRepo, fakeGitHub, pull, R, run } from "./helpers.js";

let api: FakeApi;
before(async () => {
  api = await fakeGitHub();
});
after(async () => {
  await api.close();
  cleanup();
});

const ask = async (repo: FixtureRepo, text: string, path?: string, offline = false) => {
  const s = await GitWhy.open({ cwd: repo.dir, env: { GITHUB_API_URL: api.url }, cache: ":memory:", ...(offline ? { offline: true } : {}) });
  try {
    return await s.deleted(text, path);
  } finally {
    s.close();
  }
};

const RETRY = "export function retryWithJitter(call) {\n  return call();\n}\n";

describe("gitwhy deleted (SF2)", () => {
  it("finds the removal, the removed lines, where the text was added, and the PR's reasons for removing it", async () => {
    const repo = new FixtureRepo();
    repo.commit("Add jittered retries (#10)", { "src/retry.js": RETRY, "src/app.js": "import { retryWithJitter } from './retry.js';\nretryWithJitter(go);\n" });
    const removal = repo.commit("Remove jittered retries (#20)", { "src/retry.js": "export {};\n", "src/app.js": "go();\n" });
    api.routes.set(`${R}/commits/${removal}/pulls`, [pull(20, "Remove jittered retries", "The provider now retries on its side, so ours doubled the load during incidents.")]);
    api.routes.set(`${R}/pulls/20`, pull(20, "Remove jittered retries", "The provider now retries on its side, so ours doubled the load during incidents.", { user: { login: "alice", html_url: "https://github.com/alice" } }));
    api.routes.set(`${R}/pulls/20/comments?per_page=100&page=1`, [
      { id: 5, path: "src/retry.js", line: null, original_line: 1, side: "LEFT", body: "Safe to drop because the SDK retries since v4.", diff_hunk: "@@ -1,3 +1 @@\n-export function retryWithJitter(call) {", html_url: "https://github.com/acme/shop/pull/20#discussion_r5", created_at: "2024-01-03T00:00:00Z" },
    ]);
    const d = await ask(repo, "retryWithJitter");
    assert.equal(d.status, "found");
    assert.equal(d.removals.length, 1);
    const r = d.removals[0];
    assert.equal(r?.commit.sha, removal);
    assert.equal(r?.commit.pr?.number, 20);
    assert.deepEqual(r?.files.map((f) => [f.path, f.lines.map((l) => l.line)]), [["src/app.js", [1, 2]], ["src/retry.js", [1]]]);
    assert.equal(r?.introduced?.subject, "Add jittered retries (#10)");
    assert.deepEqual(r?.evidence.map((e) => e.kind), ["review-comment", "pr-description"]);
    assert.equal(r?.evidence[0]?.quote, "Safe to drop because the SDK retries since v4.");
    assert.deepEqual(validateSummary(r?.summary ?? [], r?.evidence ?? []), []);
    assert.deepEqual(d.stillPresent, []);
    const text = renderDeleted(d, { color: false, plain: true });
    assert.match(text, /Removed +[0-9a-f]{7} +2024-01-02 +PR #20 "Remove jittered retries"/);
    assert.match(text, /Added in +[0-9a-f]{7} +2024-01-01 +PR #10 /);
    assert.match(text, /People +@alice \(E2\)/);
  });

  it("doesn't count a move to another file or an edit that keeps the text as a removal", async () => {
    const repo = new FixtureRepo();
    repo.commit("Add helper", { "src/a.js": "export const cacheKeyFor = (id) => id;\n" });
    repo.commit("Move helper", { "src/a.js": "export {};\n", "src/b.js": "export const cacheKeyFor = (id) => id;\n" });
    repo.commit("Tweak helper", { "src/b.js": "export const cacheKeyFor = (id) => `k:${id}`;\n" });
    const d = await ask(repo, "cacheKeyFor", undefined, true);
    assert.equal(d.removals.length, 0);
    assert.deepEqual(d.stillPresent, ["src/b.js"]);
    assert.equal(d.status, "none");
    assert.match(renderDeleted(d, { color: false, plain: true }), /No commit removed this text; it's still there\./);
  });

  it("limits the search to a path that no longer exists, and works offline from the commit message", async () => {
    const repo = new FixtureRepo();
    repo.commit("Add legacy importer", { "legacy/import.js": "export function importCsvLegacy() {}\n", "src/x.js": "// importCsvLegacy stays mentioned here\n" });
    repo.commit("Drop the legacy importer\n\nNobody used it since the v2 API, and it pinned an old CSV parser.", { "legacy/import.js": "" });
    repo.git("rm", "-q", "legacy/import.js");
    repo.commit("Remove empty file");
    const d = await ask(repo, "importCsvLegacy", "legacy", true);
    assert.equal(d.path, "legacy");
    assert.equal(d.removals[0]?.commit.subject, "Drop the legacy importer");
    assert.equal(d.status, "partial");
    assert.match(d.removals[0]?.evidence[0]?.quote ?? "", /Nobody used it since the v2 API/);
    assert.deepEqual(d.stillPresent, [], "src/x.js is outside the searched path");
  });

  it("CLI: gitwhy deleted prints the answer and rejects too-short text", async () => {
    const repo = new FixtureRepo(null as unknown as string);
    repo.commit("Add flag", { "src/f.js": "const useLegacyAuth = true;\n" });
    repo.commit("Remove the legacy auth flag\n\nRemoved because the old auth service was shut down.", { "src/f.js": "\n" });
    const ok = await run(["deleted", "useLegacyAuth", "--plain"], { cwd: repo.dir });
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /gitwhy deleted "useLegacyAuth"/);
    assert.match(ok.stdout, /because the old auth service was shut down\./);
    const short = await run(["deleted", "ab"], { cwd: repo.dir });
    assert.equal(short.code, 2);
  });
});

describe("quotes skip text that isn't a reason", () => {
  it("drops reference-only lines and lead-ins ending in a colon", async () => {
    const { quote } = await import("../src/evidence/quote.js");
    assert.equal(quote("Fixes #8188\nCloses #8191"), undefined);
    assert.equal(quote("Reported-by: Jane Doe\nSigned-off-by: Dev <d@example.com>"), undefined);
    assert.equal(quote("MesaLink stopped development. Fixes #8188"), "MesaLink stopped development.");
    assert.equal(quote("The motivation included:\n\nThere are few users left who use it."), "There are few users left who use it.");
    assert.equal(quote("Closes #12 because the old path crashed"), "Closes #12 because the old path crashed");
  });
});
