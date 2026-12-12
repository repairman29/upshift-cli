#!/usr/bin/env bash
# Rehearse the docs/demo/upshift-demo.tape flow without VHS, with assertions.
#
#   npm run build && bash docs/demo/rehearse.sh
#
# Copies docs/demo/fixture to a throwaway temp dir (the fixture in the repo is
# never modified), then runs the same upshift commands the tape records and
# checks the outcome of each one. No Upshift account, credits, AI key or
# API calls needed: --ai is never passed, and UPSHIFT_API_URL points at a
# closed local port so the best-effort upgrade signal goes nowhere.
# It does need the public npm registry (or a warm npm cache) for chalk@5.3.0.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLI="$REPO_ROOT/dist/cli.js"
TO="5.3.0"

if [[ ! -f "$CLI" ]]; then
  echo "dist/cli.js not found. Run 'npm run build' in $REPO_ROOT first." >&2
  exit 1
fi

export UPSHIFT_API_URL="http://127.0.0.1:9"
unset UPSHIFT_API_TOKEN UPSHIFT_CREDITS_ENDPOINT UPSHIFT_AUDIT_URL OPENAI_API_KEY || true

WORK="$(mktemp -d "${TMPDIR:-/tmp}/upshift-demo.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
cp "$REPO_ROOT"/docs/demo/fixture/{package.json,package-lock.json,index.js,test.js} "$WORK/"
cd "$WORK"

upshift() { node "$CLI" "$@"; }
step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
fail() { echo "REHEARSAL FAILED: $*" >&2; exit 1; }
chalk_version() { node -p 'require("chalk/package.json").version'; }

step "setup: npm ci + warm cache for chalk@$TO"
npm ci --no-audit --no-fund --loglevel=error
npm cache add "chalk@$TO" --loglevel=error
[[ "$(chalk_version)" == 4.* ]] || fail "expected chalk 4.x installed"
cp package.json package.json.before

step "upshift explain chalk --to $TO"
out="$(upshift explain chalk --to "$TO" 2>&1)"; echo "$out"
grep -q "Used in your code: yes" <<<"$out" || fail "explain did not detect usage"
grep -q "Potential breaking changes: major version increase" <<<"$out" || fail "explain did not flag the major bump"

step "upshift upgrade chalk --to $TO --dry-run"
out="$(upshift upgrade chalk --to "$TO" --dry-run 2>&1)"; echo "$out"
grep -q "Command: npm install chalk@$TO" <<<"$out" || fail "dry run did not print the planned command"
cmp -s package.json package.json.before || fail "dry run modified package.json"

step "upshift upgrade chalk --to $TO -y   (tests fail -> automatic rollback, exit 1)"
set +e
out="$(upshift upgrade chalk --to "$TO" -y 2>&1)"; code=$?
set -e
echo "$out"
[[ $code -eq 1 ]] || fail "expected upgrade to exit 1 after failing tests, got $code"
grep -q "Tests failed after upgrading chalk" <<<"$out" || fail "tests did not fail as expected"
grep -q "Rolled back to the previous state" <<<"$out" || fail "no automatic rollback"
cmp -s package.json package.json.before || fail "package.json was not restored"
[[ "$(chalk_version)" == 4.* ]] || fail "chalk was not restored to 4.x"

step "npm test   (green again on the restored version)"
npm test --silent

step "upshift rollback --list"
upshift rollback --list

step "upshift rollback -y   (manual rollback to the latest backup)"
upshift rollback -y
cmp -s package.json package.json.before || fail "manual rollback changed package.json"

printf '\n\033[32mRehearsal passed.\033[0m Safe to record: vhs docs/demo/upshift-demo.tape\n'
