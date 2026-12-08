# gitwhy usage guide

## 1. Install and requirements

- Node.js 22.18 or newer, and git.
- `npm install -g @ishaaan/gitwhy` (the command is `gitwhy`), or run it once without installing: `npx @ishaaan/gitwhy`. The package is scoped because npm reserves `gitwhy` as too close to an older, unrelated `git-why`.
- For pull requests and issues: a GitHub remote named `origin` (or `upstream`). Public repositories work without a token; set `GITHUB_TOKEN` or `GH_TOKEN` for private repositories and for more than 60 requests an hour. Any token with read access works, for example `GITHUB_TOKEN=$(gh auth token)`.

## 2. Quick start

Inside a repository:

```bash
gitwhy src/billing/retry.ts:42          # one line
gitwhy src/billing/retry.ts:30-48       # a range
gitwhy src/auth.ts --symbol refreshToken
```

Then connect your agent (section 5) so it asks before changing old code.

## 3. Commands and flags

| Command | What it does |
|---|---|
| `gitwhy <file>:<line>` | Why one line exists |
| `gitwhy <file>:<start>-<end>` | Why a range exists, merged across every commit that last changed it (the 6 that changed the most lines) |
| `gitwhy <file> --symbol <name>` | Why a function, class, method or variable exists, plus every commit that changed it (`git log -L`) |
| `gitwhy deleted <text> [--in <path>]` | When and why code containing the text was removed: the 3 most recent removals, each with its PR, review threads on the removed lines, issues and message, where the text was first added, and which files still have it. `--in` limits the search to a file or folder, even one that no longer exists |
| `gitwhy history <file>` | The file's commits, newest first, following renames, with line counts and pull requests |
| `gitwhy decisions <words…>` | Recorded decisions matching the words, best first, each with its source |
| `gitwhy index [--pages <n>]` | Rebuilds the decision index: Markdown files, commit messages, and `n` pages of 100 merged pull requests and closed issues (default 3) |
| `gitwhy mcp` | The MCP server on stdio |
| `gitwhy hook install` / `uninstall` / `status` | The post-commit hook that records agent sessions |

| Flag | Effect |
|---|---|
| `--offline` | No network requests. Local history only; answers are labeled partial |
| `--refresh` | Ignore cached GitHub answers (the cache is updated) |
| `--guard-days <n>` | Code unchanged for this many days gets "check before changing" (default 90) |
| `--json` | Machine-readable output, the same shape the MCP tools return |
| `--plain` | No color; links printed in full |
| `--no-color` | No color (`NO_COLOR` is respected too) |
| `-h`, `--help` / `-v`, `--version` | Help and version |

Exit codes: `0` answered (including "No recorded reason found"), `2` usage or runtime error.

### Reading an answer

Shortened output, from the test suite's fixture repository (the People line is illustrative; the fixture's PRs have no authors):

```
gitwhy src/retry.js:3-7

  Introduced       4f1c2a9  2024-01-02  PR #482 "Retry provider timeouts"
  Evidence
    [E1] PR #482 review on L3   "Keep max 3 retries, the provider rate-limits at 4."
                                https://github.com/acme/shop/pull/482#discussion_r1
    [E2] PR #482 review on L3   "Agreed, leaving it at 3 to stay under the limit."
    [E3] PR #482 "Retry provider timeouts"  "Provider returns 504 under load; retries with jitter fixed incident #77."
    [E4] Issue #77 "Checkout failures at peak"  "Checkout fails with 504 from the payment provider at peak, 2024-03-10."
  People           @dana (E1, E3) · @lee (E2) · Mo Chen (E4)
  Agent session    none recorded
  Summary (cited)  Keep max 3 retries, the provider rate-limits at 4. [E1] Provider returns 504 under load; … [E3] …
  Guard            check before changing: a pull request or issue behind these lines mentions an incident, outage, regression or hotfix
```

