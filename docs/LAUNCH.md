# v0.6.0 launch checklist

This is the release runbook for `upshift-cli` 0.6.0. What ships is in the [CHANGELOG](../CHANGELOG.md). In short, scheduled upgrades now work on fresh CI checkouts, in pnpm and Yarn 2+ monorepos, and with linters and compilers excluded, and a broken run never exits `0`.

Publishing is automatic. [`release.yml`](../.github/workflows/release.yml) publishes to npm with trusted publishing (OIDC) when a `package.json` version that isn't on npm yet reaches `main`. It then tags the commit and creates a GitHub Release from the matching CHANGELOG section. **Don't run `npm publish` by hand.**

## 1. Before the release PR

- [ ] `main` is green: CI's lint + unit tests (Node 22 and 24) and the installed-CLI check on Node 20.17.
- [ ] Locally, on a clean checkout of `main`:

  ```bash
  npm ci
  npm run lint          # 0 errors
  npx tsc --noEmit -p .
  npm run format:check
  npm run test:unit
  npm run build
  ```

- [ ] Every user-facing change since 0.5.9 is in the `## 0.6.0 (unreleased)` section of `CHANGELOG.md`.
- [ ] README examples still match the CLI. `src/docs.test.ts` fails on unknown commands or flags in any `upshift …` example and on broken links.
- [ ] The weekly dogfood run ([`upshift-weekly-upgrade.yml`](../.github/workflows/upshift-weekly-upgrade.yml), `workflow_dispatch`) behaves as expected. It builds the CLI from the checkout and runs `upshift upgrade --all-minor --isolate`, so it always exercises the code on `main`.

### Rehearsal results (2026-12-31, commit `9e87ed7`)

The 0.6.0 tarball was built from a scratch copy with the version bumped, installed next to 0.5.9 from npm, and run on small fixtures (lockfile only, except the Stripe case, which was installed; Node 22.24, pnpm 10.28, Yarn 4.19).

| Case | 0.5.9 | 0.6.0 |
|---|---|---|
| npm workspace package, never installed: `scan --json` | nothing outdated, exit `0` | finds `chalk` 4.1.2 → 6.0.1, exit `0` |
| Yarn 4 workspace: `scan --json` | `OUTDATED_FAILED`, exit `1` | finds `chalk`, exit `0` |
| Yarn 4 workspace: `upgrade --all-minor --dry-run` | "All dependencies are up to date!", exit `0` | reports the outdated major, exit `0` |
| Registry unreachable: `upgrade --all-minor --yes` | "No minor updates available", exit `0` | `ECONNREFUSED`, exit `1` |
| Registry unreachable: `debt --json` | zero debt, exit `0` | `OUTDATED_FAILED`, exit `1` |
| `upgrade --all --isolate` with a Stripe peer conflict | leaves a lockfile `npm ci` rejects; blocks a safe `semver` upgrade | reverts the conflicts, lands `semver`, `npm ci` passes |
| pnpm workspace with `catalog:`: `scan --json` | works, ignores the root `exclude` | works, honours the root `exclude` |

The rehearsal also found that dating the CHANGELOG heading broke a link in this file and failed the unit tests. That is fixed, and `src/docs.test.ts` now guards against it.

## 2. The release PR

One PR, and nothing else in it. These commands (macOS or Linux, from a clean clone) do steps 1 to 3 and open it:

```bash
git fetch origin && git switch -c release/0.6.0 origin/main
npm version 0.6.0 --no-git-tag-version
perl -pi -e "s/^## 0\\.6\\.0 \\(unreleased\\)/## 0.6.0 ($(date +%F))/" CHANGELOG.md
git commit -am "chore(release): 0.6.0"
git push -u origin release/0.6.0
gh pr create --fill
```

What they do:

1. Set `"version": "0.6.0"` in `package.json` and in `package-lock.json` (`npm version` updates both).
2. In `CHANGELOG.md`, change `## 0.6.0 (unreleased)` to `## 0.6.0 (YYYY-MM-DD)`. The release job copies the text under the `## 0.6.0` heading into the GitHub Release.
3. Title: `chore(release): 0.6.0`.

Merging it starts the release. If the npm step fails with E404/E403, the trusted publisher is missing or misconfigured: see the error text in the job log, fix it on npmjs.com, then re-run the workflow from the Actions tab.

## 3. After the release: smoke tests

Run these in throwaway clones without `node_modules`, so they test the fresh-checkout path the workflow uses.

```bash
npx upshift-cli@0.6.0 --version                 # 0.6.0
npx upshift-cli@0.6.0 doctor
```

| Project | Commands | Expect |
|---|---|---|
| npm app | `upshift scan --json`, `upshift debt --json` | `current` filled from `package-lock.json` (`currentSource: "lockfile"`), no `undefined` |
| pnpm workspace with `catalog:` | `upshift scan --cwd packages/<name>` | versions per package; `catalog:` resolved; `workspace:*` not listed |
| Yarn 4 workspace | `upshift scan --cwd packages/<name>`, `upshift upgrade --all-minor --dry-run --cwd packages/<name>` | outdated list instead of `OUTDATED_FAILED`; vulnerabilities "unavailable" |
| Any, with `.upshiftrc.json` `{"exclude": ["typescript", "@types"]}` at the root | `upshift plan --json --cwd packages/<name>` | excluded packages under `excluded`, not in `steps` |
| npm app, registry unreachable (`npm_config_registry=http://127.0.0.1:9`) | `upshift upgrade --all-minor --yes`; `echo $?` | `1` and `OUTDATED_FAILED`, never "All dependencies are up to date!" |

Then check:

- [ ] The GitHub Release `v0.6.0` exists and its notes match the CHANGELOG section.
- [ ] The npm page shows 0.6.0 with provenance.
- [ ] The next weekly dogfood run (or a manual `workflow_dispatch`) completes on 0.6.0.

## 4. If something is wrong

- **Bad release:** fix forward with 0.6.1 (same PR flow). Don't `npm unpublish`. If 0.6.0 is harmful, mark it with `npm deprecate upshift-cli@0.6.0 "<reason>; use 0.6.1"`, which needs npm owner rights.
- **Docs-only mistakes:** fix on `main`. The README on npm updates with the next release.

## Exit-code contract (what scheduled jobs rely on)

| Command | `0` | `1` |
|---|---|---|
| `upgrade --all/--all-minor/--all-patch` | everything planned landed, nothing to do, everything excluded, or `--dry-run` | an install or test failed, refused (no TTY and no `--yes`), outdated check failed, invalid flags |
| `scan`, `debt`, `plan` | the command ran, whether or not anything is outdated | the outdated check failed (`scan`/`debt --json`: one `{"error":{...}}` document; `plan --json`: error on stderr, nothing on stdout), invalid flags or `--mode` |

With `--isolate`, `1` can leave passing upgrades applied, and `--report` is still written. These codes are pinned by `src/commands/exit-codes.test.ts`.
