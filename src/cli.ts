import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Repo } from "./git/repo.js";
import { UserError } from "./model.js";
import { renderDecisions, renderDeleted, renderHistory, renderWhy } from "./render.js";
import { DEFAULT_GUARD_DAYS, GitWhy } from "./service.js";
import { hookStatus, installHook, NOTES_SYNC, uninstallHook } from "./sessions/hook.js";
import { recordSession } from "./sessions/notes.js";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const HELP = `gitwhy: why does this code exist? Receipts from commits, pull requests, review comments and issues.

Usage
  gitwhy <file>:<line>              why one line exists
  gitwhy <file>:<start>-<end>       why a range of lines exists
  gitwhy <file> --symbol <name>     why a function, class or method exists, with its history
  gitwhy history <file>             key changes to a file
  gitwhy deleted <text> [--in <path>]
                                    when and why code containing this text was removed
  gitwhy decisions <words…>         search recorded decisions ("we chose X because Y")
  gitwhy index                      (re)build the decision index, including pull requests and issues
  gitwhy mcp                        run the MCP server on stdio, for coding agents
  gitwhy hook install|uninstall|status
                                    record the agent session behind each commit in git notes

Options
  --json             machine-readable output
  --plain            no color; links printed in full
  --offline          don't contact GitHub: local history only, labeled partial
  --refresh          ignore cached GitHub answers
  --guard-days <n>   code unchanged this long gets "check before changing" (default ${DEFAULT_GUARD_DAYS})
  --pages <n>        with index: pages of 100 pull requests and issues to read (default 3)
  --no-color         no color (NO_COLOR is respected too)
  -h, --help         show this help
  -v, --version      show the version

GitHub: public repositories work without a token (60 requests an hour). Set GITHUB_TOKEN or GH_TOKEN for
private repositories and higher limits; answers are cached in ~/.cache/gitwhy (GITWHY_CACHE to move it).
Exit codes: 0 answered (including "no recorded reason"), 2 usage or runtime error.`;

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  fetch?: typeof fetch;
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        symbol: { type: "string" },
        in: { type: "string" },
        json: { type: "boolean", default: false },
        plain: { type: "boolean", default: false },
        offline: { type: "boolean", default: false },
        refresh: { type: "boolean", default: false },
        "guard-days": { type: "string" },
        pages: { type: "string" },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    return usage(io, (err as Error).message);
  }
  const v = args.values;
  if (v.help) return io.stdout(HELP), 0;
  if (v.version) return io.stdout(VERSION), 0;
  const guardDays = v["guard-days"] === undefined ? DEFAULT_GUARD_DAYS : Number(v["guard-days"]);
  if (!Number.isInteger(guardDays) || guardDays < 0) return usage(io, "--guard-days takes a whole number of days, for example 90.");
  const color = io.isTTY && !v["no-color"] && !v.plain && !("NO_COLOR" in io.env);
  const [first, ...rest] = args.positionals;
  if (!first) return usage(io, "Name a file and line, for example: gitwhy src/auth.ts:42");

  try {
    if (first === "hook") return await hookCommand(rest[0], io);
    if (first === "note-session") {
      const repo = await Repo.open(io.cwd);
      const note = await recordSession(repo, "HEAD", io.env);
      if (note && !v.json) io.stdout(`Recorded ${note.agent} session ${note.sessionId} on HEAD.`);
      return 0;
    }
    const service = await GitWhy.open({ cwd: io.cwd, env: io.env, offline: v.offline, refresh: v.refresh, guardDays, ...(io.fetch ? { fetch: io.fetch } : {}) });
    try {
      if (first === "mcp") {
        const { serve } = await import("./mcp/stdio.js");
        await serve(service, { guardDays, version: VERSION });
        return 0;
      }
      if (first === "history") {
        if (!rest[0]) return usage(io, "Name a file: gitwhy history src/auth.ts");
        const h = await service.historyOf(rest[0]);
        io.stdout(v.json ? JSON.stringify(h, null, 2) : renderHistory(h));
        return 0;
      }
      if (first === "deleted") {
        const text = rest.join(" ");
        if (text.trim().length < 3) return usage(io, 'Give the text to look for: gitwhy deleted "retryWithJitter" (optionally --in src/billing)');
        const d = await service.deleted(text, v.in);
        io.stdout(v.json ? JSON.stringify(d, null, 2) : renderDeleted(d, { color, plain: v.plain }));
        return 0;
      }
      if (first === "decisions") {
        const query = rest.join(" ").trim();
        if (query.length < 2) return usage(io, 'Give words to search for: gitwhy decisions "retry timeout"');
        const d = await service.decisions(query);
        io.stdout(v.json ? JSON.stringify(d, null, 2) : renderDecisions(d));
        return 0;
      }
      if (first === "index") {
        const pages = v.pages === undefined ? 3 : Number(v.pages);
        if (!Number.isInteger(pages) || pages < 0 || pages > 50) return usage(io, "--pages takes a number from 0 to 50.");
        const r = await service.index(pages);
        if (v.json) io.stdout(JSON.stringify(r, null, 2));
        else {
          io.stdout(`Indexed ${r.records} decision${r.records === 1 ? "" : "s"} from ${r.sources.files} file(s), ${r.sources.commits} commit(s), ${r.sources.pulls} pull request(s) and ${r.sources.issues} issue(s).`);
          for (const n of r.notes) io.stdout(`Note: ${n}`);
        }
        return 0;
      }
      if (rest.length > 0) return usage(io, `Unexpected argument "${rest[0]}". Ask about one file at a time.`);
      const target = parseTarget(first);
      if (v.symbol !== undefined) {
        if (target.start !== undefined) return usage(io, "Use either file:line or --symbol, not both.");
        const a = await service.whySymbol(target.file, v.symbol);
        io.stdout(v.json ? JSON.stringify(a, null, 2) : renderWhy(a, { color, plain: v.plain }));
        return 0;
      }
      if (target.start === undefined) return usage(io, `Add a line or a symbol: gitwhy ${first}:42, ${first}:30-48, or ${first} --symbol name.`);
      const a = await service.whyRange(target.file, target.start, target.end ?? target.start);
      io.stdout(v.json ? JSON.stringify(a, null, 2) : renderWhy(a, { color, plain: v.plain }));
      return 0;
    } finally {
      service.close();
    }
  } catch (err) {
    if (err instanceof UserError) {
      io.stderr(err.message);
      return 2;
    }
    throw err;
  }
}

