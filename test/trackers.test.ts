import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { adfText, trackerKeys } from "../src/host/trackers.js";
import { GitWhy } from "../src/service.js";
import { cleanup, FixtureRepo } from "./helpers.js";

after(cleanup);

const RETRY = "export const attempts = 3;\n";

/** Records requests and answers from a URL → [status, body] table. */
function stub(table: Record<string, [number, unknown]>) {
  const calls: { url: string; auth: string; body?: string }[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, auth: String(new Headers(init?.headers).get("authorization")), ...(body ? { body } : {}) });
    const key = Object.keys(table).find((k) => url.startsWith(k) || (body?.includes(k) ?? false));
    const [status, json] = key ? (table[key] as [number, unknown]) : [404, {}];
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function ask(repo: FixtureRepo, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  const s = await GitWhy.open({ cwd: repo.dir, env, cache: ":memory:", fetch: fetchImpl });
  try {
    return await s.whyLine("src/retry.js", 1);
  } finally {
    s.close();
  }
}

describe("issue trackers (SF3)", () => {
  it("finds keys, not look-alikes", () => {
    assert.deepEqual(trackerKeys("ENG-42: cap retries (UTF-8, SHA-256, RFC-7231, CVE-2024-1234); see OPS-7 and ENG-42"), ["ENG-42", "OPS-7"]);
    assert.deepEqual(trackerKeys("ENG-42 and OPS-7", ["OPS"]), ["OPS-7"]);
    assert.equal(adfText({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Cap at 3 " }, { type: "text", text: "because the vendor rate-limits." }] }] }).trim(), "Cap at 3 because the vendor rate-limits.");
  });

  it("Jira Cloud: quotes the issue behind a commit's key, with its reporter and link, even without a GitHub remote", async () => {
    const repo = new FixtureRepo("");
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("ENG-42: cap retries", { "src/retry.js": RETRY });
    const { calls, fetchImpl } = stub({
      "https://acme.atlassian.net/rest/api/3/issue/ENG-42": [200, { key: "ENG-42", fields: { summary: "Cap retries", created: "2024-01-01T00:00:00Z", reporter: { displayName: "Priya" }, description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Stop at 3 attempts because the vendor rate-limits at 4." }] }] } } }],
    });
    const a = await ask(repo, { JIRA_BASE_URL: "https://acme.atlassian.net/", JIRA_EMAIL: "dev@example.com", JIRA_API_TOKEN: "t0k" }, fetchImpl);
    const e = a.evidence.find((x) => x.kind === "issue");
    assert.equal(e?.source, 'Jira ENG-42 "Cap retries"');
    assert.equal(e?.quote, "Stop at 3 attempts because the vendor rate-limits at 4.");
    assert.equal(e?.url, "https://acme.atlassian.net/browse/ENG-42");
    assert.equal(e?.author?.name, "Priya");
    assert.equal(calls[0]?.auth, `Basic ${Buffer.from("dev@example.com:t0k").toString("base64")}`);
  });

  it("Linear: looks the key up by identifier; an unknown key is no evidence, not an error", async () => {
    const repo = new FixtureRepo("");
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("Cap retries\n\nFixes APP-9, relates to APP-10", { "src/retry.js": RETRY });
    const { calls, fetchImpl } = stub({
      '"id":"APP-9"': [200, { data: { issue: { identifier: "APP-9", title: "Retries hammer the vendor", description: "We retry 5 times, so the vendor bans us during incidents.", url: "https://linear.app/acme/issue/APP-9", createdAt: "2024-01-01T00:00:00Z", creator: { name: "Sam" } } } }],
      '"id":"APP-10"': [200, { errors: [{ message: "Entity not found: Issue" }], data: null }],
    });
    const a = await ask(repo, { LINEAR_API_KEY: "lin_api_x" }, fetchImpl);
    assert.deepEqual(a.evidence.filter((e) => e.kind === "issue").map((e) => e.source), ['Linear APP-9 "Retries hammer the vendor"']);
    assert.equal(calls[0]?.auth, "lin_api_x");
    assert.deepEqual(a.notes.filter((n) => n.includes("tracker")), []);
  });

  it("rejected credentials become a note; the rest of the answer stands", async () => {
    const repo = new FixtureRepo("");
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("ENG-1: cap retries\n\nThe vendor rate-limits at 4, so we stop at 3.", { "src/retry.js": RETRY });
    const { fetchImpl } = stub({ "https://jira.example.com/rest/api/2/issue/ENG-1": [401, {}] });
    const a = await ask(repo, { JIRA_BASE_URL: "https://jira.example.com", JIRA_API_TOKEN: "pat" }, fetchImpl);
    assert.ok(a.notes.includes("Issue tracker not consulted: Jira rejected the credentials (401)."), a.notes.join("; "));
    assert.equal(a.evidence[0]?.kind, "commit-message");
  });

  it("isn't consulted offline or when nothing is configured", async () => {
    const repo = new FixtureRepo("");
    repo.commit("Initial", { "src/retry.js": "export {};\n" });
    repo.commit("ENG-42: cap retries", { "src/retry.js": RETRY });
    const { calls, fetchImpl } = stub({});
    await ask(repo, {}, fetchImpl);
    const s = await GitWhy.open({ cwd: repo.dir, env: { LINEAR_API_KEY: "x" }, offline: true, cache: ":memory:", fetch: fetchImpl });
    await s.whyLine("src/retry.js", 1);
    s.close();
    assert.equal(calls.length, 0);
  });
});
