# ESLint 8 → 9

**Target:** `eslint` 8.x → **9.39.5** (the `maintenance` dist-tag on 2026-12-12), with `@eslint/js`
9.39.5 to match.
**Official guide:** <https://eslint.org/docs/latest/use/migrate-to-9.0.0>
Config migration guide: <https://eslint.org/docs/latest/use/configure/migration-guide>

Read the [general protocol and gotchas](./README.md) first. This guide refers to them by number.

> **Pin the version.** `eslint@latest` is **10.x** (10.17.0 when this was written). Running `upshift
> upgrade eslint` without `--to` skips v9 entirely, and with it the `ESLINT_USE_FLAT_CONFIG=false` escape
> hatch that v10 removes. Always pass `--to 9.39.5`. `--to maintenance` doesn't work because the
> validator only allows a few dist-tags (README gotcha 4).

## The breaking changes that bite most

| # | Change | What breaks | Verified on fixture |
| --- | --- | --- | --- |
| 1 | **Flat config (`eslint.config.{js,mjs,cjs}`) is the default.** `.eslintrc.*` is ignored unless `ESLINT_USE_FLAT_CONFIG=false` is set. | With only `.eslintrc.json` present, `eslint src` stops applying your config. | Yes: `upshift upgrade eslint --to 9.39.5` with only `.eslintrc.json` failed the test gate and was rolled back automatically. |
| 2 | **`.eslintignore` is no longer read.** | Ignored paths (`dist/`, generated code) get linted. | Yes: `ESLintIgnoreWarning: The ".eslintignore" file is no longer supported`. |
| 3 | **`no-unused-vars` now defaults to `caughtErrors: "all"`.** | Every `catch (e) {}` where `e` isn't used becomes an **error**. | Yes: the same flat config and source passed on 8.57.1 and failed on 9.39.5 with `'e' is defined but never used`. |
| 4 | **`/* eslint-env */` comments are ignored in flat config.** | Globals they declared (`window`, `jest`, …) now trigger `no-undef`. v9 warns that v10 will report them as errors. | Yes: `/* eslint-env browser */` led to `'window' is not defined  no-undef` and an `ESLintEnvWarning`. |
| 5 | **Unused `eslint-disable` directives are reported** (`linterOptions.reportUnusedDisableDirectives` now defaults to `"warn"`). | A CI run with `--max-warnings 0` fails. | Yes: `Unused eslint-disable directive (no problems were reported from 'no-console')`. |
| 6 | **Node.js `^18.18.0 \|\| ^20.9.0 \|\| >=21.1.0` required** | Older CI images fail to install or run ESLint. | Yes: `npm view eslint@9.39.5 engines`. |
| 7 | **`eslint:recommended` changed.** It adds `no-constant-binary-expression`, `no-empty-static-block`, `no-new-native-nonconstructor` and `no-unused-private-class-members`, and drops formatting rules such as `no-extra-semi` and `no-mixed-spaces-and-tabs`. | New lint errors appear in code that hasn't changed. | From the official guide |
| 8 | **CLI changes.** `--no-eslintrc` became `--no-config-lookup`. `--rulesdir` and `--resolve-plugins-relative-to` were removed. Several formatters (`compact`, `unix`, `junit`, `checkstyle`, `tap`, …) moved to separate packages. | `lint` scripts and CI invocations error out. | From the official guide |
| 9 | **Rule API.** `context.getScope()`, `context.getAncestors()`, `context.getSourceCode()` and similar were removed or deprecated in favour of `context.sourceCode.*`. Function-style rules were dropped. | Custom or old third-party plugins crash at load time or lint time. | From the official guide |

## Step 0: prerequisites

```bash
git switch -c upgrade/eslint-9
echo ".upshift/" >> .gitignore
node --version            # must satisfy ^18.18.0 || ^20.9.0 || >=21.1.0
```

**The test gate must run the linter.** Upshift decides whether to keep the bump by running your `test`
script, or `testCommand` from `.upshiftrc.json`. If your tests don't run ESLint, the gate can't see
breaking changes 1–5. Either make `"test"` run lint, or:

