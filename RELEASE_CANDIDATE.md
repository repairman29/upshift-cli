# 0.6.0 release candidate

**Status: ready for review, not published.** npm `latest` is still 0.5.9. The license stays Apache-2.0, as in every npm release since 0.5.3.

Merging does not publish. [`scripts/publish-guard.mjs`](scripts/publish-guard.mjs) stops `npm publish` unless the Release workflow was started by hand on `main`. The Release run that the merge starts therefore shows as failed, which is expected. The steps to publish are in [docs/LAUNCH.md](docs/LAUNCH.md#publish).

## Results

Measured on 2027-01-01 at commit `1573e95`, on Linux arm64 with Node 22.24.0 unless noted. Later commits on the branch change only this file, `docs/LAUNCH.md` and `.gitignore`, none of which ship in the package.

| Check | Command | Result |
|---|---|---|
| Install | `npm ci` | 0 known vulnerabilities |
| Lint | `npm run lint` | 0 errors, 3 warnings (`no-explicit-any`) |
| Types | `npm run typecheck` | pass |
| Format | `npm run format:check` | pass |
| Unit tests | `npm run test:unit` | 74 files; 1,089 passed, 3 expected failures (`it.fails`) |
| Unit tests, no network | the command under [Offline run](#offline-run) | same result |
| Build | `npm run build` | pass |
| Tarball audit | `npm run audit:tarball` | 28 files, 13 content rules, 0 findings |
| Installed tarball | `npm install <tgz>` in an empty project, Node 20.20.2 | `upshift --version` prints 0.6.0; `upshift doctor`, `upshift upgrade --help` and `upshift migrate react --list` work; an unknown command exits `1`; the installed license is Apache-2.0 |

Tarball: `upshift-cli-0.6.0.tgz`, 121.6 kB packed, 480.0 kB unpacked, npm shasum `b1f28f8623462581da35193c919b2ac9df9b66d6`. Building on Node 20.20.2 and 22.24.0 gave the same file.

### Offline run

Linux only. The tests run in a network namespace that has loopback and nothing else:

```bash
unshare -rn sh -c 'ip link set lo up && npm run test:unit'
```

### What the audit covers

- **Files:** only `package.json`, `README.md`, `LICENSE`, `pricing.json`, `dist/*.js`, `dist/*.d.ts`, `migrations/*.json` and `migrations/README.md` may ship. Anything else fails.
- **Contents:** private keys, common token formats, private and carrier-grade NAT addresses, tailnet host names, and home directory paths.
- **When:** `prepack` runs it, so `npm pack` in CI and `npm publish` both fail on a finding.
- **Limits:** it knows common token formats, not every possible secret.

The tracked source was also searched once for private addresses, internal host names and home paths: nothing but a generic `/home/user/project` test value. The same kinds of pattern were searched across the full public history (65 commits, all branches, excluding `package-lock.json`): the only token matches were made-up API keys in tests.

### Not run

- CI on this branch (Node 22 and 24, and the installed CLI on Node 20.17.0). It runs on the pull request.
- macOS and Windows.
- Real-project upgrades. The last ones are the [rehearsal results](docs/LAUNCH.md#rehearsal-results-2026-12-31-commit-9e87ed7) from an earlier commit.
- A real publish, and the npm trusted publisher setting.

## Before publishing

- [ ] CI is green on the pull request.
- [ ] **Fix `upshiftai.dev`, or decide to ship without it.** On 2027-01-01 the domain had name servers but no A, AAAA or CNAME record, so it did not resolve. It is the package's `homepage` and the default host for confidence scores and hosted features. The CLI still works without it, and `upshift doctor` reports it as unreachable.
- [ ] Run the Release workflow by hand on `main`, then the smoke tests in [docs/LAUNCH.md](docs/LAUNCH.md#3-after-the-release-smoke-tests).
