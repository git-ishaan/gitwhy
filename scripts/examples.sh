#!/usr/bin/env bash
# Runs the commands documented in README.md and docs/guide.md against a throwaway repository.
# CI runs this so documented behavior can't silently break.
set -euo pipefail
cd "$(dirname "$0")/.."

bin="$PWD/dist/src/bin.js"
gitwhy() { node "$bin" "$@"; }
expect_exit() {
  local want=$1
  shift
  set +e
  "$@" > /dev/null 2>&1
  local got=$?
  set -e
  if [ "$got" -ne "$want" ]; then
    echo "expected exit $want, got $got: $*" >&2
    exit 1
  fi
}
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
export GITWHY_CACHE="$repo/.cache/gitwhy.db"

gitwhy --help > /dev/null
gitwhy --version

cd "$repo"
git init -q -b main
git config user.email ci@example.com
git config user.name ci
mkdir -p src docs/adr
printf 'export function retry(call) {\n  return call();\n}\n' > src/retry.ts
git add -A && git commit -qm "Add retry helper"
printf 'export async function retry(call, attempts = 3) {\n  for (let i = 0; i < attempts; i++) {\n    try {\n      return await call();\n    } catch (error) {\n      if (i === attempts - 1) throw error;\n    }\n  }\n}\n' > src/retry.ts
printf '# ADR 1: Retry provider calls\n\n## Decision\n\nRetry provider calls three times, because the provider rate-limits at four.\n' > docs/adr/0001-retries.md
git add -A && git commit -qm "Retry provider calls (#12)" -m "The payment provider returns 504 under load, so calls are retried up to three times."

gitwhy src/retry.ts:4 --offline
gitwhy src/retry.ts:2-6 --offline --plain
gitwhy src/retry.ts --symbol retry --offline
gitwhy src/retry.ts:4 --offline --json | node -e 'const a = JSON.parse(require("fs").readFileSync(0, "utf8")); if (a.status !== "partial" || a.evidence[0].kind !== "commit-message") process.exit(1)'
gitwhy history src/retry.ts --offline
gitwhy index --offline
gitwhy decisions rate limit provider
gitwhy hook install
gitwhy hook status
GITWHY_SESSION_ID=ci-session GITWHY_AGENT=ci git commit -q --allow-empty -m "Commit from an agent session"
git notes --ref=agent-sessions show HEAD | node -e 'const n = JSON.parse(require("fs").readFileSync(0, "utf8")); if (n.sessionId !== "ci-session") process.exit(1)'
gitwhy hook uninstall

# Usage errors exit 2.
expect_exit 2 gitwhy
expect_exit 2 gitwhy src/retry.ts
expect_exit 2 gitwhy src/missing.ts:1
echo "examples: ok"
