# React 18 → 19

**Target:** `react` and `react-dom` 18.x → **19.3.1** (`latest` on 2026-12-12), plus `@types/react` and
`@types/react-dom` 19.x if you use TypeScript.
**Official guide:** <https://react.dev/blog/2024/04/25/react-19-upgrade-guide>

Read the [general protocol and gotchas](./README.md) first. This guide refers to them by number.

## The breaking changes that bite most

| # | Change | What breaks | How to find it |
| --- | --- | --- | --- |
| 1 | `ReactDOM.render`, `ReactDOM.hydrate`, `unmountComponentAtNode` and `findDOMNode` removed from `react-dom` | Your app's entry point. **Verified:** on 19.3.1 all four are `undefined` on `require('react-dom')`. | `grep -rnE "ReactDOM\.(render\|hydrate\|unmountComponentAtNode\|findDOMNode)\|from 'react-dom'" src` |
| 2 | `createRoot` and `hydrateRoot` exist only in `react-dom/client` | Code that calls `ReactDOM.createRoot` on the default `react-dom` import throws `TypeError: ReactDOM.createRoot is not a function`. **Verified** on 19.3.1. | Search for `ReactDOM.createRoot` and `ReactDOM.hydrateRoot` |
| 3 | `react-dom/test-utils` cut down to a deprecated `act` re-export; `act` now comes from `react` | `renderIntoDocument`, `Simulate` and the rest are gone. **Verified:** `Object.keys(require('react-dom/test-utils'))` is `['act']`. | `grep -rn "react-dom/test-utils" src` |
| 4 | `propTypes` and `defaultProps` are ignored on **function** components | Props silently become `undefined`. Use ES default parameters instead. | `grep -rn "\.defaultProps\s*=" src` |
| 5 | String refs, legacy context (`contextTypes`, `getChildContext`) and `React.createFactory` removed | Class components using them crash or render the wrong thing. **Verified:** `React.createFactory` is `undefined`. | `grep -rnE "ref=\"\|contextTypes\|getChildContext\|createFactory" src` |
| 6 | `react-test-renderer/shallow` removed | Shallow-render tests fail to import. | `grep -rn "react-test-renderer/shallow" src` |
| 7 | Errors thrown during render are no longer re-thrown | They go to `window.reportError` / `console.error` instead, so error-monitoring code that depended on the re-throw misses them. Use the new `onUncaughtError` / `onCaughtError` root options. | Review your error-reporting setup |
| 8 | `@types/react` 19 | `useRef()` needs an argument. Ref callbacks can't implicitly return a value (`ref={el => (x = el)}`). The global `JSX` namespace is gone (use `React.JSX`). Deprecated types such as `ReactChild` and `VFC` were removed. | `npx tsc --noEmit` after bumping the types |
| 9 | New JSX transform required | Projects still on the classic `React.createElement` transform get warnings or errors. | Check your Babel/TS `jsx` setting |
| 10 | `react` and `react-dom` must be the same version | `react-dom@19.3.1` peer-depends on `react@^19.3.1` (**verified**), so a mismatched pair fails `npm install` with `ERESOLVE`. | `npm ls react react-dom` |

## Step 0: prerequisites

```bash
git switch -c upgrade/react-19
echo ".upshift/" >> .gitignore
```

Make sure the test gate actually renders something. A test that only imports modules passes even when the
entry point is broken. The best choice is a script that runs a production build and your component tests:

```jsonc
// package.json
"scripts": { "verify": "npm run build && npm test" }
// .upshiftrc.json: one command, no shell operators (README gotcha 8)
{ "testCommand": "npm run verify" }
```

## Step 1: land on React 18.3 first

React 18.3 is 18.2 plus deprecation warnings for everything removed in 19. Upgrade both packages, run the
app, and fix every warning before going further.

```bash
upshift upgrade react --to 18.3.1 -y
upshift upgrade react-dom --to 18.3.1 -y
git commit -am "chore: react 18.3.1 (19 deprecation warnings)"
```

