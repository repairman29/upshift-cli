# Upshift

[![npm version](https://img.shields.io/npm/v/upshift-cli.svg)](https://www.npmjs.com/package/upshift-cli)
[![CI](https://github.com/repairman29/upshift-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/repairman29/upshift-cli/actions/workflows/ci.yml)
[![Node.js >=20.17](https://img.shields.io/node/v/upshift-cli.svg)](https://www.npmjs.com/package/upshift-cli)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

**Test-gated dependency upgrades with byte-exact lockfile and peer-conflict rollback (`upshift upgrade --isolate`), cold-clone monorepo and Yarn Berry scanning, and optional BYOK or local AI migration help.**

Version-bump bots and interactive bump tools update `package.json`, then leave the breakage on your desk: peer-dependency conflicts, red test suites, and half-mutated lockfiles. Upshift sits right where upgrades actually fail:

1. **Test-gated single and isolated batch upgrades:** `upshift upgrade --all-minor --isolate` installs and tests one package at a time, keeps the upgrades whose tests pass, and reverts failing or peer-conflicting packages byte for byte (including deleting lockfiles created during a failed install). If no real test script ran, the outcome is reported as `unverified`, never as `passed`.
2. **Cold-clone monorepo and Yarn 2+ (Berry) scanning:** `scan`, `debt`, `plan`, `suggest`, and `pr-description` resolve installed versions directly from `package-lock.json`, `pnpm-lock.yaml` (including `catalog:`), `yarn.lock` (Classic and Berry), and `bun.lock` without needing `node_modules` first.
3. **Optional BYOK and local AI (100% free, Apache-2.0, zero SaaS lock-in):** `explain --ai`, `fix`, and `audit --ai` work directly with your own `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or a local server (`OLLAMA_HOST`, `OPENAI_BASE_URL`). Cloud BYOK sends zero local source code by default.

Built and maintained by [Jeff Adkins](https://github.com/repairman29). Found a bug or rough edge? [Open an issue](https://github.com/repairman29/upshift-cli/issues).

## How Upshift fits alongside Renovate, Dependabot, `taze`, and `npm-check-updates`

Upshift complements existing dependency tools rather than replacing repository-wide bot fleets:

| Tool | What it does well | What Upshift adds |
|---|---|---|
| **Renovate / Dependabot** | Opens automated version-bump PRs across GitHub orgs | Local and CI `--isolate` batch upgrades that drop only the single breaking package instead of failing the whole batch PR, plus `pr-description --from-report` |
| **`taze` / `npm-check-updates`** | Fast interactive manifest range rewriting | Runs your test suite per package, catches npm peer-range violations before tests run, restores `package.json` and lockfiles byte for byte on failure, and distinguishes `passed` from `unverified` |
| **Raw LLM chat** | General migration Q&A | Fetches the package's real release notes between your `from` and `to` versions, runs AST codemods (`ts-morph`) before regex/literal edits in one in-memory buffer, and supports `--rollback-on-fail` |

`npm-check-updates` can also test upgrades one by one (`ncu --doctor`). [benchmarks/RESULTS.md](benchmarks/RESULTS.md) measures the three tools on the same projects from a cold start, including where Upshift is slower or worse.

## Ecosystem support

- **Deepest path (Node.js):** npm, Yarn Classic, Yarn Berry (2+), pnpm, and Bun for `scan`, `plan`, `suggest`, `debt`, `upgrade`, `upgrade --isolate`, `rollback`, `explain`, `fix`, and [migration templates](migrations/README.md).
- **Multi-language scan and basic upgrade adapters:** Python (`requirements.txt`, `poetry`), Ruby (`Gemfile` / Bundler), and Go (`go.mod`) support `scan`, `explain`, and single/batch `upgrade` (`uv.lock` and Rust `Cargo.toml` are currently scan-only).

## Install

> **Requires Node.js 20.17 or newer** (`node --version`). `upshift doctor` checks your local setup.

**Run without installing:**

```bash
npx upshift-cli@latest --help
npx upshift-cli@latest scan
```

**Or install globally** for the `upshift` command:

```bash
npm install -g upshift-cli@latest
upshift --help
upshift doctor
```

The npm package is `upshift-cli` and the binary is `upshift`. Every `upshift <command>` example below also works as `npx upshift-cli@latest <command>`.

### Quickstart

```bash
cd your-project
upshift scan                                   # outdated packages + vulnerabilities
upshift radar                                  # local 0-100 dependency health score (A-F)
upshift plan                                   # safest-first upgrade order (patch -> minor -> major)
upshift upgrade react --dry-run                # preview command, backup files, and peer checks
upshift upgrade --all-minor --isolate --yes    # test each minor/patch bump on its own; revert failures
```

### Build from source (development)

Developing and running the test suite requires **Node.js 22.18+**:

```bash
git clone https://github.com/repairman29/upshift-cli.git
cd upshift-cli
npm ci
npm run build
node dist/cli.js --help
```

## Usage

### Scan, Health Score, and Explain

```bash
upshift scan                                   # outdated dependencies + vulnerabilities
upshift scan --json                            # machine-readable JSON output
upshift scan --licenses                        # include license per direct dependency
upshift scan --exclude "@types/*"              # skip matching packages or globs
upshift radar                                  # local 0-100 dependency health score
upshift radar --json                           # JSON health score for CI

upshift explain react --risk                   # low/medium/high risk score
upshift explain react --changelog              # fetch release notes from GitHub
upshift explain react --ai                     # BYOK / local AI breaking-change summary
upshift explain react --ai --provider anthropic --model claude-sonnet-4-5
```

### Upgrade, Fix, and Rollback

```bash
upshift upgrade react                          # single upgrade with tests + auto-rollback
upshift upgrade react --to 19.0.0              # pin exact target version
upshift upgrade react --ignore-scripts         # pass --ignore-scripts to package manager
upshift upgrade --all-minor --dry-run          # preview minor/patch batch plan
upshift upgrade --all-minor --isolate --yes --report upshift-report.json

upshift fix react --dry-run                    # preview unified diff grounded in release notes
upshift fix react --verify --rollback-on-fail -y
                                               # capture test errors, apply fixes, restore bytes if tests still fail
upshift fix react --provider ollama --model qwen2.5-coder

upshift rollback                               # restore manifest + lockfile from .upshift/backups
upshift rollback --list                        # list available backups
```

### Suggest, Plan, and Migrate

```bash
upshift suggest                                # top low-risk upgrade candidates
upshift suggest --limit 10 --json
upshift plan                                   # ordered upgrade steps (patch -> minor -> major)
upshift plan --mode minor --exclude eslint,typescript
upshift migrate --list                         # list templates labeled [codemod] or [guide]
upshift migrate react --dry-run                # preview AST/literal migration template
```

### Monorepos, Reports, and CI Helpers

```bash
upshift workspaces                             # aggregate outdated deps + conflicts across workspaces
upshift workspaces --score                     # per-workspace and fleet-average health grades
upshift interactive                            # interactive package picker
upshift pr-description --from-report upshift-report.json
upshift notify --slack https://hooks.slack.com/services/...
```

### All commands

Run `upshift <command> --help` for full option details. `src/docs.test.ts` checks this table against the live CLI command tree on every test run.

| Command | What it does |
|---|---|
| `upshift scan` | Scan dependencies for updates and vulnerabilities |
| `upshift explain <package>` | Explain version delta, codebase usage, risk, changelog, or `--ai` analysis |
| `upshift fix <package>` | Evidence-grounded BYOK/local AI code fixes with `--dry-run` and `--rollback-on-fail` |
| `upshift upgrade [package]` | Test-gated single or batch upgrade (`--isolate`, `--ignore-scripts`, `--report`) |
| `upshift rollback` | Restore manifests and lockfiles from `.upshift/backups` |
| `upshift audit` | npm security audit with optional `--ai` remediation plan and `--fix` |
| `upshift suggest` | Ranked low-risk upgrade candidates |
| `upshift plan` | Safest-first multi-step upgrade plan (`patch -> minor -> major`) |
| `upshift radar` | Compute local 0-100 dependency health score (grade A-F) |
| `upshift sbom` | Export CycloneDX 1.4 or SPDX 2.3 Software Bill of Materials for direct dependencies (installed or locked versions) |
| `upshift badge` | Generate shields.io URL, Markdown, or standalone SVG health badge |
| `upshift license` | Check direct production dependency licenses against allow/deny policies (SPDX `AND`/`OR` expressions supported) |
| `upshift debt` | Estimate upgrade effort and engineering cost across outdated packages |
| `upshift changelog <package>` | Fetch GitHub release notes between two versions |
| `upshift compare <package> <versionA> <versionB>` | Compare two package versions (size, downloads, deps, license) |
| `upshift release` | Generate a CHANGELOG entry from conventional git commits |
| `upshift migrate [package]` | List or apply bundled/custom migration templates (`[codemod]` and `[guide]`) |
| `upshift pr-description` | Generate Markdown PR body from pending upgrades or a batch `--report` |
| `upshift schedule` | Generate or install a scheduled GitHub Actions scan workflow |
| `upshift interactive` | Interactive terminal UI for choosing packages to upgrade |
| `upshift workspaces` | Scan monorepo workspaces for outdated dependencies, conflicts, and scores |
| `upshift notify` | Send scan summaries to Slack, Discord, or a generic webhook |
| `upshift init` | Create a `.upshiftrc.json` configuration file |
| `upshift doctor` | Diagnose Node version, package manager, AI configuration, and `.upshiftrc.json` |
| `upshift support` | Show Apache-2.0 license and optional project support links |

## Human-in-the-loop and dirty-tree safety

Code modifications and major upgrades should stay under human review:

- **Preview first:** `upshift fix <pkg> --dry-run` computes AST transforms and regex/literal edits in memory and prints a unified diff without touching disk. `upshift fix <pkg> --rollback-on-fail` snapshots every touched source file before writing and restores original bytes if your test script fails.
- **Dirty-worktree guards:** `upshift fix` and `upshift rollback` check for uncommitted git changes (or files modified after a backup was taken) and warn or refuse in non-interactive shells unless `--yes` or `--force` is passed.
- **Automatic `.upshift/.gitignore`:** When Upshift creates `.upshift/backups`, it writes `.upshift/.gitignore` (`*`) inside `.upshift/` automatically so backups never pollute `git status` and never require editing your root `.gitignore`.
- **Approval policies:** Major version upgrades prompt interactively unless `-y` is passed. In `.upshiftrc.json`, configure `approval.mode` (`"prompt"`, `"none"`, or `"webhook"`), `approval.requireFor` (`["major"]` or `["all"]`), and `upgradePolicy.blockRisk` (`["high"]`).

## Unattended upgrades (CI / scheduled)

For a weekly job that lands passing minor/patch upgrades and holds back broken ones:

```bash
upshift upgrade --all-minor --isolate --yes --report upshift-report.json
upshift pr-description --from-report upshift-report.json --output pr-body.md
```

- `--isolate` installs and tests **one package at a time** (npm, yarn, pnpm, bun) and reverts only the packages whose install, peer check, or tests fail. Without `--isolate`, a test failure rolls back the entire batch.
- **Packages that only work together are one unit in `--isolate`.** When the `peerDependencies` of two packages each need the other's new version (`react` and `react-dom`), or they belong to a family released in step (`react`, `react-dom`, `react-test-renderer` and their `@types`; `vue` and its compiler; `prisma` and `@prisma/client`; `next` and `eslint-config-next`), Upshift installs them with one command, tests them once, and keeps or reverts all of them. The plan and `--dry-run` list these units. If only one side needs the other, both stay separate and the needed one goes first.
- **Peer conflicts are reverted even when the install exits `0`.** pnpm only warns about them, and npm installs a second copy inside a workspace package. Upshift compares peer ranges in `package-lock.json` and `pnpm-lock.yaml` before and after each upgrade, and honours pnpm's `peerDependencyRules`. Yarn and Bun are not covered: there, only your tests catch a peer mismatch that the install accepts.
- Upgrades preserve how each dependency is declared: exact pins stay exact, `~` stays `~`, and `devDependencies` stay in `devDependencies`.
- `--report <file>` writes JSON (`schemaVersion: 1`) with `planned`, `upgraded`, `failed` (with `stage`: `"install" | "peer" | "test" | "skipped"` and `reason`), `tests`, `verification` (`"passed" | "failed" | "unverified" | null`), and `rolledBack`. A package upgraded as part of a unit has a `group` with the names of all its members.
- **Exit codes:** `0` when every planned upgrade landed, nothing was outdated, or all candidates were excluded. `1` when any upgrade failed, tests failed, confirmation was refused in non-TTY without `--yes`, or the outdated check itself failed. With `--isolate`, exit `1` still leaves passing upgrades applied on disk so your workflow can open a PR from the report.

### Weekly upgrade PR with GitHub Actions

Keep pinned compilers and linters in `.upshiftrc.json` (see [Excluding packages](#excluding-packages)):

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

**pnpm:** Add `pnpm/action-setup@v4` before `setup-node`, set `cache: pnpm`, run `pnpm install --frozen-lockfile`, and commit `pnpm-lock.yaml`.

**Yarn 2+ (Berry):** Run `corepack enable` before `setup-node`, set `cache: yarn`, run `yarn install --immutable`, and commit `yarn.lock`.

**Monorepos:** Run one step per workspace with `--cwd packages/<name>`, or use a job matrix. At the workspace root, batch `upgrade` only upgrades the root's own dependencies. A `.upshiftrc.json` at the workspace root applies automatically to any workspace package without its own config file.

## Excluding packages

Leave specific packages or scopes out of `scan`, `plan`, `suggest`, `debt`, `pr-description`, and batch `upgrade`:

```bash
upshift upgrade --all-minor --exclude typescript --exclude "@typescript-eslint/*"
upshift scan --exclude eslint,typescript
upshift plan --exclude "*eslint*"
upshift suggest --exclude "@types/*"
upshift debt --exclude typescript
```

```json
{
  "exclude": ["typescript", "eslint", "@typescript-eslint/*"],
  "ignore": ["@types/*"],
  "scan": { "exclude": ["legacy-sdk"] }
}
```

- **Patterns:** Exact package names or globs (`*` matches across `/`; `?` matches a single character; bare scopes like `@types` or `@types/` match `@types/*`). Negation (`!eslint`) is not supported and prints a warning.
- **`exclude` and `ignore` are aliases:** Both apply to `scan`, `plan`, `suggest`, `debt`, `pr-description`, and batch `upgrade`. `scan.exclude` applies to `scan` only.
- **Reported transparently:** Excluded packages appear under `excluded` in `--json` output and `--report` files whenever at least one package was skipped.

## Fresh clones, lockfiles, and monorepos

`scan`, `debt`, `plan`, `suggest`, and batch `upgrade` work on fresh checkouts before `node_modules` exists by reading locked versions from `package-lock.json`, `pnpm-lock.yaml` (including `catalog:`), `yarn.lock` (v1 and Berry), or `bun.lock`, marking resolved entries with `currentSource: "lockfile"`.

- **npm devDependencies:** `npm outdated` leaves out devDependencies that are not installed. Upshift asks npm about those separately, with the project's own `.npmrc`, so a fresh clone and an `--omit=dev` install report the same packages as after `npm ci`.
- **Yarn 2+ (Berry):** Because Yarn Berry has no `yarn outdated`, Upshift compares declared ranges against `npmRegistryServer` from `.yarnrc.yml` (default `registry.npmjs.org`) and resolves current versions from `yarn.lock`.
- **npm workspaces:** Before `npm install`, `npm outdated` returns `{}`. Upshift detects uninstalled workspaces, queries your configured registry (`npm_config_registry` or `.npmrc`), fills current versions from the root `package-lock.json`, and skips linked sibling workspace packages.
- **Loud failures on broken manifests:** Invalid `package.json` (`INVALID_PACKAGE_JSON`), invalid `pnpm-workspace.yaml` (`INVALID_MONOREPO_CONFIG`), and unreachable registries (`OUTDATED_FAILED`) exit `1` rather than pretending dependencies are up to date.

## When the vulnerability audit fails

`scan`, `radar`, `badge`, `audit`, `plan`, `suggest`, `pr-description`, `notify` and `workspaces --score` read vulnerabilities from `npm audit`, `pnpm audit` or `yarn audit` (v1), and `scan` reads `cargo audit` for Rust projects. If that audit errors, times out, or prints something that is not an audit report, the result is **unknown**, never zero:

- **`scan --json`** sets `"vulnerabilities": null`, `"auditStatus": "unknown"` and `"auditError": { "code", "message" }`. A finished audit has `"auditStatus": "ok"`. The outdated list is still complete, and the exit code stays `0`. Rust projects get the same two fields, and `"cargoAudit": null` instead of an empty report.
- **`radar`** gives no score: `"score": null`, `"grade": "unknown"`. It exits `1`, except for `AUDIT_UNSUPPORTED`. `badge` turns grey and reads `unknown`, and `workspaces --score` leaves that workspace out of the average.
- **`audit`** exits `1` with the error.
- **`plan` and `suggest`** keep working, stop calling a step safe, and add the same `auditStatus` and `auditError` fields to `--json`.
- **The GitHub Action** fails the job unless `fail-on: none`, because a gate that could not look must not pass. For `AUDIT_UNSUPPORTED`, and for Python, Ruby, Go and Rust projects, it only warns.

| `auditError.code` | Meaning |
|---|---|
| `AUDIT_FAILED` | The package manager or registry reported an error (no lockfile, no audit endpoint, `5xx`), or the process crashed |
| `AUDIT_TIMEOUT` | No result within `UPSHIFT_AUDIT_TIMEOUT_MS` (default `300000`) |
| `AUDIT_INVALID_OUTPUT` | Empty output, output that is not JSON, or JSON that is not an audit report |
| `AUDIT_OFFLINE` | npm's `offline` setting is on: npm then skips the audit but prints an all-zero report |
| `AUDIT_NOT_INSTALLED` | Rust only: `cargo audit` is not installed (`cargo install cargo-audit --locked` adds it) |
| `AUDIT_UNSUPPORTED` | Upshift cannot read this package manager's audit yet (Bun, Yarn 2+) |

## `upshift plan --json` output

`upshift plan --json` writes a single JSON document to stdout:

```json
{
  "packageManager": "npm",
  "mode": "all",
  "steps": [
    {
      "order": 1,
      "name": "ms",
      "current": "2.1.2",
      "target": "2.1.3",
      "upgradeType": "patch",
      "risk": "low",
      "reason": "Safe to upgrade"
    }
  ],
  "excluded": [{ "name": "eslint", "pattern": "eslint" }]
}
```

- **Ordering:** Steps sort safest-first by bump tier (`patch` -> `minor` -> `major`), then by risk (`low` -> `medium` -> `high`), breaking ties by declaration order in `package.json` (`dependencies`, then `devDependencies`).
- **One audit per run:** Risk checks in `plan` and `suggest` reuse the audit from the scan instead of running another one.
- **Empty plan:** `{ "steps": [], "message": "No outdated packages" }` (plus `excluded` when applicable).
- **Failure:** Exit code `1` with error details on stderr and nothing on stdout.

## Network timeouts and retries

Every registry and webhook request uses bounded timeouts (`UPSHIFT_HTTP_TIMEOUT_MS`, default `10000`) and bounded GET retries (`UPSHIFT_HTTP_RETRIES`, default `2`, max `5`) on HTTP `429`/`502`/`503`/`504` and transient socket errors. Timeouts and `POST` requests are never retried. The package manager's own audit is stopped after `UPSHIFT_AUDIT_TIMEOUT_MS` (default `300000`). Approval webhooks (`approval.mode: "webhook"`) wait up to 60 seconds and fail closed if unanswered.

## Replay lab: 50 breaking upgrades, measured

`npm run bench:replay` runs the built CLI and real npm through 50 upgrade cases against a loopback stub registry offline. Results for 0.7.0:

| Measure | Result |
|---|---|
| Project files restored byte for byte after a failed upgrade | 38/38 (100%) |
| Installed package versions restored after a failed upgrade | 37/38 (97%) |
| Upgrades with no real test run reported as `unverified` | 6/6 (100%) |
| Breaking changes fixed by a bundled template (no AI) | 8/24 (33%) |
| Safe upgrades kept | 4/4 (100%) |

What these numbers mean and what they do not cover:

- **Stub packages, real npm:** Each fixture reproduces the shape of a real breaking change (such as `ReactDOM.render` removal in React 19) against a local HTTP registry.
- **npm only:** Yarn, pnpm, and Bun rollbacks are covered in unit tests, not in this 50-case harness.
- **Bundled templates only:** The 8/24 fix rate measures deterministic [migration templates](migrations/README.md) without AI, not `upshift fix`.
- **One unlocked version drift:** The single 37/38 case intentionally has no lockfile; manifest bytes are restored identically, while npm resolves the newest in-range version on reinstall. Always commit a lockfile.

Full per-case results live in [tests/replay-lab/SCORECARD.md](tests/replay-lab/SCORECARD.md) and [tests/replay-lab/SCORECARD.json](tests/replay-lab/SCORECARD.json).

## AI configuration (BYOK and local models only)

Upshift has no hosted AI billing, credits, or accounts. `upshift explain --ai`, `upshift fix`, and `upshift audit --ai` talk directly to the provider or local model you configure:

- **OpenAI:** `export OPENAI_API_KEY=...` (optional `OPENAI_MODEL`, default `gpt-4.1-mini`).
- **Anthropic:** `export ANTHROPIC_API_KEY=...` (optional `ANTHROPIC_MODEL`, default `claude-sonnet-4-5`).
- **Google Gemini:** `export GEMINI_API_KEY=...` (optional `GEMINI_MODEL`, default `gemini-2.5-flash`).
- **Ollama (local):** `export OLLAMA_HOST=http://127.0.0.1:11434` (optional `OLLAMA_MODEL`, default `llama3.2`).
- **LM Studio / vLLM / llama.cpp / OpenAI-compatible:** `export OPENAI_BASE_URL=http://127.0.0.1:1234/v1` (set `OPENAI_MODEL` or `UPSHIFT_LOCAL_MODEL`; if omitted on localhost, Upshift queries `/v1/models` automatically).
- **Selecting among multiple keys:** Set `UPSHIFT_AI_PROVIDER` (`openai | anthropic | gemini | ollama | custom`) or pass `--provider <name> --model <id>` on `explain`, `fix`, or `audit`.

## Privacy & Telemetry (Off by Default)

- **Telemetry is OFF by default (`false`).** Default runs of `upshift scan`, `upshift upgrade`, `upshift suggest`, `upshift compare`, and `upshift doctor` make zero telemetry or confidence-server calls.
- **Strict opt-in:** Outcome signals and confidence queries run only if you explicitly set **both** `UPSHIFT_TELEMETRY=1` (or `"telemetry": true` in `.upshiftrc.json`) **and** `UPSHIFT_API_URL`, and are still suppressed automatically whenever `CI`, `DO_NOT_TRACK`, or `UPSHIFT_NO_TELEMETRY` is set, whenever `package.json` has `"private": true`, or for `@scope/*` packages when a custom registry is configured.
- **Source-code privacy:** Cloud BYOK AI calls send package names, versions, public release notes, and (when `--error-file` or `--verify` is passed) redacted compiler/test errors. Your local source code is never sent to cloud AI providers unless you explicitly pass `--send-code` on `upshift fix`.

See [docs/PRIVACY_AND_TELEMETRY.md](docs/PRIVACY_AND_TELEMETRY.md) for the complete network table.

## GitHub Action

Run automated dependency scans and A-F health scoring on pull requests:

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

## Support

Upshift is 100% free and open-source under the [Apache-2.0 License](LICENSE). Paying unlocks nothing: there are no feature gates, credit meters, hosted tiers, or runtime nags.

If Upshift saved you an afternoon untangling a bad upgrade:

- Star or share the repository: [github.com/repairman29/upshift-cli](https://github.com/repairman29/upshift-cli)
- Contribute a bug report or framework migration template: [CONTRIBUTING.md](CONTRIBUTING.md)
- Run `upshift support` anytime for project info (optional sponsor links will be posted here once active; see [.github/FUNDING.yml](.github/FUNDING.yml)).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). New framework migration templates are especially welcome; see [migrations/README.md](migrations/README.md) for the schema.

## License

[Apache-2.0](LICENSE) © Jeff Adkins
