# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting: on the repository, go to **Security → Report a vulnerability**. You'll get a reply within a week.

## Scope

gitwhy reads git history and calls the GitHub REST API read-only, with `GITHUB_TOKEN`/`GH_TOKEN` when you set one. Answers are cached in a local SQLite file. The post-commit hook writes git notes containing an agent name, session ID, local transcript path and a hash, never transcript text. The MCP server only reads.

Especially welcome: ways to make gitwhy send private repository content anywhere but your machine, to leak a token, to make the hook fail or run something else, or to make an answer contain text that isn't in its source.

## Supported versions

Security fixes are released for the latest minor version.
