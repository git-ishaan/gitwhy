import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { cleanup, FixtureRepo, run, tempDir } from "./helpers.js";

after(cleanup);

const env = { GITWHY_CACHE: ":memory:" };

function sample(): FixtureRepo {
  const repo = new FixtureRepo();
  repo.commit("Initial", { "src/a.ts": "export const a = 1;\n" });
  repo.commit("Retry calls (#7)\n\nThe provider times out under load, so calls are retried.", { "src/a.ts": "export const a = 1;\nexport function retry() {\n  return 3;\n}\n" });
  return repo;
}

describe("CLI", () => {
  it("answers file:line and file:start-end, as text and JSON", async () => {
    const repo = sample();
    const text = await run(["src/a.ts:2-4", "--offline", "--plain"], { cwd: repo.dir, env });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^gitwhy src\/a\.ts:2-4\n/);
    assert.match(text.stdout, /Introduced +[0-9a-f]{7} +2024-01-02 +PR #7 "Retry calls \(#7\)"/);
    assert.match(text.stdout, /\[E1\] Commit [0-9a-f]{7} +"Retry calls \(#7\) … The provider times out under load, so calls are retried\."/);
    const json = await run(["src/a.ts:3", "--offline", "--json"], { cwd: repo.dir, env });
    const a = JSON.parse(json.stdout);
    assert.deepEqual([a.start, a.end, a.status], [3, 3, "partial"]);
  });

  it("answers --symbol with the symbol's history, and history <file>", async () => {
    const repo = sample();
    const sym = await run(["src/a.ts", "--symbol", "retry", "--offline", "--plain"], { cwd: repo.dir, env });
    assert.match(sym.stdout, /^gitwhy src\/a\.ts:2-4 \(retry\)/);
    assert.match(sym.stdout, /History\n +[0-9a-f]{7} +2024-01-02 +#7 Retry calls \(#7\)/);
    const hist = await run(["history", "src/a.ts", "--offline"], { cwd: repo.dir, env });
    assert.match(hist.stdout, /[0-9a-f]{7} +2024-01-02 +\+3 -0 +PR #7 +Retry calls \(#7\)/);
    assert.match(hist.stdout, /[0-9a-f]{7} +2024-01-01 +\+1 -0 +Initial/);
  });

  it("installs, reports and removes the hook", async () => {
    const repo = sample();
    assert.match((await run(["hook", "status"], { cwd: repo.dir, env })).stdout, /Hook: not installed/);
    assert.match((await run(["hook", "install"], { cwd: repo.dir, env })).stdout, /Created .*post-commit[\s\S]*git push origin refs\/notes\/agent-sessions/);
    assert.match((await run(["hook", "status"], { cwd: repo.dir, env })).stdout, /Hook: installed[\s\S]*Fetching notes from origin: no/);
    assert.match((await run(["hook", "uninstall"], { cwd: repo.dir, env })).stdout, /Removed the gitwhy block/);
  });

  it("rejects bad usage with exit 2 and a hint", async () => {
    const repo = sample();
    for (const args of [[], ["src/a.ts"], ["src/a.ts:0"], ["src/a.ts:5-2"], ["src/a.ts:1", "--symbol", "x"], ["src/a.ts:1", "extra"], ["history"], ["decisions", "x"], ["hook", "dance"], ["index", "--pages", "99"], ["src/a.ts:1", "--guard-days", "soon"], ["--bogus"]]) {
      const r = await run(args, { cwd: repo.dir, env });
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stdout}`);
      assert.ok(r.stderr.length > 0, args.join(" "));
    }
    const outside = await run(["src/a.ts:1"], { cwd: tempDir(), env });
    assert.equal(outside.code, 2);
    assert.match(outside.stderr, /Not inside a git repository/);
  });

  it("prints help and version", async () => {
    const repo = sample();
    assert.match((await run(["--help"], { cwd: repo.dir, env })).stdout, /gitwhy mcp/);
    assert.match((await run(["--version"], { cwd: repo.dir, env })).stdout.trim(), /^\d+\.\d+\.\d+$/);
  });
});
