# Contributing to gitwhy

Thanks for helping. Small, focused pull requests are easiest to review. The most valuable reports are answers that missed a recorded reason or quoted the wrong one: include the repository, file and line.

## Setup

Requires Node.js 22.18 or newer and git.

```bash
git clone https://github.com/git-ishaan/gitwhy.git
cd gitwhy
npm install                       # installs and builds
npm test                          # builds, then runs the test suite (no network)
bash scripts/examples.sh          # runs every documented command on a throwaway repository
GITHUB_TOKEN=… node scripts/audit.mjs   # answer quality on pallets/flask (run by hand before a release)
```

## Project layout

```
src/git/repo.ts        blame, commits, log -L, file history, PR numbers in messages, notes
src/git/symbol.ts      where a symbol is defined (Babel for JS/TS, indentation otherwise)
src/host/github.ts     GitHub REST: commit → PRs, PRs, review comments, issues; issue references
src/cache.ts           SQLite cache and decision index storage
src/evidence/quote.ts  verbatim quotes: sentence splitting, scoring, verification
src/evidence/why.ts    the resolver: blame → commits → PRs → evidence → ranking → cited summary → guard
src/decisions/         decision extraction, indexing and search
src/sessions/          agent session notes and the post-commit hook
src/mcp/               MCP server, tool schemas and guard instructions
src/service.ts         one repository + cache + host, shared by the CLI and the MCP server
src/cli.ts, render.ts  commands, flags and terminal output
test/                  tests with throwaway repositories and a fake GitHub API
```

## Rules

- Never output a reason that isn't quoted from a source. New evidence types must go through `quote()` and keep `isVerbatim` true.
- Read-only: gitwhy never writes to the host, and only writes to the repository through the hook's notes.
- New dependencies need a reason in the pull request description.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat: resolve GitLab merge requests`).