`18.3.1` is a minor bump from 18.x, so you won't get a major-approval prompt. Each command is test-gated
and rolls itself back if tests fail.

## Step 2: pre-flight (read-only)

```bash
upshift plan                                         # Verified: lists react then react-dom as medium/major
upshift explain react --risk --from 18.3.1 --to 19.3.1
upshift changelog react --from 18.3.1 --to 19.3.1 --limit 10
upshift migrate react --list                         # Verified: shows bundled "react-18-to-19"
upshift migrate react --template react-18-19 --dry-run
upshift upgrade react --to 19.3.1 --dry-run          # writes nothing (README gotcha 3)
```

Optional: `upshift explain react --ai --from 18.3.1 --to 19.3.1` is free and unmetered with your own API key (OpenAI, Anthropic, Gemini) or a local model; it costs 1 credit only on the optional Hosted AI.

## Step 3: apply code migrations while still on React 18

Everything in this step also works on React 18.3, so you can commit it, test it and ship it **before**
the version bump. That keeps the bump itself small.

### 3a. Bundled template (entry point)

```bash
upshift migrate react --template react-18-19 --dry-run
upshift migrate react --template react-18-19
git diff
```

**Verified output (0.5.8).** The `createRoot` and `hydrateRoot` steps use an AST codemod, so this:

```jsx
import ReactDOM from 'react-dom';
ReactDOM.render(<App />, document.getElementById('root'));
```

becomes this:

```jsx
import ReactDOM from 'react-dom';
import { createRoot } from "react-dom/client";
createRoot(document.getElementById('root')).render(<App />);
```

`ReactDOM.hydrate(<App />, container)` becomes `hydrateRoot(container, <App />)` with `hydrateRoot`
imported from `react-dom/client`. Both work on React 18 and 19. Delete the old `react-dom` import if
nothing else in the file uses it. (v0.5.7 did a literal rewrite to `ReactDOM.createRoot(…)` that throws on
React 19; if you ran that version, redo this step.)

The template then prints `upshift upgrade react --to 19.3.1` and `upshift upgrade react-dom --to 19.3.1`,
in that order. Step 4 runs them.

### 3b. Custom template for other mechanical removals

Save this as `upgrade-templates/react-19-extras.json`, outside `src/` so the tool doesn't scan it:

```json
{
  "name": "react-19-extras",
  "description": "React 19 removals not covered by the bundled react-18-19 template",
  "from": "18.x",
  "to": "19.x",
  "package": "react",
  "steps": [
    { "id": "act-import-sq", "description": "act moved from react-dom/test-utils to react (single quotes)",
      "find": "import { act } from 'react-dom/test-utils';", "replace": "import { act } from 'react';" },
    { "id": "act-import-dq", "description": "act moved from react-dom/test-utils to react (double quotes)",
      "find": "import { act } from \"react-dom/test-utils\";", "replace": "import { act } from \"react\";" },
    { "id": "shallow-renderer", "description": "react-test-renderer/shallow was removed; use react-shallow-renderer",
      "find": "'react-test-renderer/shallow'", "replace": "'react-shallow-renderer'" },
    { "id": "useRef-arg", "description": "@types/react 19 requires an argument to useRef()",
      "find": "useRef()", "replace": "useRef(undefined)" }
  ],
  "links": ["https://react.dev/blog/2024/04/25/react-19-upgrade-guide"]
}
```

```bash
upshift migrate --template-file upgrade-templates/react-19-extras.json --dry-run
upshift migrate --template-file upgrade-templates/react-19-extras.json
```

**Verified:** the template rewrote `import { act } from 'react-dom/test-utils';` and `useRef()` correctly.
A second run reported `0 occurrences` for every step, so it is idempotent. `import { act } from 'react'`
needs React 18.3 or later, which Step 1 already gave you. If you use the shallow-renderer step, also run
`npm install -D react-shallow-renderer` yourself (README gotcha 13).

