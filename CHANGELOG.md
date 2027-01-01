# Changelog

All notable changes to `upshift-cli` are listed here. Versions follow [semver](https://semver.org/).

## 0.6.0 (2027-01-01)

Upshift 0.6.0 makes unattended upgrades safe to schedule. It works on fresh CI checkouts, in pnpm and Yarn 2+ monorepos, and with linters and compilers excluded. A broken run never looks green.

### Added

- **Yarn 2+ (Berry) support.** Yarn 2+ has no `yarn outdated`. `scan`, `debt`, `plan`, `pr-description` and batch `upgrade` now find outdated packages by comparing declared ranges with the registry (`npmRegistryServer` from `.yarnrc.yml`, default registry.npmjs.org), with current versions from `yarn.lock`. Batch upgrades install with `yarn add` and keep pins and `yarn.lock` in step. This was verified with Yarn 4.19. Yarn 2+ vulnerability data is reported as unavailable instead of zero. (#63)
- **pnpm and Yarn 2+ monorepos on cold clones.** Each workspace package reads its own importer or ranges from the root lockfile, including pnpm `catalog:` and `workspace:*`, without `node_modules`. (#63)
- **Monorepo-wide exclusions.** A workspace package with no config file of its own uses the workspace root's `.upshiftrc.json` `exclude`/`ignore`. (#63)
- **`debt --exclude`.** `debt` takes `--exclude <pattern>` (repeatable, comma-separated, globs) and honours `.upshiftrc.json` `exclude`/`ignore`, like `plan` and batch `upgrade` (`scan.exclude` stays scan-only). Totals, cost and breakdown count only the remaining packages. `--json` adds `excluded: [{name, pattern}]` when something was excluded, so the schema is otherwise unchanged.
- **`suggest --exclude`.** `suggest` takes `--exclude <pattern>` and honours `.upshiftrc.json` `exclude`/`ignore`; it used to recommend packages the config excluded. `--json` adds `excluded` only when something was excluded.
- **Bare scopes in exclude patterns.** `@types` and `@types/` now mean `@types/*`. Previously they matched nothing.
- **Warning for negated exclude patterns.** `!eslint` is not supported. It matches nothing, and Upshift now says so instead of silently ignoring it.
- **Weekly upgrade workflow.** The README has a GitHub Actions example (npm, pnpm, Yarn 2+, monorepos) built on `upgrade --all-minor --isolate --yes --report` and `pr-description --from-report`. The repo dogfoods it in `.github/workflows/upshift-weekly-upgrade.yml`. (#62)

- **Replay lab.** `npm run bench:replay` (in the repo, not the npm package) replays 50 breaking upgrades offline and writes a JSON and Markdown [scorecard](tests/replay-lab/SCORECARD.md): files restored exactly, untested upgrades reported as `unverified`, and breaks fixed by a bundled template. The packages are stubs and it covers npm only.
- **`verification` in the batch report.** `passed`, `failed`, `unverified`, or `null` when nothing was upgraded or tested.

### Fixes

- **Untested upgrades are `unverified`.** With no test script, an empty one, npm's "no test specified" placeholder or `--skip-tests`, `upgrade` now ends with `Verification: unverified` and the reason. The audit log recorded these as `tests_failed` (Python, Ruby and Go: `success`). The placeholder used to run, fail and roll back every upgrade.
- **Rollback restores files byte for byte.** The reinstall during a rollback could create a lockfile where there was none, or rewrite a version 1 lockfile. `upgrade`, `upgrade --isolate` and `rollback` now put the original files back after it and check them. If the reinstall fails or a file still differs, `upgrade` no longer says it rolled back. `npm-shrinkwrap.json` is backed up too.
- **Security: `pr-description --clipboard` no longer runs shell commands.** The description was passed through `echo "..." | xclip` (`pbcopy` on macOS), so the shell executed everything in backticks: `npm test`, `upshift audit` and the package names. The text now goes to the clipboard tool's stdin, without a shell. Affects 0.5.9; until you upgrade, use `--output <file>`.
- **`pr-description` honours exclusions.** It listed packages that `.upshiftrc.json` `exclude`/`ignore` leaves out of `plan` and batch `upgrade`. It also takes `--exclude <pattern>`. Skipped packages are named on stderr.
- **`pr-description` shows its vulnerability note.** It read fields the scan never returns, so the note never appeared. It now gives the audit's count before the update, without claiming that the update fixes them.
- **Downgrades are not upgrades.** `plan`, `debt`, `pr-description` and `interactive` treated a package installed ahead of the registry's `latest` (e.g. vite 8.5.0-beta.0 with `latest` 8.4.6) as outdated; `plan` called the downgrade "Safe to upgrade". Health scores and badges no longer count one as a major version behind. `scan` still lists what the package manager reports.
- **`suggest --help` no longer says "no telemetry".** Without `--json` it sends each suggested package's name and versions to upshiftai.dev to look up community confidence. Help now says so.
- **`suggest` considers every outdated package.** It looked only at the first 15 in scan order, so a safe patch further down was never suggested and `--limit 20` returned at most 15. Candidates are now ordered patch, minor, major before the risk-check cap (15, or `--limit` if higher).
- **`suggest` on fresh clones.** With no installed version it uses the in-range `wanted` version, like `plan`, instead of calling every upgrade major.
- **`suggest` no longer recommends downgrades.** A package installed from a newer dist-tag than the registry's `latest` (e.g. 9.0.0 with `latest` 8.5.1) was suggested as a low-risk "upgrade".
- **`suggest` says "low risk" only when every row is low risk.**
- **`plan --mode minor|patch` with nothing in range** now says so, instead of printing an empty plan. `--json` is unchanged.
- **`upgrade --isolate` reverts peer-dependency conflicts cleanly.** An upgrade that breaks a peer range (e.g. `@stripe/stripe-js` past what `@stripe/react-stripe-js` accepts) is now reported with `stage: "peer"` and the conflicting range, both when npm refuses it (`ERESOLVE`) and when it is accepted anyway (`legacy-peer-deps`/`--force`) and leaves a `package-lock.json` whose locked versions violate a peer range. The second case is reverted before tests run, so the batch never ends with a lockfile `npm ci` rejects. Conflicts that existed before the run don't block other upgrades.
- **`upgrade --isolate` restores exactly.** A revert now deletes a lockfile the failed install created, instead of leaving it behind. If a revert's reinstall fails, the run stops and reports the remaining packages as `stage: "skipped"` instead of testing them on an unknown tree. `pr-description --from-report` explains both stages.
- **The repo's weekly dogfood run uses `--isolate`.** `.github/workflows/upshift-weekly-upgrade.yml` no longer passes `--skip-tests`. It builds the CLI from the checkout, gates each upgrade on `npm run verify` (lint, unit tests, build; `testCommand` in `.upshiftrc.json`), runs `npm ci && npm run verify` on the result, and writes the PR body with `pr-description --from-report`.
- **Flaky networks can no longer hang a scan.** Unbounded requests now time out:
  - PyPI and crates.io lookups (Python/Rust scans without pip or cargo-outdated)
  - the PyPI license lookup
  - the Radar report upload
  - npm registry calls in `changelog`/`compare`
  - notifications, credits and billing calls

  Registry GETs (npm, Yarn 2+, PyPI, crates.io, RubyGems, npm downloads) retry `429`/`502`/`503`/`504` and connection errors up to 2 times, honouring `Retry-After` but never waiting more than 5s. Timeouts and `POST`s are never retried. New `UPSHIFT_HTTP_RETRIES` (default 2, `0` disables). Approval webhooks get 60s, and no answer counts as not approved.
- **An unreachable npm downloads API no longer inflates `plan`/`explain --risk` risk.** A failed lookup counted as "Low popularity (0 weekly downloads)" and raised patch updates to medium risk.
- **Batch `upgrade` exited `0` when the outdated check failed.** A registry auth error (`npm ERR! code E401`), a pnpm JSON error or unreadable output was read as "All dependencies are up to date!", so a scheduled job went green without doing anything. Batch upgrade now uses the same strict reader as `scan`: it exits `1` and reports `OUTDATED_FAILED` with the package manager's error.
- **`debt` / `pr-description` no longer report a failed scan as "nothing outdated".** They exit `1` with the reason (`--json`: `{"error":{"code":"OUTDATED_FAILED",...}}`). (#63)
- **npm workspaces no longer scan as "up to date" before install.** On a fresh clone, `npm outdated` prints `{}` at the workspace root and in every workspace package, even when `package-lock.json` is committed. This made `scan`, `debt` and `plan` report nothing outdated with exit `0`. Upshift now compares declared ranges with the registry in that case (`npm_config_registry` / `.npmrc` `registry=`, default registry.npmjs.org), with current versions from `package-lock.json`. If the registry is unreachable, it fails with `OUTDATED_FAILED`.
- **Sibling workspaces are no longer "upgraded" to unrelated registry packages.** An installed npm workspace that depends on a sibling (`"ui": "^1.0.0"`, linked by npm) had it compared with the registry's unrelated `ui`. That was reported as a major upgrade, `1.0.0 -> 0.2.5`, which is really a downgrade, and `plan` scheduled it first.
- **A malformed `pnpm-workspace.yaml` is an error.** A half-quoted pattern (`- "packages/*`), an unterminated `[` list or a scalar `packages:` used to give a workspace with no packages. `workspaces` now exits `1` with `INVALID_MONOREPO_CONFIG` and the line number.
- **A broken sibling `package.json` is named.** npm fails the whole workspace with errors like "Exit prior to config file resolving". The `OUTDATED_FAILED` message now lists the workspace `package.json` files npm can't read.
- **yarn.lock parsing.** Berry's quoted multi-range keys (`"ms@npm:^2.0.0, ms@npm:^2.1.3":`) were missed. `npm:` aliases and `patch:` entries were filed under the wrong name. Workspace entries (`0.0.0-use.local`) could be read as versions. (#63)
- **No phantom debt from open ranges.** Without a lockfile entry, `current` comes from the package manager's in-range `wanted` before the range floor, so `>=1.0.0` is no longer treated as 1.0.0. (#63)

### Docs

- README: `upshift plan --json` output contract (fields, order, empty and failure behaviour) and "Network timeouts and retries". The `plan --help` text summarizes the JSON shape.
- README:
  - "Excluding packages", covering glob rules and edge cases.
  - "Fresh clones, lockfiles and monorepos".
  - "Weekly upgrade PR with GitHub Actions".
  - The exit-code contract, which now includes "outdated check failed → 1".
- `scan --help` and `plan --help` examples for `--exclude`. (#63)
- [docs/LAUNCH.md](docs/LAUNCH.md): the v0.6.0 release checklist and post-release smoke tests.

### Tests

- Exit-code contract suite for batch `upgrade`, `scan`, `debt` and `plan`, run through the real commands.
- `--json` schema contract suite for `scan`, `debt` and `plan`: exact keys and types for the normal, empty, excluded and failure documents.
- Glob edge cases for `--exclude`.
- Offline ranking eval for `suggest` (`tests/evals/suggest-ranking.json`): exact expected order per case, with known gaps recorded. It checks ranking policy on hand-written fixtures, not whether upgrades succeed in real projects.
- Yarn 4.19 and pnpm 10.28 monorepo fixtures. (#63)
- npm 10 workspace fixtures (real `package-lock.json` and `npm outdated` output). They cover cold and installed clones, no lockfile, `workspace:*`, a same-named registry package, an unreachable registry, `.npmrc` registries, and malformed `package.json` / `package-lock.json` / `pnpm-workspace.yaml`. They run through `scan`, `debt`, `plan` and `workspaces`.

## 0.5.9 (2026-12-12)

### Added

- **Native `--exclude` flag & `.upshiftrc.json` `exclude`/`ignore` patterns.** Added repeatable/comma-separated `--exclude <pattern>` (exact names or globs like `@typescript-eslint/*`) on `upgrade --all/--all-minor/--all-patch`, `plan`, and `scan`, and wired `.upshiftrc.json` top-level `exclude`/`ignore` (plus `scan.exclude`) so CI workflows no longer need post-upgrade restore hacks. Excluded packages are skipped before backup/install and recorded in `--report` JSON. (#59, #60)
- **Bun & workspace-aware package manager support.** Unified package-manager detection across all commands (`resolvePackageManager`) with Bun support (`bun.lock`/`bun.lockb`, `bun add`/`bun install`/`bun run test`, `bun outdated` parsing, `bun-workspaces`), `packageManager` field precedence, and workspace-root lockfile detection, backup, and rollback. (#57)

### Fixes

- **Fresh-clone lockfile version resolution.** When `node_modules` is absent (e.g. fresh CI clones), `scan`, `debt`, `plan`, `suggest`, `notify`, `badge`, and batch upgrades now resolve `current` versions from lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`) with `package.json` range fallback and `currentSource` annotations—eliminating `undefined` versions, phantom debt, and misclassified major upgrades. (#58, #60)
- **Skipped-major warnings & migration guide links.** `upshift upgrade <pkg>` without `--to` now warns when `latest` skips one or more major versions and suggests the newest stable version in the next major; replaced the dead dry-run tip link with `upshift migrate <pkg> --list` and the migration guides URL, and updated migration/demo docs for 0.5.8 and unmetered BYOK. (#56)
- **Strict `--json` contract & actionable BYOK errors.** `fix --json` and `audit --json` now always emit structured JSON errors with non-zero exit codes, hosted-credit notices go to stderr, and `formatAIProviderError` accurately distinguishes quota exhaustion (including HTTP 429 `insufficient_quota`) from rate limits while naming missing env vars, models, and unreachable local endpoints. (#57)

## 0.5.8 (2026-12-12)

### Added

- **Free & unmetered BYOK and local AI.** `upshift explain --ai`, `upshift fix`, and `upshift audit --ai` are now 100% free and unmetered with your own API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`) or local model (`OPENAI_BASE_URL` / `OLLAMA_HOST` for Ollama, LM Studio, vLLM, etc.) — zero credit deductions, zero 10-call cap, and native Anthropic Messages API support. Optional hosted credit metering applies only to Upshift Hosted AI (`UPSHIFT_API_TOKEN` + `UPSHIFT_AI_URL`), and missing-key paths never deduct credits. (#53)
- **Privacy & telemetry opt-out.** Upgrade outcome telemetry now honours `DO_NOT_TRACK`, `UPSHIFT_NO_TELEMETRY`, `UPSHIFT_TELEMETRY=0`, and `"telemetry": false` in `.upshiftrc.json`, with a 1.5s timeout, non-fatal error handling, and full documentation in [docs/PRIVACY_AND_TELEMETRY.md](docs/PRIVACY_AND_TELEMETRY.md). (#42)
- **Unattended batch upgrades.** Added `upshift upgrade --isolate` (install/test one package at a time, reverting only failures), `upshift upgrade --report <file>` (schemaVersion 1 JSON report), `upshift pr-description --from-report <file>`, and exit-code / CI guidance in `upshift upgrade --help`. (#34)
- **Framework migration guides & ESLint 8→9 template.** Added verified migration guides for React 18→19, ESLint 8→9, Tailwind CSS 3→4, Next.js 14→15, Express 4→5, and Zod 3→4 ([docs/migrations/README.md](docs/migrations/README.md)), plus the bundled `eslint-8-9` template pinned to `9.39.5` (since `eslint@latest` is 10.x). (#46, #47, #52)
- **Community & security docs.** Added [SECURITY.md](SECURITY.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), issue/PR templates, and the Charm VHS demo kit ([docs/demo/README.md](docs/demo/README.md)). (#41, #45)

### Security

- Blocked symlink write escapes in `fix` and `migrate`, redacted secrets (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `UPSHIFT_API_TOKEN`, webhook URLs, bearer tokens) from error output, and validated URLs before launching a browser. (#39, #53)

### Fixes

- **Batch & single-package upgrade reliability.** Exact pins now upgrade within their major while preserving declared range style (`""`, `~`, `^`) and `devDependencies` placement; fresh checkouts without `node_modules` fall back to `wanted`; non-TTY batch runs without `--yes` refuse instead of silently exiting 0; failed installs/tests exit 1; `upshift upgrade <pkg> --all` is rejected; `--skip-tests` is honoured; and `react`/`react-dom` peer rollbacks no longer leave mismatched versions. (#34, #50)
- **Monorepo, `--json`, and multi-ecosystem hardening.** Hardened workspace detection, peer conflict handling, rollback integrity, and strict single-document `--json` output across `workspaces`, `radar`, `debt`, `license`, and `sbom`; hardened Python, Go, and Ruby adapters and bounded all outbound registry/API HTTP requests with configurable timeouts (`UPSHIFT_HTTP_TIMEOUT_MS`). (#36, #38)
- **GitHub Action & `User-Agent`.** `action.yml` and `upshift schedule` now detect and set up `yarn` (Classic & Berry) and `pnpm` without failing on missing `package-lock.json`, keep scan stderr out of JSON output, and send the real CLI version in `User-Agent`. (#37)
- **Scan, badge, and output correctness.** `scan`, `plan`, and `suggest` now fail cleanly when the package manager errors instead of reporting "No outdated dependencies"; vulnerability counts are summed from severity buckets via one shared helper (fixing double-counting of `total`); `NO_COLOR=1` is honoured; `badge` counts vulnerabilities in its score and escapes SVG/changelog output; config validation and exit codes are deterministic for `plan`, `suggest`, `notify`, and `init`; and edge cases were hardened across codemod, audit, interactive, and validators. (#40, #43, #44, #49, #51)
- **Migration templates.** Repaired broken commands across bundled migration templates and fixed the React 19 codemod. (#48)

### Docs

- README install now leads with `npx upshift-cli@latest` and Node.js 20.17+, adds CI/Node badges and a full command table, and `src/docs.test.ts` guards links, anchors, and CLI commands/flags across all Markdown docs. (#35)

## 0.5.7 (2026-12-12)

### Security

- **`upshift release` no longer runs git through a shell.** Git tag names may legally contain `;`, `$`, `|` and backticks, so a crafted tag (picked up automatically via `git describe`), or a crafted `--from`/`--to` value, could execute arbitrary commands. All versions up to and including 0.5.6 are affected; upgrade. (#29)
- Dependencies updated; `npm audit` reports no known vulnerabilities (#26, #27, #28).

### Fixes

- `upshift migrate` now finds its bundled templates when installed from npm. Previously it found none outside the source checkout, and a project's own `migrations/` folder (e.g. DB migrations) hid them. Project-local templates now merge on top of the bundled ones. (#29)
- `upshift migrate --list` works without a package name, and so does `upshift migrate --submit --submit-file <path>` (#29).
- `migrate --template <id>` matches the ids documented in the README and fails on unknown ids instead of silently applying another template (#7).
- Minor version bumps are no longer counted as major in `debt`, `badge`, `radar`, `workspaces` and `pr-description` (#29).
- `upshift rollback` reinstalls with the project's package manager (yarn/pnpm) instead of always using npm (#15).
- `upshift notify` reports failures per channel instead of reporting success on HTTP errors (#13).
- Config loading is cached per working directory (#9).

### Added

- SBOM components include `vcs` and `issue-tracker` external references from each dependency's `repository` and `bugs` fields (#29).

### Requirements

- Node.js **20.17 or newer** is now declared in `engines` and checked by `upshift doctor`. The 0.5.6 dependencies already needed it, so this documents existing behavior rather than dropping support. (#30)
