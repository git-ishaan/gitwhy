# Decisions

One line each: decision — reason — date.

- Require Node 22.18+, not the PRD's 20+ — `@babel/parser` 8 and the built-in `node:sqlite` need it; Node 20 is end-of-life; same as fixslop and whatchanged — 2026-10-31
- Use the official `@modelcontextprotocol/sdk` (1.32) with zod 4 — the PRD names it; it brings 100 transitive packages (Express among them), audited clean — 2026-10-31
- Cache in `node:sqlite` (one file, `~/.cache/gitwhy/cache.db`), keyed by API URL with a 7-day TTL; 404s are cached, rate limits and outages aren't — built into Node, no dependency; merged PRs rarely change — 2026-10-31
- No LLM summary; the "summary" is the first quoted sentence of the top receipt of each kind, each citing it, checked by `validateSummary` — an LLM would send private PR content off the machine and could still invent; an extractive summary can't say anything the receipts don't (metric: 0 uncited sentences) — 2026-10-31
- Every quote is a verbatim excerpt (whitespace collapsed), checked at runtime with `isVerbatim` — a quote that isn't in its source would be an invented reason — 2026-10-31
- Quotes pick up to two sentences scored by reason words and by identifiers from the asked lines — whole PR descriptions are mostly templates and checklists — 2026-10-31
- Evidence ranking: line-specific review comments, PR description, issue, issue comment, agent session, commit message — the PRD's order; review comments on those lines are the most specific receipts — 2026-10-31
- Review comments match by path plus line (±1, using original_line) or by the asked line's text being the last line of the comment's diff hunk — GitHub's line numbers refer to the PR's diff, which drifts; the text match survives that — 2026-10-31
- Issue comments only count when they name a distinctive identifier from the asked lines (camelCase or snake_case, 6+ chars) — on commander.js, comments matched by reason words or by the project's own name were off-topic — 2026-10-31
- PR lookup order: GitHub's commit → PRs (merged first), then `(#N)` / `Merge pull request #N` / `PR-URL:` in the commit or the merge commit that brought it into HEAD — the host knows squash, merge and rebase merges; the messages keep offline answers useful — 2026-10-31
- Status: "found" with any evidence and the host consulted, "partial" when the host wasn't (offline, no remote, API failure), "none" with no evidence; online, a subject-only commit message isn't evidence — matches A4/A5: never present a bare subject as a reason, and label local-only answers — 2026-10-31
- Look at the 6 commits that last changed the most lines of a range — bounds API calls and latency on wide ranges; the answer notes when more exist — 2026-10-31
- Process those commits in parallel and merge results in their original order — uncached `why` on commander.js went from 8 s to 3.9 s (PRD: < 4 s) with stable output — 2026-10-31
- Guard: check-before-changing when the newest commit is older than `--guard-days` (90) or a PR/issue title, label or quote mentions incident, outage, postmortem, hotfix, regression, sev0–4 or p0 — the PRD's F8 rule, made concrete and visible in every answer — 2026-10-31
- Session notes hold `{agent, sessionId, summaryPath, excerptHash}` only; the excerpt is the session's last typed prompt, shown only when a local prompt's hash matches — PRD constraint (references, never transcripts); the hash proves the excerpt is the prompt behind that commit — 2026-10-31
- Detect Claude Code by `CLAUDE_CODE_SESSION_ID` and search `~/.claude/projects/*/<id>.jsonl`; other agents via `GITWHY_SESSION_ID` — Claude Code sets the variable (checked in-session) and stores the transcript under the folder where the session started, not the current one — 2026-10-31
- The hook calls gitwhy by absolute Node and script paths and always exits 0 — works without gitwhy on the hook's PATH and can never block a commit — 2026-10-31
- Never configure remotes automatically; print the notes push command and fetch refspec — adding a push refspec changes what a plain `git push` does — 2026-10-31
- Decision index in SQLite FTS5 (porter stemming), rebuilt per repository; search ANDs the words, then falls back to OR — built into node:sqlite; stemming makes "caching" find "cache" — 2026-10-31
- Symbols: Babel for JS/TS; other languages by definition line plus indentation — a parser per language would be many dependencies; the heuristic covers Python, Go, Rust and Ruby layouts — 2026-10-31
- Resolve real paths on both sides when mapping a file to the repository — git reports real paths, so symlinked folders (macOS /var → /private/var) looked "outside the repository" — 2026-10-31
- git format strings use `%x00`, never a literal NUL — Node rejects NUL bytes in process arguments — 2026-10-31
- Answer-quality audit runs in CI against pallets/flask at a pinned commit with the workflow token — real data, reproducible, and no personal token needed — 2026-10-31
- Phase 4 (F9 VS Code hover, GitLab) not built — the PRD marks it "Later" — 2026-10-31
- A merge commit only names a commit's PR when the commit came in through its merged side (not an ancestor of its first parent) — on curl's linear history, 2000–2010 commits were credited to PR #19 ("typo", 2011), the first "Merge pull request" after them — 2026-12-08
- SF1: commits GitHub doesn't link to a PR are matched by the message ("Closes #N" and other closing keywords, "PR #N", PR links) and then by a title search; a candidate is accepted when its diff or one of its commits has the same git patch-id (`via: "patch-id"`), or when a closing keyword names a PR closed without merging (`via: "message"`, a hand-landed PR); a merged PR or a title match with a different change is never linked — on 40 real curl lines, PRs linked went from 1/36 to 36/36 with 0 wrong; node stayed 33/33 — 2026-12-08
- Patch-id matching checks the PR's whole diff, then its commits when it has at most 10; the title search takes the top 2 results; rate limits or diffs GitHub won't serve just leave the match unproven — bounds API calls (median curl answer 0.8 s → 2.3 s uncached) — 2026-12-08
