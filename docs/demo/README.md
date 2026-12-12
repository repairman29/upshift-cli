# Upshift terminal demo (Charm VHS)

A ready-to-record, ~20 second terminal demo of the core Upshift loop:

1. **Explain** a breaking change before touching anything (`upshift explain`).
2. **Rehearse** the upgrade with `--dry-run`: no files change.
3. **Upgrade for real.** Upshift runs the project's tests, they fail, and it
   **rolls back automatically** (package.json and the lockfile are restored).
4. **Proof:** `npm test` is green again and `package.json` still pins chalk 4.

Everything runs locally against a tiny fixture app. No Upshift account,
credits, API token or AI key is needed, and nothing is billed.

| File                                       | Purpose                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| [`upshift-demo.tape`](./upshift-demo.tape) | The VHS script. Records `docs/demo/upshift-demo.gif`.                                 |
| [`rehearse.sh`](./rehearse.sh)             | The same flow as plain bash, with assertions. Run it before recording.                |
| [`fixture/`](./fixture)                    | A CommonJS app with one dependency (`chalk@^4.1.2`) and a zero-dependency `npm test`. |

## Quick start

From the repository root:

```bash
npm ci && npm run build          # the tape runs this checkout's dist/cli.js
bash docs/demo/rehearse.sh       # dry run of the whole demo; must end with "Rehearsal passed."
vhs docs/demo/upshift-demo.tape  # writes docs/demo/upshift-demo.gif
```

Requirements: Node >= 20.17 (the CLI's `engines`), npm, and
[VHS](https://github.com/charmbracelet/vhs) (`brew install vhs`, or
`go install github.com/charmbracelet/vhs@latest` plus `ttyd` and `ffmpeg`).
The tape uses `Wait`, so use VHS 0.8 or newer.

For an MP4 instead of a GIF, uncomment the second `Output` line in the tape.

Verified with VHS v0.12.2, ttyd 1.7.7 and Node 22 on Linux: `vhs validate`
passes and the recording runs 20.2s. The GIF is not committed; record it
locally.

## Why this fixture breaks

`fixture/index.js` is CommonJS and does `require("chalk").green(...)`.
chalk 5 is ESM-only: on older Node `require("chalk")` throws
`ERR_REQUIRE_ESM`; on Node versions that can `require()` ESM it returns the
module namespace, which has no `.green`. Either way `npm test` fails after the
upgrade, which is the realistic breakage Upshift is there to catch.

## What each command really does

Each command and flag below is defined in `src/commands/*.ts`, and the
behaviour described is what `src/lib/*.ts` does on `main`.

| Shown in the demo                              | Source                                   | Behaviour                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `upshift explain chalk --to 5.3.0`             | `src/commands/explain.ts` → `runExplain` | Reads the current range from `package.json`, finds usages in the code (`Used in your code: yes (1 file(s))`) and flags `Potential breaking changes: major version increase (1)`. Uses `npm view` for metadata. **No AI call and no credit:** only `--ai` calls a model, and that is free with your own key or a local model. |
| `upshift upgrade chalk --to 5.3.0 --dry-run`   | `src/commands/upgrade.ts` → `runUpgrade` | Prints the package manager, the exact command (`npm install chalk@5.3.0`), the backup directory and the test command, then exits 0 without installing anything.                                                                                                                                |
| `upshift upgrade chalk --to 5.3.0 -y`          | same                                     | `-y` skips the major-bump approval prompt. Backs up `package.json` and `package-lock.json` to `.upshift/backups/<timestamp>/`, runs `npm install chalk@5.3.0`, then `npm test`. When tests fail it prints `Tests failed after upgrading chalk.`, restores the backup, reinstalls, and exits 1. |
| `npm test --silent && grep chalk package.json` | plain npm                                | Shows the project is back on `"chalk": "^4.1.2"` with passing tests.                                                                                                                                                                                                                           |

`rehearse.sh` also runs these, which are good for a longer cut:

- `upshift rollback --list`: lists the backups in `.upshift/backups/`.
- `upshift rollback -y`: restores the latest backup without a prompt.
  Without `-y` it asks for confirmation; `-i` picks a specific backup.

## Local / offline mode (no paywalls, no API calls)

The demo never calls a paid or authenticated endpoint:

- **No `--ai`.** The demo never calls a model. (`explain --ai` and `fix` are
  free and unmetered with your own API key or a local model; only the
  optional Hosted AI uses credits.)
- **Upgrade signal stays local.** After an upgrade, `reportUpgradeSignal`
  makes a best-effort POST to `$UPSHIFT_API_URL/api/confidence/signal`
  (default `https://upshiftai.dev`). The tape and `rehearse.sh` set
  `UPSHIFT_API_URL=http://127.0.0.1:9`, a closed port, so the POST fails
  silently and nothing leaves the machine.
- **No audit log or org credits.** `UPSHIFT_AUDIT_URL`,
  `UPSHIFT_API_TOKEN` and `UPSHIFT_CREDITS_ENDPOINT` are cleared.
- **The npm registry is the only network dependency.** The hidden setup runs
  `npm cache add chalk@5.3.0` and sets `npm_config_prefer_offline=true`, so
  the recorded upgrade installs from the local cache. `explain` still runs
  `npm view`, which needs the registry.

`--dry-run` is the zero-risk rehearsal mode inside the CLI itself: it prints
the plan and writes nothing, not even a backup (since 0.5.8), so
`rollback --list` in the rehearsal shows only the backup from the real
upgrade.

The fixture in the repo is never modified. The tape and `rehearse.sh` both
copy it to a fresh `mktemp -d` directory first; `fixture/.gitignore` ignores
`node_modules/` and `.upshift/` in case you run it in place.

## Known quirks to keep in mind when recording

- **Always pass `--to`.** `upshift upgrade chalk` with no `--to` runs
  `npm install chalk`, and npm keeps the existing `^4.1.2` range, so nothing
  is upgraded and the tests pass. Pinning `--to 5.3.0` produces
  `npm install chalk@5.3.0`, which is what the demo needs.
- **`Current:` shows the range.** `explain` prints `Current: ^4.1.2` (the
  spec from `package.json`), not the resolved version.
- **Popularity line.** `explain --risk` adds a weekly-downloads reason from
  `api.npmjs.org`. If that host is blocked it reports
  `Low popularity (0 weekly downloads)`, so the demo uses plain `explain`
  rather than `--risk`.
- **Dry-run tip.** On a major bump, `--dry-run` prints a tip that suggests
  `upshift explain`, `upshift migrate <pkg> --list` and links the migration
  guides on GitHub.

## Changing the demo

- Keep it near 20s: each visible step is `Type`, `Enter`, `Wait` (for the
  prompt to come back), then a short `Sleep` so viewers can read.
- If you change a command in the tape, change it in `rehearse.sh` too and
  rerun it. The script fails loudly if the CLI's output or exit codes change.