### 3c. Manual removals the template can't do safely

- Replace `unmountComponentAtNode(container)` with `root.unmount()` on the root returned by `createRoot`.
- Replace `findDOMNode(this)` with a ref.
- Move function-component `defaultProps` into ES default parameters: `function Btn({ size = 'md' })`.
- Replace string refs (`ref="input"`) with `useRef` or `createRef`.
- Move legacy context (`contextTypes`, `getChildContext`) to `createContext`.
- Other `react-dom/test-utils` APIs (`Simulate`, `renderIntoDocument`) should move to
  `@testing-library/react`.

The React team also publishes codemods for most of these: `npx codemod@latest react/19/migration-recipe`
and, for types, `npx types-react-codemod@latest preset-19 ./src`. Run them on a clean tree and review the
diff. They weren't run while writing this guide.

```bash
git commit -am "refactor: React 19-compatible APIs (still on 18.3)"
```

## Step 4: the version bump

Upgrade `react` first and then `react-dom`, the order `upshift plan` gives. **Commit only after both
succeed.**

```bash
upshift upgrade react --to 19.3.1 -y
upshift upgrade react-dom --to 19.3.1 -y
# TypeScript projects: these are new versions of existing devDependencies
upshift upgrade @types/react --to 19.3.3 -y
upshift upgrade @types/react-dom --to 19.3.0 -y
npm ls react react-dom                     # both must be 19.3.1
git commit -am "feat: React 19.3.1"
```

Each `upgrade` is test-gated. If the `verify` script fails, Upshift prints `Tests failed after upgrading
…`, restores `package.json` and the lockfile, and reinstalls (**verified**).

> **Watch the half-upgraded state.** The first command leaves you on `react@19 + react-dom@18`. npm 10
> accepted that install on the fixture, but **a later `npm install` on that state fails with
> `ERESOLVE`** (verified). If the second command fails tests and rolls back, you're left in that
> mismatched state, so roll everything back as described below.

## Rollback, step by step

| You're at | How to get back | Notes |
| --- | --- | --- |
| After any committed step | `git reset --hard <previous-commit> && npm ci` | This always works because every step is a commit. |
| `upgrade react` failed tests | Nothing to do: Upshift already rolled back | Check with `npm ls react`. |
| `upgrade react` passed, `upgrade react-dom` failed | `upshift rollback --yes`, or `git restore package.json package-lock.json && npm ci` | Since 0.5.8, rollback sees that the newest backup is the mismatched pair (`react@19 + react-dom@18`) and restores the backup from before `upgrade react` instead (README gotcha 2). v0.5.7 restored the pair and the reinstall failed with `ERESOLVE`. |
| Both bumps done, need to go back to 18 before committing | `upshift rollback --yes` (0.5.8), or `git restore` as above | **Verified:** it explains the mismatch and restores `react@18.3.1 + react-dom@18.3.1`. With npm lockfiles only; on yarn or pnpm use `upshift rollback -i` and pick the backup from before `upgrade react`. |
| Source rewrites from `migrate` | `git restore src/` (or `git checkout -- <files>`) | `upshift rollback` never touches source files (README gotcha 1). |

## Verification checklist

- [ ] `npm ls react react-dom` shows the same 19.x version for both.
- [ ] `npx tsc --noEmit` passes with `@types/react@19`.
- [ ] A production build succeeds, and the app boots without `ReactDOM.* is not a function`.
- [ ] Nothing still imports from `react-dom/test-utils`: `grep -rn "react-dom/test-utils" src` returns nothing.
- [ ] Error reporting still captures render errors (breaking change 7).
- [ ] No React 18.3 deprecation warnings were left unresolved before the bump.

## References

- React 19 upgrade guide: <https://react.dev/blog/2024/04/25/react-19-upgrade-guide>
- React 19 release post: <https://react.dev/blog/2024/12/05/react-19>
- Bundled template: [`migrations/react-18-19.json`](../../migrations/react-18-19.json)