```jsonc
// package.json
"scripts": { "verify": "eslint . --max-warnings 0 && vitest run" }
// .upshiftrc.json: one command, no shell operators (README gotcha 8)
{ "testCommand": "npm run verify" }
```

Check the plugin ecosystem before starting. Every plugin and shareable config in your `.eslintrc` needs a
release that supports ESLint 9 and flat config. For example, TypeScript projects need `typescript-eslint`
v8 or later. For a plugin that still uses the old rule API, wrap it with `fixupPluginRules` from
`@eslint/compat`.

## Step 1: land on ESLint 8.57.1

8.57 is the last v8 release. **Verified:** it automatically uses `eslint.config.mjs` whenever that file
exists, even if `.eslintrc.*` is still there. So you can validate your new config on v8 **before** the
major bump.

```bash
upshift upgrade eslint --to 8.57.1 -y
git commit -am "chore: eslint 8.57.1"
```

## Step 2: pre-flight (read-only)

```bash
upshift plan
upshift explain eslint --risk --from 8.57.1 --to 9.39.5
upshift changelog eslint --from 8.57.1 --to 9.39.5 --limit 20
upshift upgrade eslint --to 9.39.5 --dry-run     # shows the npm command and test command; writes a backup snapshot (README gotcha 3)
upshift migrate eslint --dry-run                 # bundled eslint-8-9 template: prints the manual steps and the pinned 9.39.5 bumps; config migration stays manual (Step 3)
```

## Step 3: write a flat config that runs on both v8.57 and v9

This is the step that makes the upgrade safe to roll back. You build a config that is **valid on the
version you're on now**, commit it and prove it works, and only then bump.

### 3a. Generate a starting point

```bash
npx @eslint/migrate-config .eslintrc.json      # also handles .eslintrc.js / .yml
```

> **Verified caveat:** `@eslint/migrate-config` 3.x generates `import { defineConfig, globalIgnores } from
> "eslint/config"`, which **only exists in ESLint 9.22 and later**. That file can't run on 8.57, so you
> can't validate it before the bump. It also wraps legacy presets in `FlatCompat` (`@eslint/eslintrc`).
> Use the output as a reference and write the portable form below.

### 3b. Portable `eslint.config.mjs` (plain array, no `eslint/config` helpers)

```js
import js from "@eslint/js";
import globals from "globals";

export default [
  // replaces .eslintignore (breaking change 2)
  { ignores: ["dist/**", "coverage/**"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node }, // replaces "env": { "node": true } and /* eslint-env */ comments
    },
    rules: {
      // Keep v8 behaviour across the bump (breaking change 3). Tighten to "all" in a follow-up PR.
      "no-unused-vars": ["error", { caughtErrors: "none" }],
    },
  },
];
```

Add the new devDependencies yourself with `-D`. `upshift upgrade` would add packages that aren't already
installed to `dependencies` (README gotcha 13). `@eslint/js` must match your **current** major:

```bash
npm install -D @eslint/js@8.57.1 globals@15
```

### 3c. Prove the flat config on v8, then remove the legacy files

```bash
npx eslint .                                     # Verified: 8.57.1 picks up eslint.config.mjs automatically
git rm .eslintrc.json .eslintignore
# Replace any /* eslint-env … */ comments with config globals or /* global … */ comments (breaking change 4)
grep -rn "eslint-env" src
# Update CLI flags in package.json scripts and CI (breaking change 8)
grep -rnE -- "--no-eslintrc|--rulesdir|--resolve-plugins-relative-to|-f (compact|unix|junit|checkstyle|tap)" package.json .github 2>/dev/null
git add -A && git commit -m "chore: flat config (validated on eslint 8.57.1)"
```

From this commit on, both 8.57.1 and 9.x lint with the same `eslint.config.mjs`. Your normal test gate
has now run the new config on v8, so the bump in Step 4 only changes the ESLint version.

## Step 4: the version bump (test-gated)

