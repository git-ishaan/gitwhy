# gitwhy

**Explain why any line of code exists, with receipts:** the commit, pull request, review comments and issues behind it, quoted and linked. A CLI for you and an MCP server for your coding agent, so it asks before it "cleans up" code that's there for a reason.

```
$ gitwhy lib/command.js --symbol exitOverride        # in tj/commander.js

  Introduced       d7f9cd4  2019-09-20  PR #1035 "Move to Jest as testing framework"
  Last changed     10b673f  2022-01-04  PR #1668 "Reconfigure standard and eslint"
  Evidence
    [E1] PR #1035 "Move to Jest as testing framework"  "Following lead of #755 which converts two of the tests …"
                                             https://github.com/tj/commander.js/pull/1035
    …
    [E8] Commit d7f9cd4                      "Add test on error class, because calling code may rely on it … Clarify parameter type for exitOverride callback"
  Summary (cited)  … [E1] …
  Guard            check before changing: unchanged for 1761 days (threshold 90)
  History
    10b673f  2022-01-04  #1668 Reconfigure standard and eslint (#1668)
    08245cc  2021-05-25  #1522 Refactor classes into files (#1522)
```

<sub>Real output, shortened.</sub>

```bash
npm install -g github:git-ishaan/gitwhy     # Node 22.18+; `npx gitwhy` once it's on npm
gitwhy src/billing/retry.ts:30-48
```

## What it shows you

- **Where the code came from:** `git blame` with move and copy detection, so code moved or copied from another file points to the commit that first wrote it.
- **The recorded reason, quoted:** the PR description, review threads on those exact lines (ranked first), linked issues and their discussion, and the commit message. Every quote is verbatim and linked.
- **A cited summary, or nothing:** the summary is made only of quoted sentences, each citing its evidence. When there's no evidence: "No recorded reason found. Introduced in `<sha>` with message '…'." No guessing.
- **The agent session behind a commit:** with the hook installed, commits made by Claude Code (or any agent that sets `GITWHY_SESSION_ID`) get a git note pointing at the session, and gitwhy shows the prompt that led to the line.
- **Recorded decisions:** `gitwhy decisions "queue"` finds "we chose X because Y" statements in ADRs, docs, commit messages, pull requests and issues.

## For coding agents (MCP)

```bash
claude mcp add gitwhy -- gitwhy mcp                     # Claude Code
```

```toml
# ~/.codex/config.toml (Codex)
[mcp_servers.gitwhy]
command = "gitwhy"
args = ["mcp"]
```

```json
// .cursor/mcp.json (Cursor), or any MCP client
{ "mcpServers": { "gitwhy": { "command": "gitwhy", "args": ["mcp"] } } }
```

Tools: `why_line`, `why_range`, `why_symbol`, `history_of`, `decisions`, all read-only, with JSON input and output schemas. The server's instructions tell the agent to call `why_range` before deleting or rewriting code that's old (90 days by default, `--guard-days`), looks odd, or is tied to an incident, and to keep it when the receipts say it's load-bearing. Each answer carries a `guard` field with that verdict.

## Privacy

- Runs locally. It reads your git history and calls GitHub's REST API, read-only, for the pull requests and issues behind your commits. Nothing else, and no telemetry.
- Answers are cached on your machine (`~/.cache/gitwhy`, or `GITWHY_CACHE`). Private PR content never leaves it.
- Session notes hold references (agent, session ID, local path, a hash), never transcript text. Excerpts only show on the machine that has the transcript.
- `--offline` makes no network requests at all.

## Supported

- **Git hosts:** GitHub and GitHub Enterprise (`GITHUB_API_URL`). Public repositories work without a token (60 requests an hour); set `GITHUB_TOKEN` or `GH_TOKEN` for private ones and higher limits. Other hosts: local history only, labeled partial.
- **Workflows:** squash, merge and rebase merges (through GitHub's commit-to-PR lookup), plus `(#12)`, `Merge pull request #12` and `PR-URL:` trailers when offline.
- **Symbols:** JavaScript and TypeScript through a real parser; Python, Go, Rust, Ruby and similar by their definition line and indentation.
- **Agent sessions:** Claude Code automatically; any other agent by setting `GITWHY_AGENT`, `GITWHY_SESSION_ID` and optionally `GITWHY_SESSION_PATH`.

## Configuration

Flags only: `--offline`, `--refresh`, `--guard-days <n>`, `--json`, `--plain`, `--no-color`; `gitwhy index --pages <n>` for how many pages of 100 PRs and issues to read. Environment: `GITHUB_TOKEN`/`GH_TOKEN`, `GITHUB_API_URL`, `GITWHY_CACHE`. Every command and flag is in the [usage guide](docs/guide.md).

## How it works

1. `git blame -w -M -C -C` finds the commit behind each line; `git log -L` follows a function back through every edit.
2. For each commit, GitHub's commit-to-PR lookup finds the pull request. Its description, review comments on those lines (matched by path and line, or by the line's text in the diff) and linked issues become quoted evidence, ranked: line-specific review comments, PR description, issues, agent session, commit message.
3. The summary is assembled from those quotes and checked: every sentence must cite an evidence ID and appear in it verbatim.

**Measured** by the CI audit on pallets/flask (30 lines across 5 files, pinned commit): 30 of 30 answers link to a pull request, review or issue; median `why_line` 1.5 s uncached and 29 ms cached inside one process (about 0.2 s for a cached CLI call, including Node's startup).

Design decisions are in [docs/decisions.md](docs/decisions.md).

## Compared with alternatives

| Tool | What it does | What gitwhy adds |
|---|---|---|
| [git-why (npm)](https://www.npmjs.com/package/git-why) | AI explanation of history | Strict receipts instead of generated summaries; maintained |
| [git-why (TS)](https://github.com/phoenix-assistant/git-why) | Commit → PR → issue tracing | MCP server, review comments on the exact lines, agent sessions, decisions |
| [git-unearth](https://github.com/saqqdy/git-unearth) | Claude Code skill for decision history | Any MCP agent; a server, not a prompt |
| [Pruve](https://hunted.space/product/pruve-2) | SaaS with receipts and a session hook | Local and open source; any agent |
| `git blame`, `git log -L` | The raw history | The pull request, review and issue behind it, quoted |

From each project's own description; corrections welcome.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The most useful reports are answers that missed a recorded reason, or quoted the wrong one: include the repository, file and line.

MIT licensed.
