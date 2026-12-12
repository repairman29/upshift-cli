# Next.js 14 → 15

**Target:** `next` 14.x → **15.5.29**, the newest 15.x (the `backport` dist-tag on 2026-12-12), plus
`react` and `react-dom` 18.x → **19.3.1**. If you use them, also upgrade `eslint-config-next` to
15.5.29, `@types/react` to 19.3.3 and `@types/react-dom` to 19.3.0.
**Official guide:** <https://nextjs.org/docs/app/guides/upgrading/version-15>

> `next@latest` is **16.x**. This guide stops at 15. Every command pins an exact `--to`, because
> without it Upshift installs `latest`.

## How this guide was verified

Every `upshift` command and flag below comes from the command definitions in `src/commands/*.ts`. Every
statement about what Upshift does comes from `src/lib/*.ts`. Both were checked by running the built CLI
(`node dist/cli.js`, v0.5.7) on a throwaway App Router project: `next@14.2.35`, `react@18.3.1`,
TypeScript 5.6, with `"test": "next build"` as the test gate. The project had a page that read
`cookies()` and `headers()`, a dynamic `[slug]` route with `generateMetadata`, a `GET` route handler, and
`experimental.serverComponentsExternalPackages` in `next.config.js`. The runs used Node 22.23.5 and npm
10.9.9. Upshift behaviour that changed in 0.5.8 is called out where it
applies (see the [gotchas](./README.md#gotchas-found-in-the-source-read-these-before-your-first-major-upgrade)).

**Verified** means the output was seen on that run. Everything else about Next.js comes from the official
upgrade guide linked above.

## The breaking changes that bite most

| # | Change | What breaks | How to find it |
| --- | --- | --- | --- |
| 1 | Async request APIs: `cookies()`, `headers()`, `draftMode()`, and the `params` / `searchParams` props of pages, layouts, route handlers and `generateMetadata` are now Promises | **Verified:** `next build` fails with `Type error: Type 'Props' does not satisfy the constraint 'PageProps'. Types of property 'params' are incompatible.` In JavaScript, synchronous access still works in 15 but logs a warning, and future versions remove it. | `grep -rnE "cookies\(\)\.\|headers\(\)\.\|draftMode\(\)\.\|params: \{" app` |
| 2 | React 19 for the App Router | Next's guide requires React 19 for the App Router (the Pages Router still supports 18). **Verified:** upgrading `react` alone to 19 broke the build (`Cannot read properties of undefined (reading 'ReactCurrentDispatcher')`), and upgrading `react-dom` alone failed `npm install` with a peer conflict. **The pair must move together** (Step 5). | `npm ls react react-dom` |
| 3 | `GET` route handlers are no longer cached by default | **Verified:** `/api/time` went from `○ (Static)` in the Next 14 build output to `ƒ (Dynamic)` in Next 15. Add `export const dynamic = 'force-static'` to keep it static. | Compare the route table in `next build` output before and after |
| 4 | `fetch` requests are no longer cached by default | Server Components that relied on default caching now hit the origin on every request. Opt in with `fetch(url, { cache: 'force-cache' })` or a segment-level `export const fetchCache = 'default-cache'`. | `grep -rn "fetch(" app` |
| 5 | Client Router Cache no longer reuses page segments (`staleTime` 0 for dynamic pages) | Back and forward navigation refetches. Restore the old behaviour with `experimental.staleTimes.dynamic` in `next.config.js`. | Manual check of navigation |
| 6 | Config keys renamed | **Verified:** Next 15 warns `` `experimental.serverComponentsExternalPackages` has been moved to `serverExternalPackages` ``, and the old key no longer applies. `experimental.bundlePagesExternals` became `bundlePagesRouterDependencies`. | `grep -nE "serverComponentsExternalPackages\|bundlePagesExternals" next.config.*` |
| 7 | `@next/font` removed | Use the built-in `next/font` (`@next/codemod` has `built-in-next-font`). | `grep -rn "@next/font" .` |
| 8 | `geo` and `ip` removed from `NextRequest` | Middleware that reads `request.geo` or `request.ip` gets `undefined`. Use your host's helper, for example `@vercel/functions` (codemod: `next-request-geo-ip`). | `grep -rnE "\.geo\b\|\.ip\b" middleware.* app` |
| 9 | `useFormState` → `useActionState` (React 19) | `useFormState` from `react-dom` is deprecated, and `useActionState` comes from `react`. | `grep -rn "useFormState" .` |
| 10 | `next build` edits `tsconfig.json` | **Verified:** the first Next 15 build added `"target": "ES2017"` to `tsconfig.json`. **Upshift's rollback doesn't restore this file** (see the rollback section). | `git status` after a build |
| 11 | Minimum Node.js 18.18 | `next@15.5.29` declares `"node": "^18.18.0 \|\| ^19.8.0 \|\| >= 20.0.0"`. | `node -v` |

## Step 0: prerequisites

```bash
git switch -c upgrade/next-15
echo ".upshift/" >> .gitignore
```

Use a **production build** as the test gate. That's what caught breaking change 1 on the fixture. Unit
tests alone won't catch type errors in pages or broken prerendering. `testCommand` in `.upshiftrc.json`
is split on whitespace and run **without a shell** (`parseTestCommand()` in `src/lib/config.ts`), so
chain commands in an npm script:

```jsonc
// package.json
"scripts": { "verify": "next build && npm test" }
// .upshiftrc.json
{ "testCommand": "npm run verify" }
```

Set `NEXT_TELEMETRY_DISABLED=1` in CI if you don't want build telemetry.

## Step 1: land on the newest Next 14

```bash
upshift upgrade next --to 14.2.35 -y
upshift upgrade eslint-config-next --to 14.2.35 -y     # if you use it
git commit -am "chore: next 14.2.35"
```

## Step 2: pre-flight (read-only)

```bash
upshift plan                                         # Verified: lists next → 16.5.1, not 15 (see below)
upshift explain next --risk --from 14.2.35 --to 15.5.29
upshift changelog next --from 14.2.35 --to 15.5.29 --limit 10
upshift migrate next --list                          # Verified: only the bundled "next-13-to-14" template
upshift upgrade next --to 15.5.29 --dry-run
```

Optional: `upshift explain next --ai --from 14.2.35 --to 15.5.29` is free and unmetered with your own API key (OpenAI, Anthropic, Gemini) or a local model; it costs 1 credit only on the optional Hosted AI.

Things the pre-flight output won't tell you:

- **`upshift plan` targets `latest`.** **Verified:** it proposed `next 14.2.35 → 16.5.1`, along with
  `typescript → 7.0.2` and `@types/node → 26.x`. Use it for the order (next, then react, then react-dom),
  not for target versions.
- **Don't run `upshift migrate next` without `--template`.** Auto-detect picks the first template for
  `next`, which is the bundled **13 → 14** template. Its dry run prints `upshift upgrade next --to
  14.2.35` (v0.5.7 printed `--to ^14.0.0`, which the validator rejects). Either way it isn't what you
  want here: there is no bundled 14 → 15 template.
- **`--to backport` is rejected.** Only exact versions and `latest`, `next`, `beta`, `alpha`, `rc` and
  `canary` pass `versionSchema` in `src/lib/validate.ts`. **Verified:** `Invalid version`. Use
  `--to 15.5.29`.
- `upgrade --dry-run` writes nothing since 0.5.8 (v0.5.7 also saved a backup snapshot).

**Verified:** running `upshift upgrade next --to 15.5.29 -y` at this point failed the build gate on
breaking change 1. Upshift printed `Tests failed after upgrading next.` and `Rolled back to the previous
state (package.json and lockfile restored).` and exited 1.

## Step 3: adopt the async request APIs while still on Next 14

`await` works on a plain value, so code that awaits `cookies()`, `headers()`, `params` and `searchParams`
**also runs on Next 14**. That means you can ship breaking change 1 before the bump. Next's own codemod
does the rewrite:

```bash
git status                                   # must be clean: the codemod refuses a dirty tree
npx @next/codemod@15.5.29 next-async-request-api .
git diff
```

**Verified** on the fixture (`2 ok, 0 errors`):

```diff
-type Props = { params: { slug: string }; searchParams: { [key: string]: string | string[] | undefined } };
-export default function Post({ params, searchParams }: Props) {
+type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ [key: string]: string | string[] | undefined }> };
+export default async function Post(props: Props) {
+  const searchParams = await props.searchParams;
+  const params = await props.params;
```

```diff
-export default function Home() {
-  const theme = cookies().get('theme')?.value ?? 'light';
+export default async function Home() {
+  const theme = (await cookies()).get('theme')?.value ?? 'light';
```

**Verified on Next 14.2.35:** after the codemod, `next build` passed, and `next start` rendered
`/blog/hello?q=1` and a `theme` cookie correctly.

Where the codemod can't prove a value is safe to await, it leaves an `@next-codemod-error` comment, for
example in Client Components that receive `params`. In a Client Component, unwrap the Promise with
React's `use(params)`. That needs React 19, so leave those files until Step 5.

The other codemods worth running here, each on a clean tree: `next-request-geo-ip`, `built-in-next-font`
and `app-dir-runtime-config-experimental-edge`. Next also offers `npx @next/codemod@15.5.29 upgrade`, which
runs all of these **and** bumps the packages. This guide doesn't use it, because the bump would then not
go through Upshift's test gate and backups.

```bash
npm run verify
git commit -am "refactor: async request APIs (still on next 14)"
```

## Step 4: bump `next` (config rename in the same change)

Make the config rename in your working tree first. It can't go in earlier, because Next 14 doesn't
recognise `serverExternalPackages`:

```diff
-module.exports = { experimental: { serverComponentsExternalPackages: ['some-native-pkg'] } };
+module.exports = { serverExternalPackages: ['some-native-pkg'] };
```

```bash
upshift upgrade next --to 15.5.29 -y
upshift upgrade eslint-config-next --to 15.5.29 -y   # if you use it
git status                                           # next build may have edited tsconfig.json; commit it
git commit -am "feat: next 15.5.29"
```

**Verified:** `Tests passed.` and `Upgrade complete`. The build route table showed `/api/time` as
`ƒ (Dynamic)` (breaking change 3). Review every route whose symbol changed from `○` to `ƒ`.

Notes on `upshift upgrade`:

- `-y` is required in non-interactive shells. Without it, a major bump with the default `approval.mode:
  prompt` exits with `Major upgrade requires approval`.
- Don't pass `--skip-tests`: since 0.5.8 it really does turn off the build gate (and with it the
  automatic rollback).
- npm writes a caret range (`"next": "^15.5.29"`) even if you pinned an exact version. Re-pin by hand if
  your repo requires it.

## Step 5: React 19 (the pair goes together, outside `upshift upgrade`)

`upshift upgrade` installs one package at a time (`npm install <pkg>@<version>`), and React can't be
upgraded that way. **Verified** on Next 15.5.29:

- `upshift upgrade react --to 19.3.1 -y` installed with `ERESOLVE overriding peer dependency` warnings,
  and then `next build` crashed with `TypeError: Cannot read properties of undefined (reading
  'ReactCurrentDispatcher')`. Upshift rolled it back.
- `upshift upgrade react-dom --to 19.3.1 -y` failed at install (`Command failed: npm install
  react-dom@19.3.1`), because `react-dom@19.3.1` peer-depends on `react@^19.3.1`. Upshift rolled it back.

Install the pair, and the matching types, in a single command, then run the same gate yourself:

```bash
npm install react@19.3.1 react-dom@19.3.1
npm install -D @types/react@19.3.3 @types/react-dom@19.3.0   # TypeScript only
npm run verify
npm ls react react-dom                                       # both 19.3.1
git commit -am "feat: react 19.3.1"
```

**Verified:** with both at 19.3.1, `next build` passed. Now handle the React 19 items: `use(params)` in
Client Components, `useFormState` → `useActionState`, and the removed React APIs. For a full React 19
checklist, see the React upgrade guide linked below.

If you can't move to React 19 yet, the fixture's App Router build **did** pass on Next 15.5.29 with React
18.3.1. Next's guide still lists React 19 as the App Router minimum, so treat that as a temporary state,
not a supported one.

## Step 6: verify beyond the build

- Run `next start` and go through cookie-, header- and param-dependent pages.
- Compare the `○` / `ƒ` route table with the Next 14 build output (breaking changes 3 and 4). Add
  `dynamic = 'force-static'`, `cache: 'force-cache'` or `revalidate` where you relied on caching.
- Check back and forward navigation (breaking change 5).
- Lint: `next lint` is deprecated in later 15.x releases, so prefer running ESLint directly with
  `eslint-config-next`.

## Rollback, step by step

`upshift rollback` restores **only** `package.json` and the lockfile from `.upshift/backups/<timestamp>/`,
then reinstalls (`src/lib/rollback.ts`). It doesn't restore `next.config.*`, `tsconfig.json`,
`next-env.d.ts` or your source.

| You're at | How to get back | Notes |
| --- | --- | --- |
| Any committed step | `git reset --hard <previous-commit> && npm ci` | This always works because each step is its own commit. |
| `upgrade next` failed the gate | Upshift already restored the dependencies. Then run `git restore tsconfig.json next.config.js` | **Verified:** after the automatic rollback, `tsconfig.json` still had the `"target": "ES2017"` line that Next 15 added. |
| Next 15 installed, not committed | `upshift rollback --yes` **plus** `git restore next.config.js tsconfig.json` | Without the config restore, Next 14 sees an unknown `serverExternalPackages` key. |
| React 19 pair installed, not committed | `git restore package.json package-lock.json && npm ci` | The pair didn't go through Upshift, so there's no Upshift backup for it. |
| Codemod or template rewrites | `git restore .` | Step 3's code also runs on Next 14, so you can usually keep it. |
| You want an older snapshot | `upshift rollback --list`, then `upshift rollback -i` | `-i` needs an interactive terminal. |

## Verification checklist

- [ ] `npm ls next react react-dom` shows 15.5.29, 19.3.1 and 19.3.1.
- [ ] `next build` passes with no `Invalid next.config.js options` warnings.
- [ ] No `@next-codemod-error` comments are left: `grep -rn "@next-codemod-error" app src`.
- [ ] Every route that changed from `○` to `ƒ` changed on purpose.
- [ ] Data that used to be cached by `fetch` is cached deliberately now, or is acceptable uncached.
- [ ] Middleware doesn't read `request.geo` or `request.ip`.
- [ ] `tsconfig.json` and `next-env.d.ts` changes from the build are committed.

## References

- Next.js 15 upgrade guide: <https://nextjs.org/docs/app/guides/upgrading/version-15>
- Next.js codemods: <https://nextjs.org/docs/app/guides/upgrading/codemods>
- Next.js 15 release post: <https://nextjs.org/blog/next-15>
- React 19 upgrade guide: <https://react.dev/blog/2024/04/25/react-19-upgrade-guide>
- How Upshift templates work: [`migrations/README.md`](../../migrations/README.md)
