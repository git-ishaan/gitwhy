import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { validateSummary } from "../src/evidence/why.js";
import type { WhyAnswer } from "../src/model.js";
import { renderWhy } from "../src/render.js";
import { GitWhy } from "../src/service.js";
import { cleanup, type FakeApi, FixtureRepo, fakeGitHub, pull, R, tempDir } from "./helpers.js";

const RETRY = `export async function withRetry(call) {
  // Provider returns 504 under load.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}
`;

let api: FakeApi;
before(async () => {
  api = await fakeGitHub();
});
after(async () => {
  await api.close();
  cleanup();
});

const open = (repo: FixtureRepo, extra: { offline?: boolean; cache?: string } = {}) => GitWhy.open({ cwd: repo.dir, env: { GITHUB_API_URL: api.url }, cache: extra.cache ?? ":memory:", ...(extra.offline ? { offline: true } : {}) });
const ask = async (repo: FixtureRepo, file: string, start: number, end: number, extra: { offline?: boolean; cache?: string } = {}) => {
  const s = await open(repo, extra);
  try {
    return await s.whyRange(file, start, end);
  } finally {
    s.close();
  }
};
const assertCited = (a: WhyAnswer) => assert.deepEqual(validateSummary(a.summary, a.evidence), []);

describe("pull request workflows (A2)", () => {
  it("squash merge: the squashed commit resolves to its PR, with the description, review thread and linked issue", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    const sha = repo.commit("Retry provider timeouts (#482)", { "src/retry.js": RETRY });
    api.routes.set(`${R}/commits/${sha}/pulls`, [pull(482, "Retry provider timeouts", "Provider returns 504 under load; retries with jitter fixed incident #77.\n\n## Checklist\n- [x] tests")]);
    api.routes.set(`${R}/pulls/482`, pull(482, "Retry provider timeouts", "Provider returns 504 under load; retries with jitter fixed incident #77.\n\n## Checklist\n- [x] tests", { labels: [{ name: "incident" }] }));
    api.routes.set(`${R}/pulls/482/comments?per_page=100&page=1`, [
      { id: 1, path: "src/retry.js", line: 3, original_line: 3, body: "Keep max 3 retries, the provider rate-limits at 4.", diff_hunk: "@@ -0,0 +1,3 @@\n+export async function withRetry(call) {\n+  // Provider returns 504 under load.\n+  for (let attempt = 1; attempt <= 3; attempt++) {", html_url: "https://github.com/acme/shop/pull/482#discussion_r1", created_at: "2024-01-02T00:00:00Z" },
      { id: 2, path: "src/retry.js", line: 3, original_line: 3, in_reply_to_id: 1, body: "Agreed, leaving it at 3 to stay under the limit.", diff_hunk: "", html_url: "https://github.com/acme/shop/pull/482#discussion_r2", created_at: "2024-01-02T01:00:00Z" },
      { id: 3, path: "README.md", line: 1, original_line: 1, body: "Typo in the readme because of a bad merge.", diff_hunk: "@@ +1 @@\n+# shop", html_url: "https://github.com/acme/shop/pull/482#discussion_r3", created_at: "2024-01-02T02:00:00Z" },
    ]);
    api.routes.set(`${R}/issues/77`, { number: 77, title: "Checkout failures at peak", body: "Checkout fails with 504 from the payment provider at peak, 2024-03-10.", html_url: "https://github.com/acme/shop/issues/77", created_at: "2024-01-01T00:00:00Z", labels: [{ name: "incident" }] });

    const a = await ask(repo, "src/retry.js", 3, 7);
    assert.equal(a.status, "found");
    assert.equal(a.introduced?.pr?.number, 482);
    assert.equal(a.introduced?.pr?.via, "host");
    // A3: the line-specific review thread comes first, then the PR description, then the issue.
    assert.deepEqual(a.evidence.map((e) => [e.id, e.kind]), [["E1", "review-comment"], ["E2", "review-comment"], ["E3", "pr-description"], ["E4", "issue"]]);
    assert.equal(a.evidence[0]?.quote, "Keep max 3 retries, the provider rate-limits at 4.");
    assert.equal(a.evidence[0]?.source, "PR #482 review on L3");
    assert.equal(a.evidence[2]?.quote, "Provider returns 504 under load; retries with jitter fixed incident #77.");
    assert.ok(!a.evidence.some((e) => e.quote.includes("readme")), "comment on another file must not be included");
    assert.equal(a.guard.incidentLinked, true);
    assert.equal(a.guard.checkBeforeChanging, true);
    assertCited(a);
    const text = renderWhy(a, { color: false, plain: true });
    assert.match(text, /Introduced +[0-9a-f]{7} +2024-01-02 +PR #482 "Retry provider timeouts"/);
    assert.match(text, /\[E1\] PR #482 review on L3 +"Keep max 3 retries/);
    assert.match(text, /https:\/\/github\.com\/acme\/shop\/pull\/482#discussion_r1/);
    assert.match(text, /Summary \(cited\) +Keep max 3 retries, the provider rate-limits at 4\. \[E1\] Provider returns 504/);
  });

  it("merge commit: a feature-branch commit resolves to the PR GitHub associates with it", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.git("switch", "-qc", "retry");
    const feature = repo.commit("Add retries", { "src/retry.js": RETRY });
    repo.git("switch", "-q", "main");
    repo.git("merge", "-q", "--no-ff", "retry", "-m", "Merge pull request #90 from acme/retry");
    api.routes.set(`${R}/commits/${feature}/pulls`, [pull(90, "Add retries", "We retry because the provider drops connections during deploys.")]);
    api.routes.set(`${R}/pulls/90`, pull(90, "Add retries", "We retry because the provider drops connections during deploys."));
    const a = await ask(repo, "src/retry.js", 1, 3);
    assert.equal(a.introduced?.pr?.number, 90);
    assert.equal(a.evidence[0]?.kind, "pr-description");
  });

  it("rebase merge: a rewritten commit resolves through GitHub's commit-to-PR association", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    const rebased = repo.commit("Add retries", { "src/retry.js": RETRY });
    api.routes.set(`${R}/commits/${rebased}/pulls`, [pull(91, "Add retries (rebased)", "Retries avoid failed checkouts when the provider times out.")]);
    api.routes.set(`${R}/pulls/91`, pull(91, "Add retries (rebased)", "Retries avoid failed checkouts when the provider times out."));
    const a = await ask(repo, "src/retry.js", 1, 3);
    assert.equal(a.introduced?.pr?.number, 91);
  });

  it("without the host, squash and merge commits still name their PR from the message", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("Retry provider timeouts (#482)", { "src/retry.js": RETRY });
    const a = await ask(repo, "src/retry.js", 1, 3, { offline: true });
    assert.equal(a.introduced?.pr?.number, 482);
    assert.equal(a.introduced?.pr?.via, "message");
  });
});

