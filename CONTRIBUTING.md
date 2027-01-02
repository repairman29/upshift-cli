# Contributing to Upshift

Thanks for your interest in contributing to Upshift!

## Getting Started

1. Fork the repository
2. Clone your fork:
   ```bash
   git clone https://github.com/YOUR_USERNAME/upshift-cli.git
   cd upshift-cli
   ```
3. Install dependencies (development requires **Node.js 22.18+** for the build and test toolchain; the published CLI supports Node.js 20.17+):
   ```bash
   npm ci
   ```
4. Build and run locally:
   ```bash
   npm run build
   node dist/cli.js --help
   ```

## Project structure

```
src/
├── cli.ts           # CLI entry point
├── program.ts       # Commander command tree
├── commands/        # Subcommand definitions
└── lib/             # Core upgrade, rollback, scan, explain, fix, migrate, and AI logic
migrations/          # Bundled framework migration templates (JSON)
tests/replay-lab/    # 50-case offline breaking-upgrade replay benchmark
benchmarks/          # cold-start comparison with npm-check-updates and taze
```

## Running Tests and Quality Gates

```bash
npm run lint
npm run typecheck
npm run format:check
npm test
npm run build
npm run audit:tarball
npm run smoke:tarball
npm run audit:source
```

- **Docs guard (`src/docs.test.ts`):** Verifies that every Markdown file links only to the public `repairman29/upshift-cli` repository, all relative links and `#anchors` resolve, all `upshift <command>` examples use real commands and flags, and every visible CLI command is documented in `README.md`.
- **Replay lab (`npm run bench:replay`):** Replays 50 breaking upgrades offline against real npm and a loopback registry. Run `npm run bench:replay -- --check` after touching upgrade, rollback, or migration template code.
- **Tarball smoke test (`npm run smoke:tarball`):** Packs the build, installs it in an empty project with its own `HOME` and npm cache, and runs it. Needs the npm registry. Also runs before every publish.
- **Source audit (`npm run audit:source`):** Searches every tracked file, and every line and commit message in the history of your clone, for keys, private addresses and home paths. Unit tests run the tracked-files part. In tests, build fake keys at runtime instead of writing them out.
- **Merged-PR replay (`npm run bench:pr-replay`):** Runs the tests from each of the last 10 merged commits twice, on the merged code and with that commit's code put back to its parent, and fails if fewer than 75% of the code changes have a test that fails without them. Reads local git history only and does not measure CI results. Not part of CI.
- **Cold benchmark (`node benchmarks/cold-sota-bench.mjs`):** Compares the built CLI with npm-check-updates and taze in fresh containers and rewrites [benchmarks/RESULTS.md](benchmarks/RESULTS.md). Run it after changes that affect scan or upgrade speed. Not part of CI.

## Pull Request Guidelines

1. Create a focused branch for your fix or feature.
2. Add or update unit tests (for bugfixes, write a failing reproduction test first).
3. Update `README.md` or `docs/` if you add or change a command or flag.
4. Ensure all lint, typecheck, format, unit test, and tarball audit gates pass.

### Migration templates

Bundled migration templates live in `migrations/`. To add or improve one:

1. Create `migrations/<package>-<from>-<to>.json` following the schema in [migrations/README.md](migrations/README.md).
2. Templates with `find`/`replace` or `astTransform` steps are labeled `[codemod]` in `upshift migrate --list`; templates with manual steps and package bumps only are labeled `[guide]`.
3. `src/lib/migration-templates.test.ts` validates every shipped template automatically.

## License

By contributing, you agree that your contributions will be licensed under the [Apache-2.0 License](LICENSE).

## Releasing

Releases run through `.github/workflows/release.yml` (npm OIDC trusted publishing). Merging a version bump to `main` does not publish automatically:

1. Bump `version` in `package.json` and `package-lock.json`.
2. Add a dated `## <version> (YYYY-MM-DD)` section in `CHANGELOG.md`, and move everything under `Unreleased` into it. The publish guard refuses to publish while `Unreleased` has entries.
3. Merge to `main` (`scripts/publish-guard.mjs` intentionally blocks push-triggered publishes).
4. Trigger **Actions -> Release -> Run workflow** manually on `main` to publish with npm provenance and create the GitHub Release.
