# Framework migration guides

Step-by-step guides for upgrading to a new major version of a framework with Upshift. Each one names the
real breaking changes, gives an upgrade order you can roll back at every step, and says exactly which
parts Upshift automates and which you have to do by hand.

| Guide | From → To | Target versions | Automation level |
| --- | --- | --- | --- |
| [React 18 → 19](./react-18-to-19.md) | `react`/`react-dom` 18.x → 19.x | 18.3.1 → 19.3.1 | Bundled `react-18-19` template + custom template + manual fix-ups |
| [ESLint 8 → 9](./eslint-8-to-9.md) | `eslint` 8.x → 9.x | 8.57.1 → 9.39.5 | Bundled `eslint-8-9` template (checklist + pinned bumps); config migration is manual; the version bump is test-gated by Upshift |
| [Tailwind CSS 3 → 4](./tailwind-3-to-4.md) | `tailwindcss` 3.x → 4.x | 3.4.19 → 4.3.5 | Official `@tailwindcss/upgrade` tool + Upshift pre-flight, leftovers template, git rollback |

> These are guides for upgrading *your* project's frameworks with the CLI. They are separate from the JSON
> templates in [`/migrations`](../../migrations/README.md), which `upshift migrate` loads.

## How these guides were verified

Every `upshift` command and flag in these guides comes from the command definitions in `src/commands/*.ts`.
Every behaviour described ("rollback restores X", "this flag is ignored") comes from `src/lib/*.ts` and was
checked by running the built CLI (`node dist/cli.js`, v0.5.7, commit `3563e7f`) against throwaway fixture
projects with Node 22 and npm 10.9.9. Versions were read from the npm registry on 2026-12-12. v0.5.8 fixed
several of the gotchas below; each one says what changed, and the fixes were verified on fixtures and in
unit tests.

When this guide says **Verified**, that output was seen on a fixture run. Statements about the
frameworks themselves link to their official upgrade guides.

## What Upshift does (and doesn't do) in a major upgrade

| Command | What it actually does | Source |
| --- | --- | --- |
| `upshift scan` | Lists outdated or vulnerable dependencies. | `src/commands/scan.ts` |
| `upshift plan [--mode all\|minor\|patch] [--json]` | Puts pending upgrades in a recommended order, with a risk level for each. | `src/commands/plan.ts` |
| `upshift explain <pkg> --risk --from <v> --to <v>` | Rates the risk as low, medium or high and lists the reasons. Free. | `src/commands/explain.ts` |
| `upshift explain <pkg> --ai` | AI analysis of breaking changes. Free & unmetered with your own API key or local model (1 credit on optional Hosted AI). | `src/commands/explain.ts` |
| `upshift changelog <pkg> --from <v> --to <v> [--limit n]` | Fetches GitHub release notes between two versions. | `src/commands/changelog.ts` |
| `upshift upgrade <pkg> --to <version> [-y] [--dry-run] [--cwd <path>]` | Backs up `package.json` and the lockfile, installs the new version, runs your tests and **rolls back automatically if they fail**. | `src/lib/upgrade.ts` |
| `upshift migrate <pkg> [--template <id> \| --template-file <path>] [--dry-run] [--list]` | Literal find/replace across `.js .ts .jsx .tsx .mjs .cjs` files, plus a printout of the package bumps the template expects. | `src/lib/migrate.ts` |
| `upshift rollback --yes` / `upshift rollback -i` / `upshift rollback --list` | Restores `package.json` and the lockfile from `.upshift/backups/<timestamp>/`, then reinstalls. | `src/lib/rollback.ts` |
| `upshift fix <pkg> [--dry-run] [-y]` | AI-suggested code edits. Free & unmetered with your own API key or local model (3 credits on optional Hosted AI). Has no `--cwd` option, so run it from the project root. | `src/commands/fix.ts` |

## The protocol all three guides use

1. **Start from a clean git tree on a dedicated branch.** Upshift's backups cover only `package.json` and
   the lockfile. Git is what protects your source files (see the gotchas below).
2. **Add `.upshift/` to `.gitignore`** so that backups never end up in a commit.
3. **Make sure tests can catch the breakage.** Upshift runs the `test` script from `package.json`, or the
   `testCommand` in `.upshiftrc.json`. The test step decides whether an upgrade is kept or rolled back.
   Point it at a script that builds and lints as well as running unit tests (see the `testCommand` gotcha).
4. **Get to the newest release of your current major first.** Deprecation warnings there tell you what is
   about to break.
5. **Run the pre-flight read-only commands**: `plan`, `explain --risk`, `changelog`, and `--dry-run` on
   both `migrate` and `upgrade`.
6. **Change one thing at a time and commit after each green step**, so that every commit is a rollback
   point (`git reset --hard <sha> && npm ci`).
7. **Run the test-gated bump**: `upshift upgrade <pkg> --to <exact-version> -y`.
8. **Verify beyond the tests**: build output, a visual check, type-check, lint.

## Gotchas found in the source (read these before your first major upgrade)

These were each reproduced on a fixture project with v0.5.7. Entries marked **Fixed in 0.5.8** describe the
current behaviour.

1. **`upshift rollback` restores dependencies only.** It copies `package.json` and the lockfile back from
   the newest folder in `.upshift/backups/`, then runs `npm install`, `yarn install` or `pnpm install`.
   Source changes made by `upshift migrate`, by codemods or by hand are **not** backed up. Undo those
   with git.
