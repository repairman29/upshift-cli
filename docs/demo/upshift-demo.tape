# Upshift ~20s terminal demo: breaking-change explanation, then a
# test-verified upgrade that rolls itself back when tests fail.
#
# Record from the repository root:
#   npm ci && npm run build
#   bash docs/demo/rehearse.sh     # optional: same flow, with assertions
#   vhs docs/demo/upshift-demo.tape
#
# Every command shown is a real `upshift` subcommand/flag from src/commands/*.
# No Upshift account, credits or AI key: `--ai` is never used, so nothing is
# billed. See docs/demo/README.md for details.

Output docs/demo/upshift-demo.gif
# Output docs/demo/upshift-demo.mp4

Require node
Require npm

Set Shell "bash"
Set FontSize 18
Set Width 1280
Set Height 720
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms
Set WaitTimeout 60s

# Keep the demo off the network for everything but the npm registry:
# the best-effort upgrade signal (reportUpgradeSignal) goes to a closed port.
Env UPSHIFT_API_URL "http://127.0.0.1:9"
Env UPSHIFT_API_TOKEN ""
Env UPSHIFT_CREDITS_ENDPOINT ""
Env UPSHIFT_AUDIT_URL ""
Env NO_UPDATE_NOTIFIER "1"
Env npm_config_fund "false"
Env npm_config_audit "false"

# --- Hidden setup -----------------------------------------------------------
# Copy the fixture to a temp dir (the repo copy is never touched), install
# chalk@4, pre-cache chalk@5.3.0 so the upgrade is fast, and point `upshift`
# at this checkout's build.
Hide
Type `alias upshift="node $PWD/dist/cli.js"`
Enter
Type `DEMO=$(mktemp -d) && cp docs/demo/fixture/{package.json,package-lock.json,index.js,test.js} "$DEMO" && cd "$DEMO"`
Enter
Type "npm ci --loglevel=error && npm cache add chalk@5.3.0 --loglevel=error && export npm_config_prefer_offline=true"
Enter
Wait
Type "clear"
Enter
Wait
Show

# --- 1. Explain the breaking change (free, no --ai) -------------------------
Type "# chalk 4 -> 5 is a major bump. What breaks?"
Sleep 600ms
Enter
Type "upshift explain chalk --to 5.3.0"
Sleep 300ms
Enter
Wait
Sleep 2s

# --- 2. Rehearse: --dry-run changes nothing ---------------------------------
Type "clear"
Enter
Type "upshift upgrade chalk --to 5.3.0 --dry-run"
Sleep 300ms
Enter
Wait
Sleep 2s

# --- 3. Real upgrade: tests run, fail, auto-rollback ------------------------
Type "clear"
Enter
Type "upshift upgrade chalk --to 5.3.0 -y"
Sleep 300ms
Enter
Wait
Sleep 3s

# --- 4. Proof: still on chalk 4, tests green --------------------------------
Type "npm test --silent && grep chalk package.json"
Sleep 300ms
Enter
Wait
Sleep 2s