describe("commits landed by hand (SF1)", () => {
  const searchPath = (subject: string) => `/search/issues?q=${encodeURIComponent(`repo:acme/shop is:pr in:title "${subject}"`)}&per_page=5`;

  it('"Closes #N" on a pull request closed without merging links it, with a note', async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    const sha = repo.commit("retry: cap attempts at 3\n\nCloses #700", { "src/retry.js": RETRY });
    api.routes.set(`${R}/pulls/700`, pull(700, "retry: cap attempts", "The provider rate-limits at 4 attempts, so we stop at 3.", { merged_at: null }));
    const a = await ask(repo, "src/retry.js", 3, 3);
    assert.equal(a.introduced?.pr?.number, 700);
    assert.equal(a.introduced?.pr?.via, "message");
    assert.equal(a.evidence[0]?.kind, "pr-description");
    assert.ok(a.notes.some((n) => n.includes(`PR #700 is closed by commit ${sha.slice(0, 7)}'s message`)), a.notes.join("; "));
  });

  it("finds the pull request by title and accepts it only when the change is identical (git patch-id)", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    const sha = repo.commit("Retry provider timeouts with backoff", { "src/retry.js": RETRY });
    const diff = repo.git("diff-tree", "-p", "--no-color", "--no-commit-id", "-r", sha);
    api.routes.set(searchPath("Retry provider timeouts with backoff"), { items: [{ number: 801, pull_request: {} }, { number: 802, pull_request: {} }] });
    api.routes.set(`${R}/pulls/801#diff`, `${diff.replace("attempt <= 3", "attempt <= 5")}\n`);
    api.routes.set(`${R}/pulls/801/commits?per_page=100`, []);
    api.routes.set(`${R}/pulls/802#diff`, `${diff}\n`);
    api.routes.set(`${R}/pulls/802`, pull(802, "Retry provider timeouts with backoff", "Backoff because the provider returns 504 under load.", { merged_at: null }));
    const a = await ask(repo, "src/retry.js", 3, 3);
    assert.equal(a.introduced?.pr?.number, 802, "801 has a different change and must not be linked");
    assert.equal(a.introduced?.pr?.via, "patch-id");
    assert.ok(a.notes.some((n) => n.includes("PR #802 has the same change")));
  });

  it("matches one commit of a multi-commit pull request", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    const sha = repo.commit("Retry provider timeouts, part one\n\nSee pull request #803", { "src/retry.js": RETRY });
    const diff = repo.git("diff-tree", "-p", "--no-color", "--no-commit-id", "-r", sha);
    api.routes.set(`${R}/pulls/803`, pull(803, "Retries", "Retries because the provider drops connections.", { merged_at: null }));
    api.routes.set(`${R}/pulls/803#diff`, "diff --git a/other b/other\n");
    api.routes.set(`${R}/pulls/803/commits?per_page=100`, [{ sha: "a".repeat(40) }, { sha: "b".repeat(40) }]);
    api.routes.set(`${R}/commits/${"b".repeat(40)}#diff`, `${diff}\n`);
    const a = await ask(repo, "src/retry.js", 3, 3);
    assert.equal(a.introduced?.pr?.number, 803);
    assert.equal(a.introduced?.pr?.via, "patch-id");
  });

  it("doesn't link a merged pull request a message only refers to, or a title match with a different change", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("Follow-up retry fix\n\nFixes #804", { "src/retry.js": RETRY });
    api.routes.set(`${R}/pulls/804`, pull(804, "Add retries", "Original retries."));
    api.routes.set(`${R}/pulls/804#diff`, "diff --git a/x b/x\n");
    api.routes.set(searchPath("Follow-up retry fix"), { items: [{ number: 805, pull_request: {} }] });
    api.routes.set(`${R}/pulls/805#diff`, "diff --git a/y b/y\n");
    const a = await ask(repo, "src/retry.js", 3, 3);
    assert.equal(a.introduced?.pr, undefined);
  });

  it("a PR merged into a branch that was then merged without a number still names the PR", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.git("switch", "-qc", "dev");
    repo.commit("Dev work", { "README.md": "# shop\n" });
    repo.git("switch", "-qc", "retry");
    repo.commit("Add retries", { "src/retry.js": RETRY });
    repo.git("switch", "-q", "dev");
    repo.git("merge", "-q", "--no-ff", "retry", "-m", "Merge pull request #55 from acme/retry");
    repo.git("switch", "-q", "main");
    repo.commit("Main work", { "CHANGES.md": "x\n" });
    repo.git("merge", "-q", "--no-ff", "dev", "-m", "Merge branch 'dev'");
    const a = await ask(repo, "src/retry.js", 3, 3, { offline: true });
    assert.equal(a.introduced?.pr?.number, 55);
  });

  it("a later, unrelated merge doesn't claim older commits on a linear history (curl's PR #19)", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("Add retries", { "src/retry.js": RETRY });
    repo.git("switch", "-qc", "typo");
    repo.commit("Fix typo", { "README.md": "# shop\n" });
    repo.git("switch", "-q", "main");
    repo.git("merge", "-q", "--no-ff", "typo", "-m", "Merge pull request #19 from someone/master");
    const a = await ask(repo, "src/retry.js", 3, 3, { offline: true });
    assert.equal(a.introduced?.pr, undefined);
  });
});

