# Changelog

All notable changes to `upshift-cli` are listed here. Versions follow [semver](https://semver.org/).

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
