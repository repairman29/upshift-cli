# 0.6.x release status

**Status: published.** npm `latest` is 0.6.1 (checked 2027-01-02 with `npm view upshift-cli dist-tags`). Changes merged since then are listed under "Unreleased" in the [CHANGELOG](CHANGELOG.md).

Merging does not publish. [`scripts/publish-guard.mjs`](scripts/publish-guard.mjs) blocks `npm publish` unless the Release workflow was started manually via `workflow_dispatch` on `main`. Full release steps are in [docs/LAUNCH.md](docs/LAUNCH.md#publish).

## What changed in the v0.6.0 OSS hardening pass

1. **100% free Apache-2.0 (BYOK and local AI only):** Removed `pricing.json`, hosted credit metering, `--org` scan billing, and every legacy hosted SaaS URL default across the CLI, GitHub Action, configuration templates, SBOMs, notifications, and documentation. Added `upshift support` plus hidden backwards-compatible tombstones for `credits`, `buy-credits`, `subscribe`, and `status`.
2. **Telemetry off by default (`false`):** Removed the global esbuild `fetch` shim (`telemetry-fetch-shim.ts`) and enforced default-off telemetry directly across `upgrade`, `suggest`, and `compare`. Telemetry runs only when both `UPSHIFT_TELEMETRY=1` (or `"telemetry": true`) and `UPSHIFT_API_URL` are explicitly configured, never in `CI`, never for `"private": true` projects, and never for `@scope/*` packages using custom registries.
3. **Cross-platform Windows + non-Node + supply-chain hardening:** Added CVE-2024-27980-safe Windows `.cmd`/`.bat` spawning in `src/lib/exec.ts`, `rundll32.exe` URL opening in `src/lib/open.ts`, macOS/Wayland/X11/Windows stdin clipboard support in `src/lib/clipboard.ts`, `--ignore-scripts` on `upshift upgrade`, automatic `.upshift/.gitignore` generation, dirty-worktree guards on `rollback` and `fix`, safest-first `plan` sorting + `npm audit` memoization, `env:` hardening in `action.yml`, and awaited rollbacks + manifest updates across Python/Ruby/Go/Rust adapters.
4. **Corruption-proof, evidence-grounded `upshift fix`:** Replaced two-pass disk rewrites with an in-memory virtual-buffer pipeline (AST transforms first, sequential regex/literal transforms second, unified diff from original vs final buffer), grounded prompts in redacted release notes and optional `--error-file` / `--verify` / `--send-code` context, and added byte-exact `--rollback-on-fail`.

## Verification gates

| Gate | Command | Expected |
|---|---|---|
| Lint | `npm run lint` | 0 errors |
| Types | `npm run typecheck` | 0 errors |
| Format | `npm run format:check` | pass |
| Unit tests | `npm test` | 100% green |
| Build | `npm run build` | pass |
| Tarball audit | `npm run audit:tarball` | 0 findings (`package.json`, `README.md`, `LICENSE`, `dist/*`, `migrations/*` only) |
| Replay lab | `node tests/replay-lab/run.mjs` | 50/50 cases, 9/9 gates green |

### Cross-platform & CI coverage

- **GitHub Actions CI (`.github/workflows/ci.yml`):** Runs on `ubuntu-latest` across Node 22, Node 24, and a packed-tarball user-install smoke test on the minimum supported runtime, Node `20.17.0`.
- **macOS and Windows verification:** macOS (`Darwin arm64`) and Windows 11 (`win32 x64`, Node 24.4) were verified via dedicated unit tests (Windows `PATHEXT` / `.cmd` `ComSpec` resolution, `rundll32.exe` URL opening, `clip.exe` / `pbcopy` / Wayland / X11 stdin clipboard) and live tarball smoke runs.

### Offline unit test run (Linux)

```bash
unshare -rn sh -c 'ip link set lo up && npm run test:unit'
```

### What `audit:tarball` enforces

- **Allowlisted files only:** `package.json`, `README.md`, `LICENSE`, `dist/*.js`, `dist/*.d.ts`, `migrations/*.json`, and `migrations/README.md`.
- **Content rules:** Rejects private keys, npm/GitHub/AI/Stripe/AWS/Google/Slack/Tailscale tokens, JWTs, RFC1918 and CGNAT private IPs, `.ts.net` tailnet hosts, and `/home/...` or `/Users/...` paths.
- **Lifecycle wiring:** Runs automatically via `prepack` on every `npm pack` and `npm publish`.

## Before publishing the next version

- [ ] GitHub Actions CI (`ubuntu-latest` on Node 22, Node 24, and Node 20.17.0 runtime smoke test) is green on the pull request.
- [ ] Run the Release workflow manually on `main`, then verify with the post-release smoke tests in [docs/LAUNCH.md](docs/LAUNCH.md#3-after-the-release-smoke-tests).
