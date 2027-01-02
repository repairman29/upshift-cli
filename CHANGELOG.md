# Changelog

All notable changes to `upshift-cli` are listed here. Versions follow [semver](https://semver.org/).

## 0.7.0 (2027-01-02)

Checks that could not finish now say so instead of reporting a clean result. **Three things can turn a passing CI job red:** `radar` and the GitHub Action fail when the vulnerability audit does not finish, `license --deny GPL-3.0` also catches `GPL-3.0-only` and `GPL-3.0-or-later`, and `upgrade --isolate` reverts peer conflicts in pnpm projects and npm workspaces that it used to keep.

### Fixed

- **npm fresh clones report outdated devDependencies.** `npm outdated` leaves out devDependencies that are not installed, so before `npm ci` (or after `npm ci --omit=dev`) `scan`, `debt`, `plan`, `suggest`, `radar` and batch `upgrade` missed them: 7 of 25 outdated packages in one [benchmark](benchmarks/RESULTS.md) project, 20 of 43 in another. They are now looked up through npm with the project's own `.npmrc`. **A project can show more outdated packages, and a lower `radar` score, than before.**
- **npm aliases keep their name and their package.** `"my-width": "npm:string-width@^4.2.3"` was listed as `my-width:string-width@^4.2.3`. Upgrading an alias by version now installs `my-width@npm:string-width@<version>`; before, where the alias was listed by its own name (Yarn 2+, uninstalled npm workspaces), batch `upgrade` asked for the unrelated registry package called `my-width`.
- **An installed prerelease newer than `latest` is no longer listed as outdated** (`rxjs` `8.0.0-alpha.14` against `7.8.2`).
- **`upgrade --isolate` upgrades packages that only work together as one unit.** `react` and `react-dom` each need the other's new version, so one at a time both were held back. Groups come from `peerDependencies`, plus a short list of families that are released in step. They are installed, tested, and kept or reverted together.
- **A failed `cargo audit` is no longer reported as zero advisories.** When it is missing, fails, times out, or prints something that is not a report, `scan` says `Vulnerabilities: unknown` with the reason, and `--json` has `"auditStatus": "unknown"`, `auditError` and `"cargoAudit": null`. A report that mentions a yanked crate is no longer read as empty either.
- **A failed vulnerability audit is no longer reported as zero vulnerabilities and grade A.** When `npm audit`, `pnpm audit` or `yarn audit` errors, times out, or prints something that is not an audit report, `scan` now says `Vulnerabilities: unknown` with the reason, and `radar`, `badge` and `workspaces --score` give no score or grade. The same applies to `plan`, `suggest`, `pr-description`, `notify`, `interactive` and `audit`. See [When the vulnerability audit fails](README.md#when-the-vulnerability-audit-fails).
- **yarn 1 projects with mixed severities are graded on their real counts.** `yarn audit` exits with a bitmask such as `28`, which was treated as a crash: `scan` failed and `radar` gave grade A.
- **npm's `offline` setting is detected.** npm skips the audit when it is on but still prints an all-zero report.
- **`explain --risk`, `plan` and `suggest` use the project's own package manager for the audit** instead of always `npm audit`, which has no lockfile to read in pnpm and yarn projects.
- **`sbom` and `license` report what the lockfile resolves.** On a cold clone, both used the floor of the declared range (`^5.3.0` gave `5.3.0` when the lockfile had `5.6.2`), and `license` reported every package as `UNKNOWN`. They now read hoisted workspace `node_modules`, then the lockfile. Licenses come from `package-lock.json`; pnpm, Yarn and Bun lockfiles don't record them.
- **SBOM package URLs for scoped packages are valid.** `@scope/name` is now `pkg:npm/%40scope/name@1.0.0` in CycloneDX and SPDX. CycloneDX previously dropped the `@`, so scanners could not match the package. SPDX download URLs for scoped packages and the recorded `upshift-cli` version are fixed too.
- **`license --deny GPL-3.0` also catches `GPL-3.0-only` and `GPL-3.0-or-later`**, as do `--allow` and `--copyleft`. `AND` / `OR` expressions are evaluated: `(MIT OR CC0-1.0)` passes `--allow MIT`, and `(MIT AND GPL-3.0-only)` fails `--deny GPL-3.0`. **A CI job that passed before can now fail.** Packages with no known license print a warning instead of "No license violations found"; the exit code is unchanged.
- **`changelog --from/--to` returns only the releases in that range**, skips other packages' tags in monorepos, and pages back up to 300 releases. `--from` falls back to the lockfile version. Repositories with a dot in the name (`vercel/next.js`) are found, here and in `explain` and `fix`. `--json` always prints one JSON document, including on failure, and honours `--limit`.
- **`upgrade --isolate` reverts peer conflicts that pnpm accepts.** pnpm 8 and later print "unmet peer", exit `0` and lock the mismatch, so the upgrade was kept. Upshift now reads peer ranges from `pnpm-lock.yaml` and reverts the package with stage `peer`. Mismatches allowed by `peerDependencyRules` (`allowedVersions`, `allowAny`) are kept. **A pnpm run that exited `0` before can now exit `1`.**
- **The same for npm workspaces.** Inside a workspace package npm doesn't refuse such an upgrade either: it installs a second copy, so the app and its dependency load different versions of the peer.
- **Batch `upgrade` at a workspace root only touches the root's own dependencies.** `npm outdated` and Yarn 1's `yarn outdated` list every workspace package's dependencies, and Upshift added them to the root `package.json` (with Yarn 1, also to other workspace packages). A root dependency that a workspace package shares was skipped with npm.
- **`upgrade` works at pnpm and Yarn 1 workspace roots**, where `add` is refused without `--workspace-root` / `--ignore-workspace-root-check`.
- Failed pnpm installs show pnpm's own error (`ERR_PNPM_...`) instead of only the exit code.

### Changed

- Entries in the batch report (`--report`) have a `group` when the package was upgraded as part of a unit. `--isolate` reads peer ranges from the registry before it starts.
- `scan --json` on a Rust project includes `auditStatus`, and `cargoAudit` is `null` when the audit did not finish. Scripts that read `cargoAudit.vulnerabilities` need to handle that. The exit code is still `0`, and the GitHub Action still only warns for Rust.
- `scan --json` and `radar --json` always include `auditStatus` (`"ok"` or `"unknown"`), plus `auditError` when unknown. `radar --json` can now return `"score": null` and `"grade": "unknown"`.
- `radar` exits `1`, and the GitHub Action fails unless `fail-on: none`, when the audit should have worked but did not finish. Bun and Yarn 2+, which Upshift cannot audit yet, only get a warning.
- Audits are stopped after `UPSHIFT_AUDIT_TIMEOUT_MS` (default 5 minutes).

## 0.6.1 (2027-01-01)

### Fixed

- **`upgrade <pkg>` without `--to` installs the version it announces.** The resolved `latest` is now passed to the package manager, so `"resend": "^4.0.0"` moves to `^6.51.3` as the plan and major-bump warning say, instead of stopping at `^4.8.0`. Prereleases newer than `latest` and workspace, alias, git or file references are left as declared. (#83)
- **`scan --json` and `debt --json` no longer report an empty `current` for uninstalled peer dependencies.** `peerDependencies` ranges are read when there is no lockfile or `node_modules` (`>=18` gives `18.0.0`), and peers with no usable version are skipped. Dist-tag ranges such as `"latest"` resolve too. (#84)

## 0.6.0 (2027-01-01)

Upshift 0.6.0 ships as a 100% free Apache-2.0 open-source CLI (BYOK and local AI only, telemetry off by default) and makes unattended upgrades safe to schedule across cold CI clones, pnpm and Yarn 2+ monorepos, and Windows, macOS, and Linux.

### Breaking / Product Simplification

- **Pure Apache-2.0 open-source (BYOK and local AI only).** Removed `pricing.json`, hosted SaaS credit metering, `scan --org` credit calls, and every legacy hosted SaaS URL default across the CLI, GitHub Action, config templates, SBOMs, notifications, and docs. Legacy billing subcommands (`credits`, `buy-credits`, `subscribe`, `status`) remain registered as hidden backwards-compatible tombstones that print a one-line notice and exit `0`. Added a clean `upshift support` command (`--json` supported) and `package.json` `"funding"` metadata pointing to `https://github.com/repairman29/upshift-cli#support`.
- **Telemetry is 100% off by default (`false`).** Removed the global esbuild `fetch` shim (`telemetry-fetch-shim.ts`) so source and bundled builds run identical code paths. Upgrade signals and `/api/confidence` lookups (`upgrade`, `suggest`, `compare`) make zero network calls unless the user explicitly sets **both** `UPSHIFT_TELEMETRY=1` (or `"telemetry": true` in `.upshiftrc.json`) **and** `UPSHIFT_API_URL`, and are suppressed automatically in `CI`, under `DO_NOT_TRACK` or `UPSHIFT_NO_TELEMETRY`, for `"private": true` projects, and for `@scope/*` packages when a custom registry is configured.

### Added

- **Evidence-grounded, corruption-proof `upshift fix`.** Replaced two-pass disk rewrites with an in-memory virtual-buffer pipeline (AST transforms run first, followed by sequential regex/literal replacements on the already-transformed buffer, with `--dry-run` diffs generated directly from original vs final buffers). Prompts now include redacted release notes between `fromVersion` and `toVersion`. Added `--cwd <path>`, `--provider <name>`, `--model <id>`, `--send-code` (cloud BYOK sends zero local source code unless `--send-code` is passed; local models include redacted `+/- 3` line import/call-site snippets automatically), `--error-file <path>`, `--verify`, `--rollback-on-fail` (byte-exact source restoration on test failure), and `--force`.
- **Explicit AI provider and model selection.** Added `UPSHIFT_AI_PROVIDER` (`openai | anthropic | gemini | ollama | custom`), `UPSHIFT_LOCAL_MODEL`, and `--provider` / `--model` flags on `explain`, `fix`, and `audit`. Updated the default OpenAI model to `gpt-4.1-mini`, and added `/v1/models` auto-discovery when `OPENAI_BASE_URL` points to a local server without `OPENAI_MODEL`.
- **Local `upshift radar` by default.** `upshift radar` now computes and renders the local `0-100` (A-F) Dependency Health Score directly instead of opening a browser URL (`--score` remains supported for CI scripts).
- **Supply-chain and dirty-worktree guards.** Added `--ignore-scripts` on `upshift upgrade`, automatic `.upshift/.gitignore` (`*`) creation inside `.upshift/` so backups never pollute git status, and dirty-file protection on `upshift rollback` and `upshift fix` (`--force` / `--yes` to override).
- **`.vue` `<script>` migration and template labels.** `upshift migrate` now applies literal find/replace steps inside `<script>` blocks of `.vue` single-file components and labels templates as `[codemod]` vs `[guide]` in `upshift migrate --list`.
- **Yarn 2+ (Berry) support.** Yarn 2+ has no `yarn outdated`. `scan`, `debt`, `plan`, `pr-description` and batch `upgrade` find outdated packages by comparing declared ranges with the registry (`npmRegistryServer` from `.yarnrc.yml`, default `registry.npmjs.org`), with current versions from `yarn.lock`. Batch upgrades install with `yarn add` and keep pins and `yarn.lock` in step. Verified with Yarn 4.19. Yarn 2+ vulnerability data is reported as unavailable instead of zero. (#63)
- **pnpm and Yarn 2+ monorepos on cold clones.** Each workspace package reads its own importer or ranges from the root lockfile, including pnpm `catalog:` and `workspace:*`, without `node_modules`. (#63)
- **Monorepo-wide exclusions and workspace aggregation.** A workspace package with no config file of its own uses the workspace root's `.upshiftrc.json` `exclude`/`ignore`, and `upshift workspaces` aggregates outdated packages across all workspace directories with accurate `--cwd <workspace>` instructions. (#63)
- **`debt --exclude` and `suggest --exclude`.** Both commands accept repeatable/comma-separated `--exclude <pattern>` globs and honour `.upshiftrc.json` `exclude`/`ignore`, adding `excluded` in `--json` output only when packages were skipped.
- **Bare scopes and negated pattern warnings in `--exclude`.** `@types` and `@types/` match `@types/*`, and unsupported `!pkg` negation patterns print an explicit warning.
- **Weekly upgrade workflow and Replay lab.** Added unattended weekly upgrade workflow examples, `.github/workflows/upshift-weekly-upgrade.yml`, `verification` status in batch reports, and the 50-case offline `npm run bench:replay` harness ([scorecard](tests/replay-lab/SCORECARD.md)). (#62)

### Security

- **Windows `.cmd` / `.bat` safe spawning (CVE-2024-27980 pattern).** `src/lib/exec.ts` resolves `.cmd`/`.bat` shims (`npm`, `npx`, `pnpm`, `yarn`, `poetry`, `bundle`) on `win32` through `ComSpec` (`cmd.exe /d /s /c`) with strict metacharacter escaping, `windowsVerbatimArguments: true`, and control-character (`\0`, `\r`, `\n`) rejection.
- **GitHub Action script injection hardening.** `action.yml` passes all step outputs and inputs via `env:` (`process.env.*`) rather than `${{ ... }}` string interpolation inside `actions/github-script` or shell blocks.
- **Clipboard and URL opener hardening.** `pr-description --clipboard` pipes via stdin (`shell: false`) across macOS (`pbcopy`), Linux Wayland (`wl-copy`) with X11 fallbacks (`xclip`, `xsel`), and Windows (`clip.exe`). `openUrl` uses `rundll32.exe url.dll,FileProtocolHandler` on Windows instead of `start`. Added `UPSHIFT_RADAR_TOKEN` to `SECRET_ENV_VARS` redaction.

### Fixes

- **Safest-first `upshift plan` ordering and single `npm audit` memoization.** Fixed `plan` comparator so steps sort by bump tier (`patch -> minor -> major`), then risk (`low -> medium -> high`), breaking ties by `package.json` declaration order, and memoized `npm audit` per directory within each `plan`, `suggest`, and batch `upgrade` run.
- **Strict `explain --ai --json` error contract.** Missing AI configuration or provider failures under `--ai --json` now exit `1` with a structured JSON error document instead of exiting `0` with ANSI escape sequences inside `aiAnalysis`.
- **Non-Node adapter correctness.** Awaited rollback commands across Python, Ruby, and Go adapters; added clean `uv.lock` and Rust `Cargo.toml` scan-only messages; updated `pip` upgrades to rewrite `requirements.txt` / `requirements-dev.txt` pins/ranges before `pip install -r`; and updated Ruby upgrades to rewrite `Gemfile` constraints when `--to <version>` is provided.
- **Accurate `upshift doctor`.** Removed dead SaaS token/reachability checks and corrected the Git check note (rollback uses `.upshift/backups`, not Git).
- **Untested upgrades are `unverified`, and rollbacks restore exact bytes.** Empty or placeholder `"no test specified"` scripts no longer masquerade as passing or trigger spurious rollbacks; `upgrade`, `upgrade --isolate`, and `rollback` restore exact manifest/lockfile bytes (and delete newly created lockfiles) after reinstall.
- **Peer-conflict reversion in `upgrade --isolate`.** Reverts both `ERESOLVE` install failures and `legacy-peer-deps` lockfile peer violations with `stage: "peer"`.
- **Cold-clone npm workspaces, bounded HTTP retries, and strict scan failure exit codes.** Uninstalled npm workspaces query the configured registry while skipping sibling workspace links; all registry GETs use bounded timeouts and retries (`UPSHIFT_HTTP_TIMEOUT_MS`, `UPSHIFT_HTTP_RETRIES`); and broken manifests or failed outdated checks exit `1` across `scan`, `debt`, `plan`, `suggest`, `pr-description`, and batch `upgrade`. (#63)

### Docs & Tests

- Rewrote `README.md`, `docs/PRIVACY_AND_TELEMETRY.md`, `SECURITY.md`, `CONTRIBUTING.md`, `RELEASE_CANDIDATE.md`, `docs/LAUNCH.md`, and `DEPTH.md` for the pure Apache-2.0 OSS architecture.
- Added `src/lib/fix-corruption-and-evidence.test.ts`, `src/lib/clipboard.test.ts`, Windows `.cmd` spawn unit tests, default-off telemetry tests, and dead-SaaS-URL doc/source guards in `src/docs.test.ts`.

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
