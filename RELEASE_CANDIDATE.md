# 0.7.0 release candidate

**Status: ready to publish, not published.** npm `latest` is 0.6.1 (checked 2027-01-02). Merging does not publish: [`scripts/publish-guard.mjs`](scripts/publish-guard.mjs) blocks `npm publish` unless the Release workflow was started by hand on `main`.

**To publish,** once CI on `main` is green: Actions -> Release -> **Run workflow** on `main`, or

```bash
gh workflow run release.yml --repo repairman29/upshift-cli --ref main
```

The Release run that starts when the version bump is merged stops at the publish guard and shows as failed. That is expected. Don't use "Re-run" on it; start a new run.

## Why release

In 0.6.1, a vulnerability audit that fails reads as a clean one. Packed 0.7.0 and published 0.6.1, run with `upshift radar --json` on the `api-service` [benchmark project](benchmarks/RESULTS.md) (Node 20.20, npm 10.8):

| | 0.6.1 | 0.7.0 |
|---|---|---|
| `npm audit` works | grade F, 28 vulnerabilities, 18 outdated | grade F, 28 vulnerabilities, 25 outdated |
| `npm audit` fails | **grade B, 0 vulnerabilities, exit `0`** | no grade, vulnerabilities unknown, exit `1` |

The failure was simulated by making `npm audit` exit `1` without a report. 0.7.0 finds 7 more outdated packages because 0.6.1 misses devDependencies in a fresh clone.

## What can break for users

- `radar` exits `1`, and the GitHub Action fails unless `fail-on: none`, when the audit did not finish.
- `license --deny GPL-3.0` also catches `GPL-3.0-only` and `GPL-3.0-or-later`.
- `upgrade --isolate` exits `1` and reverts the package when an upgrade breaks a peer range in a pnpm project or npm workspace. 0.6.1 kept it and exited `0`.
- A project can show more outdated packages and a lower `radar` score than before.

The full list is in the [CHANGELOG](CHANGELOG.md).

## Verification gates

Run on 2027-01-02 on Linux arm64, Node 20.20, npm 10.8, on `099786e` plus the packaging checks below. CI covers Node 22, 24 and 20.17.0.

| Gate | Command | Result |
|---|---|---|
| Lint, types, format | `npm run lint`, `npm run typecheck`, `npm run format:check` | 0 errors |
| Unit tests | `npm test` | 1377 pass, 3 expected failures |
| Tarball audit | `npm run build && npm run audit:tarball` | 24 files, 20 content rules, 0 findings |
| Clean-room install | `npm run smoke:tarball` | 8/8 checks; fails as it should on a tarball with a runtime dependency removed |
| Source audit | `npm run audit:source -- --full-history` | all tracked files and all 78 commits up to `099786e`, 0 findings |
| Replay lab | `npm run bench:replay` | 50/50 cases, 9/9 gates ([scorecard](tests/replay-lab/SCORECARD.md)) |
| Real repositories, read-only | `npm run test:corpus` | `chalk` and `strip-json-comments` pass |

Not run for 0.7.0: macOS, Windows, and the full cold benchmark.

### Cross-platform & CI coverage

- **GitHub Actions CI (`.github/workflows/ci.yml`):** Runs on `ubuntu-latest` across Node 22, Node 24, and a packed-tarball user-install smoke test on the minimum supported runtime, Node `20.17.0`.
- **macOS and Windows verification:** macOS (`Darwin arm64`) and Windows 11 (`win32 x64`, Node 24.4) were last verified for 0.6.0, via dedicated unit tests (Windows `PATHEXT` / `.cmd` `ComSpec` resolution, `rundll32.exe` URL opening, `clip.exe` / `pbcopy` / Wayland / X11 stdin clipboard) and live tarball smoke runs.

### Offline unit test run (Linux)

```bash
unshare -rn sh -c 'ip link set lo up && npm run test:unit'
```

### What `audit:tarball` enforces

- **Allowlisted files only:** `package.json`, `README.md`, `LICENSE`, `dist/*.js`, `dist/*.d.ts`, `migrations/*.json`, and `migrations/README.md`.
- **Content rules:** Rejects private keys, npm/GitHub/GitLab/AI/Stripe/AWS/Google/Supabase/Slack/Tailscale tokens, Discord webhooks, JWTs, literal `.npmrc` credentials, passwords in URLs, RFC1918 and CGNAT private IPs, `.ts.net` tailnet hosts, and `/home/...` or `/Users/...` paths.
- **Lifecycle wiring:** Runs automatically via `prepack` on every `npm pack` and `npm publish`.

### What `smoke:tarball` does

- Packs the build, audits that exact file, and installs it in an empty project outside the repository, with its own `HOME` and npm cache. Tokens in the calling shell or CI job are not passed on.
- Checks the version, `doctor`, the bundled templates, exit codes on wrong usage, a `scan` with a known outdated package, and that a failed upgrade restores `package.json`, the lockfile and `node_modules`.
- Prints the `sha512` integrity of the file it tested. `npm publish` packs again, so compare it with `npm view upshift-cli@0.7.0 dist.integrity`: a different build environment can give a different value.
- Runs in `prepublishOnly`, so a failure stops the release. It needs the npm registry.

### What the publish guard checks

`npm publish` stops unless it is a manual Release run on `main`, `CHANGELOG.md` has a dated section for the version, and nothing is listed under `Unreleased`. Without that last check, 0.7.0 would have shipped the changes of #94 without mentioning them in its release notes.

### What `audit:source` enforces

- **Same content rules, whole repository:** every tracked file, plus every added line and commit message on all branches and tags in the clone. A key that was committed and later deleted is still found.
- **Made-up test values are allowed one by one, by hash,** not by file, so a real key in the same test is still a finding.
- **Limits:** it finds known key formats, not every possible secret. CI and the Release workflow use shallow clones and check the tracked files only, so run `--full-history` in a full clone before a release.

## Before publishing

- [ ] GitHub Actions CI (`ubuntu-latest` on Node 22, Node 24, and Node 20.17.0 runtime smoke test) is green on the pull request.
- [ ] Run the Release workflow manually on `main`, then verify with the post-release smoke tests in [docs/LAUNCH.md](docs/LAUNCH.md#3-after-the-release-smoke-tests), using `0.7.0` as the version.