```bash
upshift upgrade eslint --to 9.39.5 -y
upshift upgrade @eslint/js --to 9.39.5 -y
npx eslint --version                    # v9.39.5
git commit -am "feat: eslint 9.39.5"
```

**Verified results on the fixture:**

- Without Step 3 (only `.eslintrc.json`): Upshift printed `Tests failed after upgrading eslint.`, then
  `Rolled back to the previous state (package.json and lockfile restored).`, and the git tree was clean
  again.
- With the portable config but **without** the `caughtErrors: "none"` pin: the bump was rolled back
  because `catch (e)` failed `no-unused-vars`.
- With the full Step 3: both bumps passed (`Tests passed.` / `Upgrade complete`). `devDependencies`
  became `"eslint": "^9.39.5", "@eslint/js": "^9.39.5"`, with a caret added (README gotcha 12).

TypeScript projects should also bump `typescript-eslint` (8.75.0 is `latest`) and every `eslint-plugin-*`
to its flat-config-compatible major. Do them one at a time, each with `upshift upgrade <pkg> --to <exact> -y`.

## Step 5: optional follow-ups (separate PRs)

- Remove the `caughtErrors: "none"` pin and fix the reported `catch` bindings, using `catch {}` where the
  error isn't needed.
- Run `npx eslint . --fix` to clear unused `eslint-disable` directives (breaking change 5).
- Once you're on ≥ 9.22, you can switch to `defineConfig()` from `eslint/config`.
- Before going to ESLint 10: delete any remaining `/* eslint-env */` comments (v10 reports them as errors)
  and confirm nothing sets `ESLINT_USE_FLAT_CONFIG=false`.

## Rollback, step by step

| You're at | How to get back | Notes |
| --- | --- | --- |
| `upgrade eslint` failed tests | Nothing to do: Upshift already rolled back | **Verified**: `package.json` and the lockfile were restored. |
| v9 installed and committed, but CI breaks | `git revert <bump-commit> && npm ci` | The flat config from Step 3 still works on 8.57.1, so reverting the bump alone is enough. |
| v9 installed, not committed | `upshift rollback --list`, then `upshift rollback --yes` | Restores the newest backup. Check `--list` first if you ran `--dry-run` since then (README gotcha 3). |
| Emergency: keep v9 but use the old config | `ESLINT_USE_FLAT_CONFIG=false npx eslint .` with `.eslintrc.*` restored from git | **Verified**: works on 9.39.5 and prints an `ESLintRCWarning` that support is removed in v10.0.0. Use it only as a short-term bridge. |
| Config edits (`eslint.config.mjs`, deleted `.eslintrc`) | `git checkout <sha> -- .eslintrc.json .eslintignore eslint.config.mjs` | `upshift rollback` never restores config or source files (README gotcha 1). |

## Verification checklist

- [ ] `npx eslint --version` reports `v9.39.5`, and `@eslint/js` is also 9.39.5.
- [ ] No `ESLintIgnoreWarning`, `ESLintRCWarning` or `ESLintEnvWarning` in the output of `npx eslint .`.
- [ ] `npx eslint --print-config src/index.js` shows the rules and globals you expect.
- [ ] Nothing under your ignored paths (`dist/`, `coverage/`) shows up in the output of `npx eslint .`.
- [ ] CI uses Node ≥ 18.18 and the updated CLI flags and formatters.
- [ ] Editor integrations (VS Code ESLint extension 3.x or later) pick up `eslint.config.mjs`.

## References

- Migrate to v9.0.0: <https://eslint.org/docs/latest/use/migrate-to-9.0.0>
- Configuration migration guide: <https://eslint.org/docs/latest/use/configure/migration-guide>
- `@eslint/migrate-config`: <https://www.npmjs.com/package/@eslint/migrate-config>
- `@eslint/compat` (`fixupPluginRules`): <https://www.npmjs.com/package/@eslint/compat>
- This repo's own flat config, as a working example: [`eslint.config.mjs`](../../eslint.config.mjs)