- **Evidence** is ranked: review comments on these lines, the PR description, linked issues (and issue comments that name this code), the agent session, then the commit message. Quotes are verbatim, shortened to the sentences that carry a reason; ` … ` joins two sentences from the same source.
- **People** lists who wrote each piece of evidence (GitHub logins link to their profiles; commit authors and Jira/Linear reporters by name), in order of first appearance. It's whom to ask, not a ranking.
- **Summary (cited)** is built only from those quotes. Every sentence cites an evidence ID and is checked to appear in it.
- **Partial** means GitHub wasn't consulted (`--offline`, no GitHub remote, or the API failed); the note says why.
- **No recorded reason found** means no pull request, review, issue, session or explanatory commit message exists. It isn't proof that the code is unneeded.
- **Guard** appears when the code is older than `--guard-days` or a PR or issue behind it mentions an incident, outage, regression or hotfix.

## 4. Supported inputs and formats

- **Repositories:** any git repository. Pull requests and issues come from GitHub or GitHub Enterprise (set `GITHUB_API_URL`, e.g. `https://github.example.com/api/v3`). GitLab and others: local history only.
- **Merge workflows:** squash, merge commit and rebase merges resolve through GitHub's commit-to-PR lookup. Commits GitHub doesn't link (rebased or cherry-picked by hand) are matched through `Closes #12`, `Fixes #12`, `PR #12` or a link in the message, then a search by title; the PR is used when its diff, or one of its commits, has the same `git patch-id`, or when the message closes a PR that was closed without merging. A merged PR the message merely mentions is never used. The answer notes how the PR was matched. Offline, `(#12)` in a commit or merge subject, `Merge pull request #12`, and `PR-URL: …/pull/12` trailers still name the PR.
- **Moved and copied code:** attributed to the commit that first wrote it (`blame -M -C -C`). Code copied into an *existing* file from a file the same commit didn't touch isn't detected (that needs `-C -C -C`, which is slow on large repositories).
- **Symbols:** JavaScript and TypeScript (functions, classes, methods, properties, variables, interfaces, types, enums) through Babel. Other languages: the first line that defines the name (`def`, `func`, `fn`, `class`, `struct`, …), extended over the more-indented lines after it.
- **Removed code (`deleted`):** git's pickaxe (`git log -S`) over the 60 most recent commits that changed the text. A commit counts as a removal when it takes out more copies of the text than it adds, so moves to another file and edits that keep the text don't. On large histories this takes a few seconds (curl: about 7 s); `--in <path>` makes it faster.
- **Jira and Linear:** keys like `ENG-123` in the commit message and the PR title and body, up to 3 per commit. Jira Cloud uses `JIRA_BASE_URL`, `JIRA_EMAIL` and an API token in `JIRA_API_TOKEN`; Jira Server/Data Center uses `JIRA_BASE_URL` and a personal access token in `JIRA_API_TOKEN`; Linear uses `LINEAR_API_KEY`. Look-alikes such as `UTF-8`, `SHA-256` and `CVE-2024-1234` are skipped; set `GITWHY_ISSUE_KEYS=ENG,OPS` to only look up those projects. They're consulted even without a GitHub remote, and never with `--offline`.
- **Decision records:** ADR files (`docs/adr/*.md`, `decisions/*.md`, `ADR-001-*.md`, …) contribute their "Decision" section; `decisions.md` files contribute every bullet; other Markdown, commit messages, merged PRs and closed issues contribute sentences like "we chose", "decided to", "instead of", "rather than", "in favor of", "trade-off".

### Agent session notes

`gitwhy hook install` adds a block to `.git/hooks/post-commit` (or `core.hooksPath`) and keeps any existing hook. After each commit made inside an agent session it runs `gitwhy note-session`, which writes a note to `refs/notes/agent-sessions`:

```json
{ "agent": "claude-code", "sessionId": "0b5c6d1e-…", "summaryPath": "/Users/you/.claude/projects/…/0b5c6d1e-….jsonl", "excerptHash": "3f2a…" }
```

- **Claude Code** is detected from `CLAUDE_CODE_SESSION_ID`; its transcript is found under `~/.claude/projects` (`CLAUDE_CONFIG_DIR` to change).
- **Any other agent:** set `GITWHY_SESSION_ID`, plus `GITWHY_AGENT` and `GITWHY_SESSION_PATH` (a JSONL transcript) in the agent's environment.
- The note never contains transcript text. On the machine that has the transcript, gitwhy shows the prompt whose hash matches; elsewhere it shows only the reference.
- Commits made outside an agent session get no note. The hook never fails a commit.

