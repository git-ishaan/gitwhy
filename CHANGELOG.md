# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

### Added

- `gitwhy <file>:<line>`, `<file>:<start>-<end>` and `<file> --symbol <name>`: why code exists, with ranked, verbatim, linked evidence (review comments on those lines, PR description, linked issues, agent session, commit message) and a summary built only from cited quotes.
- "No recorded reason found" when there's no evidence; `--offline` answers from local history, labeled partial.
- Move and copy detection (`blame -w -M -C -C`); PR resolution for squash, merge and rebase workflows, with `(#N)`, merge-commit and `PR-URL:` fallbacks offline.
- `gitwhy history <file>`, `gitwhy decisions <words>`, `gitwhy index`.
- MCP server (`gitwhy mcp`) with `why_line`, `why_range`, `why_symbol`, `history_of` and `decisions`, input and output schemas, and guard instructions for agents.
- Agent session notes in `refs/notes/agent-sessions` via `gitwhy hook install`.
- Local SQLite cache for GitHub answers.
