// Answer-quality audit on a real repository (PRD success metric: answers with at least one linked source ≥ 80%).
// Clones pallets/flask at a pinned commit, asks gitwhy about lines spread evenly across its source files,
// and reports how many answers link to a pull request, review or issue, plus uncached and cached latency.
//   GITHUB_TOKEN=… node scripts/audit.mjs [workdir]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitWhy } from "../dist/src/index.js";

const REPO = "https://github.com/pallets/flask.git";
const COMMIT = "49943b5a94413a530761350f04e896f76e8d620e";
const FILES = ["src/flask/app.py", "src/flask/cli.py", "src/flask/helpers.py", "src/flask/sessions.py", "src/flask/ctx.py"];
const PER_FILE = 6;
const TARGET = 0.8;

const dir = process.argv[2] ?? join(tmpdir(), "gitwhy-audit-flask");
if (!existsSync(join(dir, ".git"))) execFileSync("git", ["clone", "-q", REPO, dir], { stdio: "inherit" });
execFileSync("git", ["-C", dir, "checkout", "-q", COMMIT]);

const cache = join(dir, "..", "gitwhy-audit-cache.db");
const results = [];
for (const pass of ["uncached", "cached"]) {
  const service = await GitWhy.open({ cwd: dir, env: process.env, cache, ...(pass === "uncached" ? { refresh: true } : {}) });
  try {
    for (const file of FILES) {
      const lines = readFileSync(join(dir, file), "utf8").split("\n").length - 1;
      for (let i = 1; i <= PER_FILE; i++) {
        // Evenly spaced, skipping blank lines, so the sample is the same on every run.
        let line = Math.max(1, Math.floor((lines * i) / (PER_FILE + 1)));
        const text = readFileSync(join(dir, file), "utf8").split("\n");
        while (line < lines && text[line - 1]?.trim() === "") line++;
        const started = performance.now();
        const a = await service.whyLine(file, line);
        const ms = performance.now() - started;
        if (pass === "uncached") results.push({ file, line, status: a.status, linked: a.evidence.some((e) => e.url), kinds: [...new Set(a.evidence.map((e) => e.kind))].join(","), ms });
        else results.find((r) => r.file === file && r.line === line).cachedMs = ms;
      }
    }
  } finally {
    service.close();
  }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
for (const r of results) console.log(`${r.linked ? "linked " : "local  "} ${r.status.padEnd(8)} ${`${r.file}:${r.line}`.padEnd(28)} ${Math.round(r.ms)}ms / ${Math.round(r.cachedMs)}ms  ${r.kinds}`);
const share = results.filter((r) => r.linked).length / results.length;
const partial = results.filter((r) => r.status === "partial").length;
console.log(`\n${results.length} answers, ${Math.round(share * 100)}% with a linked source (target ${TARGET * 100}%).`);
console.log(`Median why_line latency inside one process: ${Math.round(median(results.map((r) => r.ms)))} ms uncached, ${Math.round(median(results.map((r) => r.cachedMs)))} ms cached.`);
if (partial > 0) {
  console.error(`${partial} answers were partial (GitHub not reachable or rate-limited): the audit isn't meaningful. Set GITHUB_TOKEN.`);
  process.exit(2);
}
if (share < TARGET) process.exit(1);
