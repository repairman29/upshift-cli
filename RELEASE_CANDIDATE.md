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
- A project can show more outdated packages and a lower `radar` score than before.

The full list is in the [CHANGELOG](CHANGELOG.md).

## Verification gates

Run on 2027-01-02 on Linux arm64, Node 20.20, npm 10.8. CI covers Node 22, 24 and 20.17.0.

| Gate | Command | Result |
|---|---|---|
| Lint, types, format | `npm run lint`, `npm run typecheck`, `npm run format:check` | 0 errors |
| Unit tests | `npm test` | all pass |
| Tarball audit | `npm run build && npm run audit:tarball` | 24 files, 0 findings |
| Source audit | `npm run audit:source -- --full-history` | 261 tracked files and all 76 commits before this candidate, 0 findings |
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
- **Content rules:** Rejects private keys, npm/GitHub/AI/Stripe/AWS/Google/Slack/Tailscale tokens, JWTs, RFC1918 and CGNAT private IPs, `.ts.net` tailnet hosts, and `/home/...` or `/Users/...` paths.
- **Lifecycle wiring:** Runs automatically via `prepack` on every `npm pack` and `npm publish`.

### What `audit:source` enforces

- **Same content rules, whole repository:** every tracked file, plus every added line and commit message on all branches and tags in the clone. A key that was committed and later deleted is still found.
- **Made-up test values are allowed one by one, by hash,** not by file, so a real key in the same test is still a finding.
- **Limits:** it finds known key formats, not every possible secret. CI and the Release workflow use shallow clones and check the tracked files only, so run `--full-history` in a full clone before a release.

## Before publishing

- [ ] GitHub Actions CI (`ubuntu-latest` on Node 22, Node 24, and Node 20.17.0 runtime smoke test) is green on the pull request.
- [ ] Run the Release workflow manually on `main`, then verify with the post-release smoke tests in [docs/LAUNCH.md](docs/LAUNCH.md#3-after-the-release-smoke-tests), using `0.7.0` as the version.
