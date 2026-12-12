# Migration templates

Templates for major framework/library upgrades. Used by `upshift upgrade` and `upshift fix` to suggest or apply codemods.

**Hero path:** I prioritize **React** and **Next.js** templates first; other entries below are valuable but may lag behind Node/React in real-world testing.

## Included

- **react-18-19** - React 18 → 19 (createRoot/hydrateRoot from `react-dom/client` via AST codemod; react + react-dom) - **primary hero template**
- **next-13-14** - Next.js 13 → 14 (metadata check, next + react-dom versions) - **primary hero template**
- **vue-2-3** - Vue 2 → 3 (createApp, `.mount`, vue-router 4)
- **angular-16-17** - Angular 16 → 17 (`ng update @angular/core@17 @angular/cli@17`; Angular packages can't be bumped one at a time)
- **typescript-4-5** - TypeScript 4 → 5 (typescript, tslib package bumps)
- **jest-28-29** - Jest 28 → 29 (jest, jest-environment-jsdom; see upgrade guide for snapshot/API changes)
- **eslint-8-9** - ESLint 8 → 9 (pinned to 9.39.5 because `eslint@latest` is 10.x; 8.57.1 stepping stone, flat config, @eslint/js)
- **vite-4-5** - Vite 4 → 5 (vite, @vitejs/plugin-react; Node 18+, ESM config; see official migration guide)

## Contributing a template

1. Add a JSON file: `migrations/<ecosystem>-<from>-<to>.json` (e.g. `next-13-14.json`).
2. Schema:
   - `name`: short id
   - `description`: human-readable
   - `from` / `to`: version range (e.g. `"18.x"`, `"19.x"`)
   - `package`: main package name
   - `steps`: array of `{ id, description, find?, replace?, package?, version?, astTransform?, note? }`. Each step is one of:
     - **find/replace**: a literal string replacement in JS/TS source files. It can't reorder arguments or add imports.
     - **astTransform**: a structured codemod (see `src/lib/codemod.ts`), for rewrites such as `ReactDOM.render(el, c)` → `createRoot(c).render(el)` that need argument reordering or a new import. Leave out `find`/`replace` on these steps.
     - **package + version**: printed as `upshift upgrade <package> --to <version>`. `version` must be an exact version (e.g. `"19.3.1"`) or a dist-tag, because `--to` rejects ranges such as `^19.0.0`. List peer-coupled packages in a working order (e.g. `react` before `react-dom`).
     - **manual** (only `note`): an instruction the user must follow, such as `ng update`.
   - `note` (optional, template-level): shown after the steps.
   - `links`: URLs to official upgrade guides
   - `src/lib/migration-templates.test.ts` checks every shipped template against these rules.
3. Open a PR; see [CONTRIBUTING.md](../CONTRIBUTING.md#migration-templates).

## Usage

- **List templates:** `upshift migrate <package> --list` (e.g. `upshift migrate react --list`, `upshift migrate @angular/core --list`, `upshift migrate typescript --list`)
- **Apply template:** `upshift migrate react` or `upshift migrate next --template next-13-14` or `upshift migrate @angular/core --template angular-16-17`
- **Custom template:** `upshift migrate <package> --template-file path/to/my-migration.json` - load a JSON file with the same schema (package, steps, from, to, description, links). Path is relative to `--cwd` or absolute.
- **Dry run:** `upshift migrate react --dry-run` to see what would be changed without modifying files
- `upshift explain <pkg> --ai` is **most capable on Node**; Python/Ruby/Go may have scan-oriented or lighter explain paths (1 credit when AI runs). Templates align with **Node** packages unless noted.
