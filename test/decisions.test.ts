import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { extractDecisions } from "../src/decisions/index.js";
import { GitWhy } from "../src/service.js";
import { cleanup, type FakeApi, FixtureRepo, fakeGitHub, pull, R, run } from "./helpers.js";

describe("decision memory (A9)", () => {
  let api: FakeApi;
  let repo: FixtureRepo;
  let service: GitWhy;
  before(async () => {
    api = await fakeGitHub({
      [`${R}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`]: [
        pull(12, "Switch queue to SQS", "We chose SQS over RabbitMQ because we don't want to run brokers ourselves."),
        { ...pull(13, "Abandoned idea", "We decided to try Kafka."), merged_at: null },
      ],
      [`${R}/issues?state=closed&sort=updated&direction=desc&per_page=100&page=1`]: [
        { number: 40, title: "Date library", body: "Decision: use Temporal instead of moment, since moment is in maintenance mode.", html_url: "https://github.com/acme/shop/issues/40", created_at: "2024-01-05T00:00:00Z", closed_at: "2024-01-09T00:00:00Z" },
        { number: 41, title: "A PR", body: "We chose this too", html_url: "x", created_at: "2024-01-05T00:00:00Z", pull_request: {} },
      ],
    });
    repo = new FixtureRepo();
    repo.commit("Add docs", {
      "docs/adr/0001-database.md": "# ADR 1: Use Postgres\n\n## Context\n\nWe need transactions.\n\n## Decision\n\nUse Postgres for orders, because we need multi-row transactions.\n\n## Consequences\n\nOps runs it.\n",
      "docs/decisions.md": "# Decisions\n\n- Retry provider calls three times — the provider rate-limits at four — 2024-01-02\n",
      "README.md": "# Shop\n\nWe went with pnpm rather than npm for faster installs in CI.\n\nRun `pnpm dev`.\n",
    });
    repo.commit("Cache prices\n\nWe decided to cache prices for 60 seconds instead of on every request, because the pricing API is slow.", { "src/prices.js": "export {};\n" });
    service = await GitWhy.open({ cwd: repo.dir, env: { GITHUB_API_URL: api.url }, cache: ":memory:" });
    const report = await service.index(1);
    assert.equal(report.sources.pulls, 1);
    assert.equal(report.sources.issues, 1);
  });
  after(async () => {
    service.close();
    await api.close();
    cleanup();
  });

  const top = async (query: string) => (await service.decisions(query)).results[0];

  it("finds an ADR's decision, linked to the file and line", async () => {
    const d = await top("postgres transactions");
    assert.equal(d?.kind, "adr");
    assert.equal(d?.title, "ADR 1: Use Postgres");
    assert.equal(d?.location, "docs/adr/0001-database.md:9");
    assert.equal(d?.statement, "Use Postgres for orders, because we need multi-row transactions.");
  });

  it("finds decision-log bullets, docs, commits, merged PRs and closed issues", async () => {
    assert.equal((await top("retry provider"))?.location, "docs/decisions.md:3");
    assert.equal((await top("pnpm"))?.location, "README.md:3");
    const commit = await top("cache prices");
    assert.equal(commit?.kind, "commit");
    assert.equal(commit?.location, repo.git("rev-parse", "HEAD"));
    assert.deepEqual([(await top("SQS RabbitMQ"))?.kind, (await top("SQS RabbitMQ"))?.location], ["pr", "https://github.com/acme/shop/pull/12"]);
    assert.equal((await top("moment temporal"))?.location, "https://github.com/acme/shop/issues/40");
  });

  it("leaves out unmerged pull requests and pull requests listed as issues", async () => {
    assert.equal((await service.decisions("kafka")).results.length, 0);
    assert.ok(!(await service.decisions("chose")).results.some((d) => d.location === "x"));
  });

  it("matches stemmed words and falls back to any word", async () => {
    assert.equal((await top("caching"))?.kind, "commit");
    assert.equal((await top("postgres zebra"))?.kind, "adr");
    assert.equal((await service.decisions("zebra")).results.length, 0);
  });

  it("builds a local index on first use, without the host", async () => {
    const fresh = new FixtureRepo("");
    fresh.commit("Add", { "docs/decisions.md": "- Use tabs, because the formatter defaults to them\n" });
    const r = await run(["decisions", "tabs", "--plain"], { cwd: fresh.dir, env: { GITWHY_CACHE: ":memory:" } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /"Use tabs, because the formatter defaults to them"\n {6}docs\/decisions\.md:1/);
    assert.match(r.stdout, /Run `gitwhy index` to add pull requests and issues/);
  });

  it("extracts decision sentences only", () => {
    const found = extractDecisions("We use a queue. We decided to drop retries because they doubled load. Thanks!", "pr", "PR #1", "u");
    assert.deepEqual(found.map((d) => d.statement), ["We use a queue.", "We decided to drop retries because they doubled load."]);
  });
});
