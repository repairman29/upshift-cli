# Changelog

All notable changes to `upshift-cli` are listed here. Versions follow [semver](https://semver.org/).

## Unreleased

### Fixes

- **Batch upgrades now land on exact pins.** `upgrade --all-minor`/`--all-patch` used npm's `wanted`, which for `"x": "7.0.0"` is `7.0.0`, so it "upgraded" `7.0.0 → 7.0.0`. The target is now the newest of latest/wanted that the mode allows, and same-version entries are dropped.
- **Batch upgrades work on a fresh checkout.** Without `node_modules`, npm omits `current` and every package was filtered out as "major". `current` now falls back to `wanted`.
- `--all-minor` still applies in-range minor/patch updates to packages whose latest is a new major.
- **No more silent green runs.** Batch mode without a terminal and without `--yes` used to print the prompt and exit 0 with nothing applied. It now fails with a pointer to `--yes`/`--dry-run`.
- Batch mode exits 1 when any package fails to install or tests fail, and prints the package manager's reason instead of swallowing it.
- Upgrades keep the declared range style (exact, `~`, `^`) and keep devDependencies in devDependencies. Before, an exact pin `"2.1.1"` became `"^2.1.3"`. This applies to single-package `upgrade` too.
- `upgrade <pkg> --all` is rejected instead of ignoring `<pkg>`.
- **`plan` and `suggest` no longer report "No outdated dependencies" when the scan failed.** A malformed package.json (which npm 10 answers with `{}` and exit 0), an `{"error": ...}` payload, or a yarn/pnpm error now fails the scan with the package manager's message, and `plan`/`suggest` exit 1.
- `scan` reports a failed scan as a one-line `Error: ...` (exit 1) instead of an uncaught Node stack trace. With `--json` it prints `{"error": {"code", "message"}}` on stdout, with code `INVALID_PACKAGE_JSON`, `OUTDATED_FAILED` or `SCAN_FAILED`.
- Vulnerability totals in notifications (Slack/Discord/webhook), `radar`, `workspaces` and `badge` now come from one shared helper that sums only the severity buckets (`info`…`critical`). npm's `total` key is no longer counted again (before, 1 high + 1 critical showed as 4), and malformed counts are ignored.

### Added

- `upgrade --isolate`: install and test each package on its own and revert only the ones that fail (npm/yarn/pnpm).
- `upgrade --report <file>`: JSON report of planned/upgraded/failed packages.
- `pr-description --from-report <file>`: a PR body for what a batch run actually landed and what it held back.
- `upgrade --help` documents exit codes and an unattended example.

### Docs

- README install now leads with `npx upshift-cli@latest` and the Node.js 20.17+ requirement, adds a quickstart, CI/Node badges, and a full command list.
- New `src/docs.test.ts` guard: Markdown links must point at the public `repairman29/upshift-cli` repo, relative links/anchors must resolve, and every documented `upshift` command and flag must exist in the CLI.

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