**Sharing notes:** git doesn't push or fetch notes by default.

```bash
git push origin refs/notes/agent-sessions
git config --add remote.origin.fetch '+refs/notes/agent-sessions:refs/notes/agent-sessions'
git fetch origin
```

`gitwhy hook status` shows whether fetching is configured.

## 5. CI and automation

**MCP clients:**

| Client | Setup |
|---|---|
| Claude Code | `claude mcp add gitwhy -- gitwhy mcp` |
| Codex | `[mcp_servers.gitwhy]` with `command = "gitwhy"`, `args = ["mcp"]` in `~/.codex/config.toml` |
| Cursor | `{ "mcpServers": { "gitwhy": { "command": "gitwhy", "args": ["mcp"] } } }` in `.cursor/mcp.json` |

Start the agent in the repository folder; the server answers about the repository it was started in. Add `"--guard-days", "180"` to the args to change the guard threshold, and pass `GITHUB_TOKEN` in the client's `env` for private repositories.

| Tool | Input | Returns |
|---|---|---|
| `why_line` | `file`, `line` | An answer: status, introduced and last-changed commits, ranked evidence, cited summary, sessions, guard |
| `why_range` | `file`, `start`, `end` | The same, merged across commits |
| `why_symbol` | `file`, `symbol` | The same, plus `history` (`git log -L`) |
| `why_deleted` | `text`, optional `path` | Removals of code containing the text, newest first, each with its commit, removed lines, where it was added, evidence and cited summary; files that still have it |
| `history_of` | `file`, optional `limit` | Key changes, newest first |
| `decisions` | `query` | Matching decision records with links |

Inputs are validated (an invalid line number or empty path is rejected before anything runs) and results are JSON matching each tool's output schema.

**Scripts:** `gitwhy src/a.ts:42 --json` prints the same answer object.

## 6. Troubleshooting

| Message | Fix |
|---|---|
| `Not inside a git repository. Run gitwhy from your project folder.` | `cd` into the repository first; the MCP server must be started there too |
| `src/a.ts doesn't exist. Give a path to a file in the repository.` | Paths are relative to where you run gitwhy, or absolute |
| `Lines 90-95 aren't in src/a.ts (it has 80 lines).` | The file changed; ask again with current line numbers |
| `No definition of "x" in src/a.ts.` | Names are case-sensitive; or ask about a line range |
| `Code host not consulted: GitHub API rate limit reached; set GITHUB_TOKEN (or GH_TOKEN) to raise it.` | Set a token. Cached answers keep working meanwhile |
| `Code host not consulted: GitHub refused the request (403); a private repository needs GITHUB_TOKEN.` | Set a token with read access to the repository |
| `Code host not consulted: no GitHub remote (origin).` | Add the GitHub remote, or accept local-only answers |
| `Issue tracker not consulted: Jira rejected the credentials (401).` | Check `JIRA_EMAIL` and `JIRA_API_TOKEN` (Cloud), or that the personal access token is valid (Server). GitHub evidence is unaffected |
| `No commit removed this text; it's still there.` | `deleted` found the text at HEAD and no commit that took it out; the files are listed under "Still in" |
| Agent session shows `(transcript not on this machine)` | Expected on other machines: notes hold references only |

## 7. FAQ

**Does it use an AI model?** No. Every word of an answer comes from your history: quotes, links, and a summary made of quotes. That's what lets it promise it never invents a reason.

**Why did it skip a PR comment I expected?** Review comments are matched to the lines you asked about by file and line number, or by the line's text in the comment's diff. A comment about a different part of the file isn't included.

**Can it be wrong about which PR?** It uses GitHub's own commit-to-PR association first. For commits GitHub doesn't link, it only accepts a PR whose change is identical (`git patch-id`) or that the commit's message closes after it was closed unmerged, and the answer says which. A commit pushed directly with no PR gets none.

**Why not GitLab?** Planned. Today GitLab repositories get local-only answers, labeled partial.
