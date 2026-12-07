import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp/server.js";
import { GitWhy } from "../src/service.js";
import { cleanup, FixtureRepo } from "./helpers.js";

describe("MCP server (A6, A7)", () => {
  let repoDir = "";
  let client: Client;
  let service: GitWhy;
  before(async () => {
    const repo = new FixtureRepo();
    repo.commit("Initial", { "src/retry.ts": "export const n = 1;\n" });
    repo.commit("Retry provider calls\n\nThe provider returns 504 under load, so calls are retried.", {
      "src/retry.ts": "export async function withRetry(call: () => Promise<void>) {\n  for (let i = 0; i < 3; i++) {\n    try {\n      return await call();\n    } catch {}\n  }\n}\n",
      "docs/decisions.md": "# Decisions\n\n- Retry provider calls three times because the provider rate-limits at four.\n",
    });
    repoDir = repo.dir;
    service = await GitWhy.open({ cwd: repo.dir, env: {}, offline: true, cache: ":memory:", guardDays: 30 });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(service, { guardDays: 30, version: "0.0.0-test" }).connect(serverSide);
    client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
  });
  after(async () => {
    await client.close();
    service.close();
    cleanup();
  });

  it("sends the guard instructions on connect (A7)", () => {
    const text = client.getInstructions() ?? "";
    assert.match(text, /Before you delete, rewrite or 'clean up' code, call why_range/);
    assert.match(text, /hasn't changed in 30 days or more/);
    assert.match(text, /guard\.checkBeforeChanging/);
    assert.match(text, /call why_deleted/);
  });

  it("lists six read-only tools, each with input and output schemas", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["decisions", "history_of", "why_deleted", "why_line", "why_range", "why_symbol"]);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.equal(t.outputSchema?.type, "object", t.name);
      assert.equal(t.annotations?.readOnlyHint, true, t.name);
    }
  });

  it("returns structured JSON for why_line, why_range and why_symbol (A6)", async () => {
    const line = await client.callTool({ name: "why_line", arguments: { file: "src/retry.ts", line: 2 } });
    assert.equal(line.isError, undefined);
    const answer = line.structuredContent as { status: string; evidence: { kind: string; quote: string }[]; guard: { checkBeforeChanging: boolean } };
    assert.equal(answer.status, "partial");
    assert.equal(answer.evidence[0]?.kind, "commit-message");
    assert.equal(answer.guard.checkBeforeChanging, true);
    assert.deepEqual(JSON.parse((line.content as { text: string }[])[0]?.text ?? ""), answer);

    const range = await client.callTool({ name: "why_range", arguments: { file: "src/retry.ts", start: 1, end: 7 } });
    assert.equal((range.structuredContent as { end: number }).end, 7);
    const symbol = await client.callTool({ name: "why_symbol", arguments: { file: "src/retry.ts", symbol: "withRetry" } });
    const s = symbol.structuredContent as { start: number; end: number; kind: string; history: { subject: string }[] };
    assert.deepEqual([s.start, s.end, s.kind], [1, 7, "function"]);
    // git log -L follows the lines back: line 1 existed in the first commit too.
    assert.deepEqual(s.history.map((h) => h.subject), ["Retry provider calls", "Initial"]);
  });

  it("returns history_of and decisions as structured JSON", async () => {
    const h = await client.callTool({ name: "history_of", arguments: { file: "src/retry.ts" } });
    assert.deepEqual((h.structuredContent as { entries: { subject: string }[] }).entries.map((e) => e.subject), ["Retry provider calls", "Initial"]);
    const d = await client.callTool({ name: "decisions", arguments: { query: "rate limit provider" } });
    const results = (d.structuredContent as { results: { statement: string; location: string }[] }).results;
    assert.equal(results[0]?.location, "docs/decisions.md:3");
  });

  it("returns why_deleted as structured JSON (SF2)", async () => {
    const r = await client.callTool({ name: "why_deleted", arguments: { text: "export const n" } });
    const d = r.structuredContent as { removals: { commit: { subject: string }; files: { path: string }[]; introduced: { subject: string } | null }[]; stillPresent: string[] };
    assert.equal(d.removals[0]?.commit.subject, "Retry provider calls");
    assert.equal(d.removals[0]?.files[0]?.path, "src/retry.ts");
    assert.equal(d.removals[0]?.introduced?.subject, "Initial");
    assert.deepEqual(d.stillPresent, []);
  });

  it("rejects invalid input before running anything (A6)", async () => {
    for (const args of [{ file: "src/retry.ts", line: 0 }, { file: "", line: 1 }, { line: 1 }, { file: "src/retry.ts", line: 1.5 }]) {
      const r = await client.callTool({ name: "why_line", arguments: args });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match((r.content as { text: string }[])[0]?.text ?? "", /Input validation error|invalid/i);
    }
  });

  it("runs as a real stdio process: only JSON-RPC on stdout, clean exit when the client hangs up", async () => {
    const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
    const child = spawn(process.execPath, [bin, "mcp", "--offline"], { cwd: repoDir, env: { ...process.env, GITWHY_CACHE: ":memory:" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "why_line", arguments: { file: "src/retry.ts", line: 1 } } });
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (stdout.split("\n").filter(Boolean).length >= 2) {
          clearInterval(check);
          resolve();
        }
      }, 20);
    });
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    assert.equal(code, 0, stderr);
    assert.equal(stderr, "");
    const messages = stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(messages.map((m) => m.id), [1, 2]);
    assert.equal(messages[1].result.structuredContent.file, "src/retry.ts");
  });

  it("explains user mistakes as tool errors, not crashes", async () => {
    const missing = await client.callTool({ name: "why_line", arguments: { file: "nope.ts", line: 1 } });
    assert.equal(missing.isError, true);
    assert.match((missing.content as { text: string }[])[0]?.text ?? "", /nope\.ts doesn't exist/);
    const backwards = await client.callTool({ name: "why_range", arguments: { file: "src/retry.ts", start: 5, end: 2 } });
    assert.match((backwards.content as { text: string }[])[0]?.text ?? "", /end \(2\) is before start \(5\)/);
    const nosym = await client.callTool({ name: "why_symbol", arguments: { file: "src/retry.ts", symbol: "missing" } });
    assert.match((nosym.content as { text: string }[])[0]?.text ?? "", /No definition of "missing"/);
  });
});