/** "src/a.ts:42" → lines 42; "src/a.ts:30-48" → 30..48; "src/a.ts" → no lines. Windows drive letters ("C:\…") are kept. */
export function parseTarget(arg: string): { file: string; start?: number; end?: number } {
  const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(arg);
  if (!m || /^[a-zA-Z]$/.test(m[1] as string)) return { file: arg };
  const start = Number(m[2]);
  const end = m[3] === undefined ? start : Number(m[3]);
  if (start < 1 || end < start) throw new UserError(`"${arg}": lines start at 1 and the range must go forward (30-48).`);
  return { file: m[1] as string, start, end };
}

async function hookCommand(action: string | undefined, io: CliIo): Promise<number> {
  const repo = await Repo.open(io.cwd);
  if (action === "install") {
    const bin = fileURLToPath(new URL("./bin.js", import.meta.url));
    const r = await installHook(repo, process.execPath, bin);
    io.stdout(`${r.created ? "Created" : "Updated"} ${r.path}: commits made by a coding agent now get a note in refs/notes/agent-sessions.`);
    io.stdout(`To share notes through origin:\n  ${NOTES_SYNC.push}\n  ${NOTES_SYNC.fetchConfig}`);
    return 0;
  }
  if (action === "uninstall") {
    const r = await uninstallHook(repo);
    io.stdout(r.removed ? `Removed the gitwhy block from ${r.path}. Existing notes are kept.` : `No gitwhy hook in ${r.path}.`);
    return 0;
  }
  if (action === "status") {
    const s = await hookStatus(repo);
    io.stdout(`Hook: ${s.installed ? "installed" : "not installed"} (${s.path})`);
    io.stdout(`Fetching notes from origin: ${s.fetchesNotes ? "yes" : `no (${NOTES_SYNC.fetchConfig})`}`);
    return 0;
  }
  return usage(io, "Use gitwhy hook install, gitwhy hook uninstall or gitwhy hook status.");
}

function usage(io: CliIo, message: string): number {
  io.stderr(`${message}\nRun gitwhy --help for usage.`);
  return 2;
}

