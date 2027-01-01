# Upshift

[![npm version](https://img.shields.io/npm/v/upshift-cli.svg)](https://www.npmjs.com/package/upshift-cli)
[![CI](https://github.com/repairman29/upshift-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/repairman29/upshift-cli/actions/workflows/ci.yml)
[![Node.js >=20.17](https://img.shields.io/node/v/upshift-cli.svg)](https://www.npmjs.com/package/upshift-cli)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

**AI-powered dependency upgrades.** Stop reading changelogs. Let AI fix what breaks.

Version-bump PRs (from Dependabot, Renovate, or manual bumps) leave the hard work on you: breaking changes, failed tests, and risky rollbacks. Upshift is the **after-the-bump layer**: it **explains** what changed, **suggests code fixes**, runs **your tests**, and **rolls back** automatically when a test fails (rollback needs a test script; if you don't have one, the upgrade is reported as `unverified`, never as passed).

> **Dependabot hands you the chore list. Upshift helps you actually finish it.**

Built by one person (hi, I'm [Jeff](https://github.com/repairman29)). If something's wrong, [open an issue](https://github.com/repairman29/upshift-cli/issues) and I'll see it.

## Guardrails first (not another autonomous coding agent)

Upshift is built for **review and safety**: run your existing test command, restore `package.json` + lockfile on failure, use `upshift fix --dry-run` before applying AI edits, and configure **human-in-the-loop** (prompts, or webhook approval) via `.upshiftrc.json`. Optional **confidence** hints and **opt-in** local outcome logging help you learn what breaks over time.

## Hero stack (where we go deepest)

- **Best-in-class path:** **npm, yarn, pnpm** on **Node**, especially **React / Next.js** upgrades, `explain`, `fix`, and [migration templates](migrations/README.md).
- **Scan breadth:** **Python** (pip/poetry), **Ruby** (bundler), **Go** (modules) for `upshift scan`, reports, and Radar. Treat **AI fix / migrate** as **Node-first** unless noted otherwise.

## Dependabot / Renovate and Upshift

| They do | Upshift adds |
|--------|----------------|
| Open PRs with version bumps | **Plain-English** breaking-change analysis + optional **AI** deep dive |
| You read changelogs | **`explain`** + **`fix`** suggest concrete code changes |
| You handle test failures | **`upgrade`** runs **your** tests and **auto-rollback** |

Upshift **complements** bots you already use; it does not replace org-wide PR automation.

## Install

> **Requires Node.js 20.17 or newer** (`node --version`). `upshift doctor` checks this for you.

**Try it with no install** (always runs the latest release):

```bash
npx upshift-cli@latest --help
npx upshift-cli@latest scan            # run in your project directory
```

**Or install globally** to get the `upshift` command:

```bash
npm install -g upshift-cli@latest
upshift --help
upshift doctor                         # check Node version, config, and API access
```

The npm package is `upshift-cli`; the command it installs is `upshift`. Every `upshift …` example below also works as `npx upshift-cli@latest …`.

### Quickstart

```bash
cd your-project
npx upshift-cli@latest scan                    # what's outdated or vulnerable
npx upshift-cli@latest explain react --risk    # what changes if you upgrade
npx upshift-cli@latest upgrade react --dry-run # preview, then drop --dry-run to apply (tests + auto-rollback)
```

### From source (dev)

Building from source needs **Node.js 22.18+** (for the build and test tooling).

```bash
git clone https://github.com/repairman29/upshift-cli.git
cd upshift-cli
npm install
npm run build
node dist/cli.js --help
```

## Usage

### Scan & Explain
```bash
upshift scan                          # See all outdated packages
upshift scan --json                   # Machine-readable output
upshift scan --licenses               # Include license per direct dep (npm)
upshift scan --report report.json     # Write JSON for Radar (central dashboard)
upshift scan --exclude "@types/*"     # Leave packages out (see "Excluding packages")
upshift radar                         # Open Radar in browser

upshift explain react --ai            # AI explains breaking changes
upshift explain react --from 18 --to 19
upshift explain react --risk          # low/medium/high risk score
upshift explain react --changelog     # Fetch changelog from GitHub
```

### Upgrade & Fix
```bash
upshift upgrade react                 # Upgrade with tests + auto-rollback
upshift upgrade react --to 19.0.0
upshift upgrade react -y              # Skip approval prompt (e.g. CI)
upshift upgrade --all                 # Batch upgrade all packages
upshift upgrade --all-minor           # Only minor/patch updates
upshift upgrade --all-minor --dry-run # Preview the batch plan
upshift upgrade --all-minor --isolate # Test each package on its own; keep the ones that pass
upshift upgrade --all-minor --exclude typescript --exclude "@typescript-eslint/*"

upshift fix react                     # AI generates code fixes
upshift fix react --dry-run           # Preview changes without applying

upshift rollback                      # Restore previous state
upshift rollback --list               # See available backups
```

### Suggest & Plan
```bash
upshift suggest                      # Recommended upgrades (low risk, high value)
upshift suggest --limit 10           # Top 10 suggestions
upshift suggest --exclude typescript # Suggestions without these packages
upshift plan                         # Multi-step upgrade order (dependency + risk)
upshift plan --mode minor            # Only minor/patch upgrades
upshift plan --exclude eslint,typescript  # Plan without these packages
upshift migrate react --list         # List migration templates for react
upshift migrate react --dry-run      # Preview template application
upshift migrate next                 # Apply Next.js 13→14 template
upshift migrate vue --list           # List Vue templates
```

### Interactive & Monorepo
```bash
upshift interactive                   # TUI for selecting packages
upshift workspaces                    # Scan monorepo workspaces
```

### Notifications
```bash
upshift notify --slack https://...    # Send report to Slack
upshift notify --discord https://...  # Send report to Discord
```

### All commands

Run `upshift <command> --help` for every flag. This list is checked against the CLI in tests, so it can't drift.

| Command | What it does |
|---|---|
| `upshift scan` | Scan dependencies for updates and vulnerabilities |
| `upshift explain <package>` | Explain breaking changes for a dependency |
| `upshift fix <package>` | AI-powered code fixes for breaking changes (free with BYOK / local model) |
| `upshift upgrade [package]` | Upgrade one package or a batch, with tests + auto-rollback |
| `upshift rollback` | Restore a previous state after an upgrade |
| `upshift audit` | Security audit, optional AI remediation (`--ai`) and `--fix` |
| `upshift suggest` | Low-risk, high-value upgrade suggestions |
| `upshift plan` | Ordered multi-step upgrade plan |
| `upshift migrate [package]` | Apply a migration template (e.g. React 18→19) |
| `upshift radar` | Dependency health dashboard |
| `upshift sbom` | Export a CycloneDX SBOM |
| `upshift badge` | Generate a dependency health badge |
| `upshift license` | License compliance scan |
| `upshift debt` | Estimate upgrade debt |
| `upshift changelog <package>` | Release notes between two versions |
| `upshift compare <package> <versionA> <versionB>` | Compare two versions of a package |
| `upshift release` | Generate a CHANGELOG entry from git commits |
| `upshift pr-description` | PR description for pending dependency upgrades |
| `upshift schedule` | Generate scheduled dependency-scan workflows |
| `upshift interactive` | TUI for selecting packages to upgrade |
| `upshift workspaces` | Scan monorepo workspaces |
| `upshift notify` | Send scan results to Slack, Discord, or a webhook |
| `upshift init` | Create a `.upshiftrc.json` config file |
| `upshift doctor` | Diagnose your environment (Node version, config, API) |
| `upshift credits` | Show or manage optional Hosted AI credits |
| `upshift buy-credits` | Buy optional Hosted AI credit packs |
| `upshift subscribe` | Start a Pro or Team subscription (optional Hosted AI) |
| `upshift status` | Show optional Hosted AI subscription tier and credit balance |

## Human-in-the-loop (oversight)

Self-healing via **LLM-generated code fixes** should be reviewed, not applied blindly. Use `upshift fix --dry-run` to preview changes, then review before applying. For automated pipelines, use approval gates:

- **Single upgrade:** By default, major version upgrades prompt `Upgrade X from A to B (major)? [y/N]` when run interactively. Use `-y` to skip (e.g. CI).
- **Config:** Create `.upshiftrc.json` with `upshift init`. Set `approval.mode` to `"prompt"` (default), `"none"`, or `"webhook"` (POST proposed upgrade to `approval.webhookUrl`; 200 = approve). Set `approval.requireFor` to `["major"]` (default) or `["all"]`. Set `upgradePolicy: { blockRisk: ["high"] }` to block high-risk upgrades (use `-y` to override). Set `autoConfirm: true` to skip all prompts.
- **Batch:** `upshift upgrade --all` (or `--all-minor`) asks for confirmation before applying; use `-y` to skip. Without a terminal (CI) and without `-y`, it refuses and exits 1 instead of doing nothing.

## Unattended upgrades (CI / scheduled)

For a weekly job that should land what it safely can:

```bash
upshift upgrade --all-minor --isolate --yes --report upshift-report.json
upshift pr-description --from-report upshift-report.json --output pr-body.md
```

- `--isolate` installs and tests **one package at a time** and reverts only the ones whose install or tests fail, so one breaking upgrade doesn't block the rest. Without it, a test failure rolls back the whole batch. (npm, yarn, pnpm; Python/Ruby/Go batches test once at the end.)
- Upgrades keep how each dependency is declared: exact pins stay exact, `~` stays `~`, devDependencies stay devDependencies.
- `--all-minor` upgrades exact pins within their major, and still applies in-range minor/patch updates to packages whose latest is a new major.
- `--report <file>` writes JSON (`schemaVersion: 1`) with `planned`, `upgraded`, `failed` (each with `stage` and `reason`), `tests`, `verification` and `rolledBack`. `verification` is `passed` or `failed` only when a real test run happened; upgrades nobody tested are `unverified`.
- Pinned tooling (linters, compilers) stays put with an `exclude` list in `.upshiftrc.json`. No flags or post-processing are needed in the workflow; see [Excluding packages](#excluding-packages).
- **Exit codes:** `0` when every planned upgrade landed, there was nothing to do, or every candidate was excluded. `1` when any upgrade failed, tests failed, the run was refused, or the outdated check itself failed (for example a registry auth error). A broken check is never reported as "up to date". With `--isolate`, a `1` can still leave passing upgrades applied. Commit them and read the report.

### Weekly upgrade PR with GitHub Actions

Every Monday, this workflow applies minor/patch upgrades one at a time, keeps the ones whose tests pass and opens a PR for a human to review. Keep linters and compilers in `.upshiftrc.json` so the workflow needs no extra flags:

```json
{ "exclude": ["eslint", "@typescript-eslint/*", "typescript"] }
```

```yaml
# .github/workflows/upshift-weekly.yml
name: Weekly dependency upgrades
on:
  schedule:
    - cron: "17 6 * * 1" # Mondays 06:17 UTC
  workflow_dispatch:
permissions:
  contents: write
  pull-requests: write
jobs:
  upgrade:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
          cache: npm
      - run: npm ci
      - run: npm install -g upshift-cli@latest

      # Exit 1 with a report: some upgrades failed, and the ones that passed are kept (open the PR).
      # Exit 1 without a report: the run itself failed (e.g. registry auth). Fail the job.
      - name: Upgrade (minor/patch, tested one by one)
        run: upshift upgrade --all-minor --isolate --yes --report upshift-report.json || test -f upshift-report.json

      - run: upshift pr-description --from-report upshift-report.json --output pr-body.md

      - uses: peter-evans/create-pull-request@v7
        with:
          branch: upshift/weekly
          title: "chore(deps): weekly minor/patch upgrades"
          commit-message: "chore(deps): weekly minor/patch upgrades (upshift)"
          body-path: pr-body.md
          add-paths: |
            package.json
            package-lock.json
```

The PR body lists what was upgraded, what failed and why (install or test stage), and what was excluded. `create-pull-request` opens nothing when the run changed no files.

**pnpm.** Add `- uses: pnpm/action-setup@v4` before `setup-node`, set `cache: pnpm`, install with `pnpm install --frozen-lockfile`, and commit `pnpm-lock.yaml`.

**Yarn 2+ (Berry).** Run `corepack enable` before `setup-node`, set `cache: yarn`, install with `yarn install --immutable`, and commit `yarn.lock`. Upshift finds Yarn 2+ updates through the registry (`npmRegistryServer` in `.yarnrc.yml`), because Yarn 2+ has no `yarn outdated`.

**Monorepos.** Add one job step per workspace with `--cwd packages/<name>`, or use a matrix. A `.upshiftrc.json` at the workspace root applies to every package that has no config file of its own.

**Scan only.** For a scheduled report without upgrades, `upshift schedule install` writes a scan workflow to `.github/workflows/upshift.yml`. The [GitHub Action](#github-action) scans pull requests.

## Excluding packages

Keep packages out of `scan`, `plan`, `suggest`, `debt` and batch `upgrade` (`--all`, `--all-minor`, `--all-patch`), from the command line or once in `.upshiftrc.json`:

```bash
upshift upgrade --all-minor --exclude typescript --exclude "@typescript-eslint/*"
upshift scan --exclude eslint,typescript      # comma-separated works too
upshift plan --exclude "*eslint*"
upshift suggest --exclude "@types/*"
upshift debt --exclude typescript             # debt for what you actually plan to upgrade
```

```json
{
  "exclude": ["typescript", "eslint", "@typescript-eslint/*"],
  "ignore": ["@types/*"],
  "scan": { "exclude": ["legacy-sdk"] }
}
```

- **Patterns:** an exact package name, or a glob. `*` matches any run of characters, including `/`, so `@typescript-eslint/*`, `@types/*` and `*eslint*` all work. `*` also matches nothing, so `eslint*` covers `eslint` itself. `?` matches exactly one character. A bare scope (`@types` or `@types/`) means every package in it. Quote globs in the shell.
- **Exact means exact:** `react` does not exclude `react-dom`; use `react*`. Matching is case-sensitive, like npm package names. Negation (`!eslint`) is not supported. Such a pattern matches nothing, and Upshift warns about it.
- **`exclude` and `ignore` are aliases.** Both apply to `scan`, `plan`, `suggest`, `debt`, `pr-description` and batch `upgrade`. `scan.exclude` applies to `scan` only. Patterns from the config file and from `--exclude` are combined.
- **Reported, not hidden:** excluded packages are listed as `Skipped N excluded packages: ...` and appear under `excluded` in `--json` output (`scan`, `plan`, `suggest`, `debt`) and in `--report` files. `pr-description` lists them on stderr, so its stdout is only the PR body. When nothing is excluded, the JSON has no `excluded` key. `debt` totals, cost and breakdown count only the packages that are left.
- **Batch only for `upgrade`:** `upshift upgrade <package> --exclude ...` is refused. Naming a package explicitly upgrades it even if the config excludes it, with a warning.
- **Monorepos:** with `--cwd packages/web` (or when run inside a workspace package), a `.upshiftrc.json` at the workspace root applies, unless the package has its own config file, which then wins.

## Fresh clones, lockfiles and monorepos

`scan`, `debt`, `plan` and batch `upgrade` work without `node_modules` (a fresh CI checkout). The installed version is read from the lockfile: `package-lock.json`, `pnpm-lock.yaml` (including `catalog:` and per-workspace importers), `yarn.lock` (Yarn 1 and Yarn 2+), or `bun.lock`. It falls back to `package.json` when there is no lockfile. Such versions are marked `(from lockfile)` / `currentSource` in JSON. In a workspace package, the lockfile at the workspace root is used.

- **Yarn 2+ (Berry)** has no `yarn outdated`. Upshift compares each declared range with the registry instead, using `npmRegistryServer` from `.yarnrc.yml` if it is set, otherwise registry.npmjs.org. `workspace:`, `portal:`, `patch:` and other non-registry dependencies are skipped. Yarn 2+ vulnerability data is reported as unavailable, not as zero.
- **npm workspaces.** Before `npm install` / `npm ci`, `npm outdated` prints `{}` at the workspace root and in every workspace package. Upshift detects this case: there is no `node_modules` at the root, or the package has no `node_modules/<name>` link. It then compares each declared range with the registry instead, using `npm_config_registry` or `registry=` in `.npmrc` (in the package, the workspace root or your home directory), otherwise registry.npmjs.org. Current versions come from `package-lock.json`. Dependencies that npm links to a sibling workspace (`workspace:`, `file:`, `link:`, or a range the sibling's version satisfies) are never compared with a same-named registry package. If the registry can't be reached, the check fails instead of reporting "up to date".
- **Malformed files fail loudly.** These exit `1` with the file named:
  - an invalid `package.json` (`INVALID_PACKAGE_JSON`), including a broken sibling workspace that makes npm fail;
  - an invalid `pnpm-workspace.yaml` (`INVALID_MONOREPO_CONFIG` from `workspaces`).

  An unreadable lockfile falls back to the versions declared in `package.json`.
- If the outdated check itself fails, `debt` and `pr-description` exit `1` with the reason. They never report "no upgrade debt" for a scan that didn't run.

## `upshift plan --json` output

`upshift plan --json` prints one JSON document on stdout:

```json
{
  "packageManager": "npm",
  "mode": "all",
  "steps": [
    {
      "order": 1,
      "name": "react",
      "current": "18.3.1",
      "target": "19.3.1",
      "upgradeType": "major",
      "risk": "high",
      "reason": "Major or high risk—upgrade first and run tests"
    }
  ],
  "excluded": [{ "name": "eslint", "pattern": "eslint" }]
}
```

| Field | Type | Meaning |
|---|---|---|
| `packageManager` | string | `npm`, `yarn`, `pnpm` or `bun` |
| `mode` | string | `all`, `minor` or `patch`, as passed with `--mode` |
| `steps` | array | Upgrades in the recommended order, always present |
| `steps[].order` | number | 1, 2, 3, … in array order |
| `steps[].name` | string | Package name as declared in `package.json` |
| `steps[].current` | string | Installed version; without `node_modules`, the lockfile version |
| `steps[].target` | string | Latest version on the registry |
| `steps[].upgradeType` | string | `major`, `minor` or `patch` (current → target) |
| `steps[].risk` | string | `low`, `medium` or `high` |
| `steps[].reason` | string | One-line advice for humans; the wording may change, so don't parse it |
| `excluded` | array | Only present when `--exclude` or the config left packages out: `{ name, pattern }` |

- **Order:** steps follow the declaration order in `package.json` (`dependencies`, then `devDependencies`). Packages not declared in that `package.json` come last.
- **`--mode minor` / `--mode patch`** drop steps whose `upgradeType` is above the mode. The document keeps the same shape, possibly with `steps: []`.
- **Nothing outdated** (or the only packages listed are installed ahead of `latest`, e.g. from a `beta` tag)**:** the document is `{ "steps": [], "message": "No outdated packages" }`, plus `excluded` if packages were left out. It has no `packageManager` or `mode`. Read `steps`, which is always there, and treat the other keys as optional.
- **Failure:** exit code `1`, an `Error: ...` message on stderr, and **nothing on stdout**, so `jq` sees no input. Unlike `scan --json` and `debt --json`, plan does not print an `{ "error": … }` document. Check the exit code first.
- **Network:** risk checks look up each package's weekly downloads, bounded by the [timeouts below](#network-timeouts-and-retries). If that lookup fails, the step's risk is computed without it (an unknown count never raises the risk), and the plan still succeeds.

These rules are pinned by `src/commands/json-schema-contract.test.ts`.

## Network timeouts and retries

Every registry and API request has a timeout, so a dead proxy or a black-holed network can't hang a scan in CI.

| Variable | Default | Effect |
|---|---|---|
| `UPSHIFT_HTTP_TIMEOUT_MS` | `10000` | Timeout for each request |
| `UPSHIFT_HTTP_RETRIES` | `2` | Retries for registry lookups (npm, Yarn 2+ registry, PyPI, crates.io, RubyGems). `0` turns retries off; the maximum is `5` |

- **Retried:** `429 Too Many Requests` and `502`/`503`/`504`, plus connection errors (reset, refused, DNS). `Retry-After` is honoured, but no single wait exceeds 5 seconds. The backoff is exponential otherwise.
- **Not retried:** timeouts (one slow registry costs one timeout, not three), other `4xx`/`5xx` statuses, and `POST`s such as uploads, notifications and webhooks.
- **Worst case per lookup** with the defaults is 3 × 10s plus 2 × 5s of waiting. In CI, `UPSHIFT_HTTP_TIMEOUT_MS=5000` keeps scans of large projects snappy.
- **Approval webhooks** (`approval.mode: "webhook"`) get 60 seconds to answer, since a person may be deciding. No answer counts as **not approved**.
- When a registry still fails after the retries, the package is reported as unavailable (for example `Note: skipped 1 package …` for Yarn 2+), and the rest of the scan goes on. If every lookup fails, the command fails instead of reporting "up to date".

## What it does today

- **Upgrade** a dependency and **run tests**; **roll back** on failure (package.json + lockfile)
- **Explain** breaking changes (`explain`, optional `--ai`); **risk** scores and changelogs
- **Fix** with AI-suggested code changes (`fix`, `--dry-run` supported)
- **Scan** outdated / vulnerable packages (npm, Yarn 1 and 2+, pnpm, Bun, including monorepo workspaces and fresh clones without `node_modules`; plus Python, Ruby, Go for scan)
- **Exclude** linters, compilers or whole scopes from scans, plans and batch upgrades (`--exclude` or `.upshiftrc.json`)
- **Weekly upgrade PRs** from GitHub Actions: tested one package at a time, with a JSON report and a ready-made PR description
- **Suggest** / **plan** ordered upgrades; **migration templates** (React, Next, Vue, …)
- **Radar** reports for a **central dependency health** view

## Replay lab: 50 breaking upgrades, measured

`npm run bench:replay` runs the built CLI and real npm through 50 upgrade cases. Packages come from a registry on your own machine, so it needs no network once `npm ci` has run. Results for 0.6.0:

| Measure | Result |
|---|---|
| Project files restored byte for byte after a failed upgrade | 38/38 (100%) |
| Installed package versions restored after a failed upgrade | 37/38 (97%) |
| Upgrades with no real test run reported as `unverified` | 6/6 (100%) |
| Breaking changes fixed by a bundled template (no AI) | 8/24 (33%) |
| Safe upgrades kept | 4/4 (100%) |

What these numbers do and don't say:

- **The packages are stubs.** Each one copies the shape of a documented breaking change (for example `ReactDOM.render` removed in React 19). The real packages were not tested.
- **npm only.** Yarn and pnpm rollbacks are not measured here.
- **The fix rate covers bundled [migration templates](migrations/README.md) only, not `fix` with AI.** 8 of the 24 cases were picked because a template exists for them, so don't read it as the share of real breakages Upshift fixes.
- **The one version that didn't come back** is a project with no lockfile. Its files are restored exactly, but npm then installs the newest version in range. Commit a lockfile.
- Results are judged from file hashes and the test processes that really ran, not from what Upshift prints. `npm run bench:replay -- --self-test` plants six faults and checks that each one is caught.

Every case, its source link and the known gaps are in the [scorecard](tests/replay-lab/SCORECARD.md) ([JSON](tests/replay-lab/SCORECARD.json)).

## AI configuration

`upshift explain --ai`, `upshift fix`, and `upshift audit --ai` are **free and unmetered** with your own API key or a local model — no Upshift account, no credit deductions, and no call limits.

- **OpenAI (BYOK):** set `OPENAI_API_KEY` (optional: `OPENAI_MODEL`, defaults to `gpt-4o-mini`).
- **Anthropic (BYOK):** set `ANTHROPIC_API_KEY` (optional: `ANTHROPIC_MODEL`, defaults to `claude-sonnet-4-5`).
- **Gemini (BYOK):** set `GEMINI_API_KEY` (optional: `GEMINI_MODEL`, defaults to `gemini-2.5-flash`).
- **Local model (Ollama, LM Studio, vLLM, etc.):** point `OPENAI_BASE_URL` at any OpenAI-compatible server (e.g. `OPENAI_BASE_URL=http://127.0.0.1:11434/v1` and `OPENAI_MODEL=qwen2.5-coder`), or set `OLLAMA_HOST=http://127.0.0.1:11434` (optional: `OLLAMA_MODEL`).

**Optional Hosted AI:** If you prefer not to manage provider keys, set `UPSHIFT_API_TOKEN` and `UPSHIFT_AI_URL` to use Upshift's hosted AI backend. Hosted AI usage is metered by hosted credits; credit packs and subscription tiers are listed in **[pricing.json](pricing.json)** (when hosted credits run out, the CLI exits with code 2).

## GitHub Action

Add to your repo for automated scanning on PRs. The action installs the published `upshift-cli` and runs `upshift scan`:

```yaml
# .github/workflows/upshift.yml
name: Upshift Scan
on: [pull_request]
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: repairman29/upshift-cli@main
        with:
          comment-on-pr: "true"
          fail-on: "critical"
```

See [action.yml](action.yml) for all inputs and outputs.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Migration templates are especially welcome — the schema is in [migrations/README.md](migrations/README.md).

## License

[Apache-2.0](LICENSE) © Jeff Adkins