describe("evidence authors (SF5)", () => {
  it("names who wrote each quote, linked to their profile, in order of appearance", async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    const sha = repo.commit("Retry provider timeouts (#910)\n\nThe provider drops connections during deploys.", { "src/retry.js": RETRY });
    const alice = { login: "alice", html_url: "https://github.com/alice" };
    api.routes.set(`${R}/commits/${sha}/pulls`, [pull(910, "Retry provider timeouts", "Retries because the provider returns 504 under load.")]);
    api.routes.set(`${R}/pulls/910`, pull(910, "Retry provider timeouts", "Retries because the provider returns 504 under load.", { user: alice }));
    api.routes.set(`${R}/pulls/910/comments?per_page=100&page=1`, [
      { id: 9, path: "src/retry.js", line: 3, original_line: 3, body: "Cap at 3 because the provider rate-limits at 4.", diff_hunk: "", html_url: "https://github.com/acme/shop/pull/910#discussion_r9", created_at: "2024-01-02T00:00:00Z", user: { login: "bob", html_url: "https://github.com/bob" } },
    ]);
    const a = await ask(repo, "src/retry.js", 3, 3);
    assert.deepEqual(a.evidence.map((e) => [e.kind, e.author?.name]), [["review-comment", "bob"], ["pr-description", "alice"], ["commit-message", "Dev"]]);
    assert.equal(a.evidence[0]?.author?.url, "https://github.com/bob");
    assert.match(renderWhy(a, { color: false, plain: true }), /People +@bob \(E1\) · @alice \(E2\) · Dev \(E3\)/);
  });
});