2. **Rolling back one step of a multi-package upgrade.** **Fixed in 0.5.8 for npm lockfiles:** after
   `upgrade react` and then `upgrade react-dom`, the newest backup holds `react@19 + react-dom@18`, which
   `npm install` refuses with `ERESOLVE`. `rollback` now checks the backed-up `package-lock.json` for peer
   mismatches, explains them and restores the newest older backup that is consistent (automatically with
   `--yes`, after a prompt otherwise). Backups also record which upgrade they were taken before, so
   `rollback --list` shows what each one undoes. yarn and pnpm lockfiles aren't checked: there, pick the
   older backup with `upshift rollback -i` or run `git restore package.json <lockfile>` and reinstall.
3. **`upgrade --dry-run` writes nothing.** **Fixed in 0.5.8:** v0.5.7 saved a backup on every dry run, so a
   later `rollback --yes` could restore a snapshot that matched the current state. The dry run now only
   reports what it would do, including the backup files it would take. Backups are created only when an
   upgrade is actually applied.
4. **`--to` only accepts exact versions or a few dist-tags.** The validator (`versionSchema` in
   `src/lib/validate.ts`) accepts `latest|next|beta|alpha|rc|canary` or a value matching `\d+\.\d+…`.
   It rejects `^19.0.0`, `19.x`, `19` and tags such as `maintenance`. Use an exact version such as
   `--to 19.3.1`. Since 0.5.8 the bundled templates print exact versions only, and `migrate` won't print a
   range from a custom template as a runnable command.
5. **Without `--to`, the upgrade goes to `latest`, which may be a newer major than you want.** For
   example, `eslint@latest` is 10.x. Since 0.5.8, when `latest` skips whole majors `upgrade` warns, names
   them, prints the exact command for the next major (`upshift upgrade eslint --to 9.39.5`) and says so
   in the approval prompt. It still goes to `latest` if you go ahead, so always pin `--to` for major
   migrations.
6. **`--skip-tests` turns off the test gate.** **Fixed in 0.5.8:** v0.5.7 ignored it for npm, yarn and pnpm
   single-package upgrades. It is now honoured everywhere, and the upgrade warns that nothing will be
   rolled back automatically. Don't use it for the major bumps in these guides: the test gate is what
   rolls a bad bump back.
7. **Major bumps need either `-y` or an interactive terminal.** If `approval.mode` is `prompt` (the
   default) and stdin isn't a TTY, the upgrade exits with `Major upgrade requires approval`. Use `-y` in
   CI and scripts.
8. **`testCommand` is split on whitespace and run without a shell.** So `"npm run build && npm test"`
   doesn't work. Define a single script (`"verify": "npm run build && npm run lint && npm test"`) and set
   `"testCommand": "npm run verify"` in `.upshiftrc.json`.
9. **`migrate`'s `find`/`replace` steps are literal substring replacement, not AST rewriting.** (Since
   0.5.8, steps with an `astTransform`, such as the React `createRoot` step, use an AST codemod instead.)
   A literal step replaces every occurrence in every JS/TS file under the project, skipping only
   `node_modules`, `.git` and `dist`. It *will* rewrite
   files in `build/`, `.next/`, `coverage/` and vendored code. A find string that is a prefix of another
   token will corrupt that token too. Always `--dry-run` first and review `git diff`.
10. **Template auto-detection picks the first match.** `upshift migrate react` with no `--template` uses
    the first template found for `react`. Once you add your own templates, always pass `--template <id>`
    or `--template-file <path>`.
11. **Project-local templates are read from `./migrations/` relative to the directory you run the command
    in**, not from `--cwd`. Run `upshift migrate` from the project root.
12. **`npm install pkg@x.y.z` writes a caret range**, so an exact `"eslint": "8.57.1"` becomes
    `"eslint": "^9.39.5"`. The package stays in `devDependencies` if it was there. Re-pin by hand if your
    repo requires exact versions.
13. **Packages that aren't in `package.json` yet are added as `dependencies`.** `upshift upgrade
    @eslint/js` on a project that doesn't have it runs `npm install @eslint/js`, not `npm install -D`.
    Add new dev tooling with your package manager directly (`npm install -D …`) and commit it as its own
    step.

## Writing your own template for a guide

Each guide includes a small JSON template for the safe mechanical rewrites. You can use one in two ways:

```bash
# One-off: path is relative to --cwd (or absolute)
upshift migrate --template-file ./upgrade-templates/react-19-extras.json --dry-run

# Project-local: drop it into ./migrations/ and it is listed with the bundled templates
mkdir -p migrations && cp react-19-extras.json migrations/
upshift migrate react --list
upshift migrate react --template react-19-extras --dry-run
```

The schema is the `MigrationTemplate` type in `src/lib/migrate.ts`: `name`, `description`, `from`, `to`,
`package`, and `steps[]`. Each step is one of `{ id, description, find, replace }`, `{ id, description,
package, version }` (an exact version: `--to` rejects ranges), `{ id, description, astTransform }` (an AST
codemod, see `src/lib/codemod.ts`), or `{ id, description, note }` for a manual step. The full rules are in
[`/migrations/README.md`](../../migrations/README.md).
