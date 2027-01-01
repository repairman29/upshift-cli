# Test depth ledger

A passing suite proves exactly what it asserts and nothing more. This ledger
names, for every suite, its depth tier AND its known gaps - so "tests pass"
never silently overstates what was verified. It updates in the same commit as
the suites it describes.

Tiers: **D1** smoke (it runs / sane shape) · **D2** happy path (real flow,
state asserted) · **D3** edges (failure modes, boundaries, idempotence) ·
**D4** adversarial (concurrency, malformed/abusive input).

## Where tests run

CI (added 2026-08-02, this repo previously had **no workflows**): lint + unit
tests + build + `--version` smoke on every push/PR. The corpus sweep
(`npm run test:corpus`) is manual. The full end-to-end harness (CLI commands
against fixtures, browser tests for the website) runs in the upstream
development repository before releases are published here - a green checkout
of THIS repo has been unit-tested and smoke-built, not e2e'd.

## Suites

| Suite | Depth | What it actually proves | Gaps |
|---|---|---|---|
| `src/lib/validate.test.ts` (16) | D3–D4-lite | input schemas reject empties, oversize names, shell metacharacters, null-byte paths, non-UUID org ids; `validateOrExit` exits 1 on failure | rejection lists are enumerated, not fuzzed; no unicode-normalization cases; schemas tested in isolation, not at the CLI boundary |
| `src/lib/config.test.ts` (23) | D2–D3 | testCommand string/array forms, cwd cache isolation, file precedence, malformed file warning & fallthrough, nested merges (approval, upgradePolicy, registry), defaultMode passthrough | value validation (no schema checks on fields); env-var expansion of registry.token; concurrency / cache invalidation across process boundaries |
| `src/lib/credits.test.ts` (9) | D2–D3 | balance init/add/reset/consume; insufficient balance exits 2; org-remote consume path + per-user fallback (fetch mocked) | **fixed 2026-08-02: the suite previously deleted the REAL `~/.upshift/credits.json` of whoever ran `npm test`** - now redirected to a temp HOME; concurrent consumes (file race) untested; remote path is mock-only |
| `src/lib/package-manager.test.ts` (31) | D2–D3 | detection precedence (pnpm>yarn>npm>bare package.json), outdated parsers (npm/yarn/pnpm) and exit code allowlists, audit fix rejection, command/lockfile helpers, `getAddArgs` keeps exact/~ ranges and devDependency placement across npm/yarn/pnpm, `installPackage` passes them through | workspace-monorepo detection in monorepo.ts untested; parsers tested on hand-written fixtures |
| `src/lib/version-bump-kind.test.ts` (4) | D2 | semver bump classification | pre-release/build-metadata edge tags untested |
| `src/lib/audit-log.test.ts` (5) | D2 | audit entries written/read | log rotation/corruption recovery untested |
| `src/lib/notifications.test.ts` (12) | D2–D3 | payload formatting (Slack, Discord, generic webhook), non-2xx status and thrown fetch failure capture, multi-channel resilience, pure scan and upgrade notification helpers | real Slack/Discord endpoints, retries, the scan path in runNotify (:110-138) |
| `src/lib/rollback.test.ts` (11) | D2–D3 | package manager reinstall matching restored lockfile (npm, yarn, pnpm), lexically latest stamp resolution, missing backups dir handling, non-TTY terminal exit without --yes, clean all confirmation flags, listBackups output | a real install, interactive select flows beyond one mocked choice, concurrent rollbacks, the in-upgrade rollback path (upgrade.ts:290-310) |
| `src/lib/batch-upgrade.test.ts` (17) | D2–D3 | target selection (exact pins, missing `current` on fresh checkouts, latest-is-major fallback to wanted, same-version drop, all/minor/patch), failure-reason extraction, exit codes; `runBatchUpgrade` against a fake npm: `--isolate` keeps passing upgrades and restores package.json for the failing one, whole-batch rollback without it, install failure recorded with reason, dry-run installs nothing, non-TTY without `--yes` refuses, report file matches return value | the package manager is faked (`runCommand` mocked), so real npm/yarn/pnpm save behavior is verified only by the manual runs recorded in the PR; Python/Ruby/Go batch paths not exercised; `upgradePolicy.blockRisk` filter untested |
| `src/commands/pr-description.test.ts` (3) | D2 | `--from-report` markdown: upgraded table, held-back reasons (flattened, pipes escaped), testing note per outcome, empty run, title override; report v1 validation | the scan-based (pending) description path is untested |
| `tests/corpus` + `scripts/corpus-smoke.mjs` | scenario, manual | scan behavior across a corpus of real-world repos | no schedule - runs only when someone remembers; no committed pass/fail ledger |
| `src/docs.test.ts` (24) | D3 | every tracked `*.md` (README, CONTRIBUTING, CHANGELOG, DEPTH, migrations/, any docs/) links only to the public `repairman29/upshift-cli` repo (also package.json, action.yml, non-test `src/`); relative links and `#anchors` resolve; README badges name this package/repo and an existing workflow; Install shows `npx upshift-cli@latest` and the Node minimum matching `engines.node` and doctor's `MIN_NODE_VERSION`; every `upshift …` example in code blocks/inline code uses a real command and flag (checked against `createProgram()`); README lists every command. Self-tests prove each check fails on a planted regression | external URLs are not fetched (no network in unit tests), so a dead third-party or upshiftai.dev link passes; positional arguments and flag values are not validated; only `upshift`/`npx upshift-cli` invocations are recognised |
| `src/release-candidate.test.ts` (17) | D3 | the real `publish-guard.mjs` refuses push-triggered, local and non-`main` publishes and is first in `prepublishOnly`; the real `audit-tarball.mjs` rejects planted tokens, private addresses, home paths, unexpected files, symlinks and missing files in fixture tarballs without printing the match; version, lockfile, dated CHANGELOG heading and Apache-2.0 agree | the audit matches known token formats only; the real tarball is audited by `prepack` (CI packs it), not by this suite; no real publish is exercised |
| `src/lib/migrate.test.ts` (7) | D2–D3 | shipped templates schema & step validity, stem/name lookup and rejection, custom file loading & error cases, applyTemplate dry-run & directory skips | `--submit` network path untested; real codemods on real projects untested; `--template-file` resolution beyond one case untested |

## Honest state

Unit coverage of validation and credit logic is genuinely D2–D3. What this
repo cannot see: `upshift upgrade`'s mutating behavior against a real package manager (batch mode is covered against a fake npm only),
multi-language scan paths, and anything requiring the platform API (remote
credits are tested against mocks only). Treat local green as "the logic
units hold", not "the CLI is release-verified" - release verification happens
upstream before publish.