describe("no guessing", () => {
  it('says "No recorded reason found" when there is no PR and only a bare commit subject (A4)', async () => {
    const repo = new FixtureRepo();
    const sha = repo.commit("wip", { "src/odd.js": "const x = 1;\n" });
    api.routes.set(`${R}/commits/${sha}/pulls`, []);
    const a = await ask(repo, "src/odd.js", 1, 1);
    assert.equal(a.status, "none");
    assert.deepEqual(a.evidence, []);
    assert.deepEqual(a.summary, []);
    assert.match(renderWhy(a, { color: false, plain: true }), new RegExp(`No recorded reason found\\. Introduced in ${sha.slice(0, 7)} with message 'wip'\\.`));
  });

  it("works offline with commit-message evidence only, labeled partial (A5)", async () => {
    const repo = new FixtureRepo();
    repo.commit("Retry payment calls\n\nThe provider returns 504 under load, so calls are retried three times.", { "src/retry.js": RETRY });
    const before = api.requests.length;
    const a = await ask(repo, "src/retry.js", 1, 4, { offline: true });
    assert.equal(api.requests.length, before, "offline must not contact the host");
    assert.equal(a.status, "partial");
    assert.deepEqual(a.evidence.map((e) => e.kind), ["commit-message"]);
    assert.match(a.evidence[0]?.quote ?? "", /provider returns 504 under load/);
    assert.match(a.notes.join(" "), /--offline/);
    assert.match(renderWhy(a, { color: false, plain: true }), /Partial +local history only/);
    assertCited(a);
  });

  it("falls back to local history, labeled partial, when GitHub rate-limits", async () => {
    const repo = new FixtureRepo();
    repo.commit("Retry provider timeouts (#482)\n\nRetries fix checkout timeouts.", { "src/retry.js": RETRY });
    api.failWith = 403;
    try {
      const a = await ask(repo, "src/retry.js", 1, 3);
      assert.equal(a.status, "partial");
      assert.match(a.notes.join(" "), /rate limit reached; set GITHUB_TOKEN/);
      assert.equal(a.evidence[0]?.kind, "commit-message");
    } finally {
      api.failWith = undefined;
    }
  });

  it("refuses a summary sentence that isn't cited or isn't in its evidence", () => {
    const evidence = [{ id: "E1", kind: "pr-description" as const, source: "PR #1", quote: "Retries fix timeouts.", commit: "x" }];
    assert.deepEqual(validateSummary([{ text: "Retries fix timeouts.", cites: ["E1"] }], evidence), []);
    assert.equal(validateSummary([{ text: "Retries are needed for the CEO.", cites: ["E1"] }], evidence).length, 1);
    assert.equal(validateSummary([{ text: "Retries fix timeouts.", cites: [] }], evidence).length, 1);
    assert.equal(validateSummary([{ text: "Retries fix timeouts.", cites: ["E9"] }], evidence).length, 1);
  });
});

describe("cache and guard", () => {
  it("answers the second time without contacting GitHub", async () => {
    const repo = new FixtureRepo();
    const sha = repo.commit("Add retries (#5)", { "src/retry.js": RETRY });
    api.routes.set(`${R}/commits/${sha}/pulls`, [pull(5, "Add retries", "Retries avoid timeouts.")]);
    api.routes.set(`${R}/pulls/5`, pull(5, "Add retries", "Retries avoid timeouts."));
    const cache = `${tempDir()}/cache.db`;
    await ask(repo, "src/retry.js", 1, 2, { cache });
    const before = api.requests.length;
    const again = await ask(repo, "src/retry.js", 1, 2, { cache });
    assert.equal(api.requests.length, before);
    assert.equal(again.introduced?.pr?.number, 5);
  });

  it("asks agents to check before changing code that's old", async () => {
    const repo = new FixtureRepo();
    repo.commit("Add retries", { "src/retry.js": RETRY });
    const a = await ask(repo, "src/retry.js", 1, 2, { offline: true });
    assert.equal(a.guard.checkBeforeChanging, true);
    assert.match(a.guard.reason ?? "", /unchanged for \d+ days \(threshold 90\)/);
  });

  it("explains bad ranges and missing files", async () => {
    const repo = new FixtureRepo();
    repo.commit("Add", { "a.js": "1\n2\n" });
    const s = await open(repo, { offline: true });
    try {
      await assert.rejects(s.whyRange("a.js", 5, 6), /Lines 5-6 aren't in a\.js \(it has 2 lines\)/);
      await assert.rejects(s.whyLine("missing.js", 1), /missing\.js doesn't exist/);
    } finally {
      s.close();
    }
  });
});
