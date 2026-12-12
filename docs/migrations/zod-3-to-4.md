# Zod 3 → 4

**Target:** `zod` 3.x → **4.6.7** (`latest` on 2026-12-12), going through **3.25.76**, the last 3.x
release.
**Official guide:** <https://zod.dev/v4/changelog>

## How this guide was verified

Every `upshift` command and flag below comes from the command definitions in `src/commands/*.ts`. Every
statement about what Upshift does comes from `src/lib/*.ts`. Both were checked by running the built CLI
(`node dist/cli.js`, v0.5.7) on a throwaway project that started on `zod@3.22.4`, with Node 22.23.5 and
npm 10.9.9. Zod's behaviour was compared side by side on `zod@3.25.76`, `zod@3.25.76`'s `zod/v4` subpath,
and `zod@4.6.7`. Upshift behaviour that changed in 0.5.8 is called out where it
applies (see the [gotchas](./README.md#gotchas-found-in-the-source-read-these-before-your-first-major-upgrade)).

**Verified** means the output was seen on those runs. Everything else about Zod comes from the official
changelog linked above.

## Why this upgrade is unusually safe to stage

`zod@3.25.x` ships Zod 4 at the subpath `zod/v4`, and `zod@4.x` still ships that same subpath, as well
as the old API at `zod/v3`. **Verified:** `require('zod/v4')` and `require('zod/v3')` both resolve on
3.25.76 and on 4.6.7. So you can:

1. Move each file to `import { z } from 'zod/v4'` and fix it **while still on zod 3.25**.
2. Bump the package. Nothing changes in your code, because `zod/v4` is the same API on both versions.
3. Roll the package back at any time. **Verified:** with every import on `zod/v4`, the fixture's tests
   passed on 4.6.7 *and* after a plain dependency rollback to 3.25.76.

Libraries that integrate with Zod (`@hookform/resolvers`, `drizzle-zod`, `zod-to-json-schema` and others)
declare `zod` peer ranges such as `^3.25.0 || ^4.0.0` in their current releases. Upgrade them to those
releases while still on 3.25 (see Step 1).

## The breaking changes that bite most

| # | Change | What breaks | How to find it |
| --- | --- | --- | --- |
| 1 | `ZodError.errors` removed | **Verified:** `result.error.errors` is `undefined` on 4.6.7, so `.errors.map(...)` throws. Use `.issues`, which also exists on 3.x. | `grep -rn "\.errors\b" src` |
| 2 | `required_error` and `invalid_type_error` are ignored | **Verified:** `z.string({ required_error: 'req' })` on missing input gives `Invalid input: expected string, received undefined` instead of `req`. **No error is thrown, your custom text just disappears.** Use the `error` param, for example `{ error: (iss) => iss.input === undefined ? 'Required' : 'Not a string' }`. | `grep -rnE "required_error\|invalid_type_error" src` |
| 3 | `errorMap` replaced by `error` | **Verified:** `schema.safeParse(x, { errorMap })` is silently ignored on 4.6.7. Pass `{ error: (iss) => … }` instead. The `message` param still works, but is deprecated. | `grep -rn "errorMap" src` |
| 4 | Default error messages changed | **Verified:** `Required` became `Invalid input: expected string, received undefined`. Snapshot tests and UI code that matches on message text will break. | Search tests and UI for `'Required'`, `'Expected string'` |
| 5 | `.default()` applies inside optional fields and short-circuits | **Verified:** `z.object({ a: z.string().default('x') }).partial().parse({})` returns `{ a: 'x' }` (3.x: `{}`). With a transform, `z.string().transform(s => s.length).default('abc')` returns `'abc'` (3.x: `3`), because the default is now the **output** value. Use `.prefault()` for the old behaviour. | `grep -rn "\.default(" src` |
| 6 | Removed APIs: `.deepPartial()`, `z.string().ip()` / `.cidr()`, `z.function().args().returns()` | **Verified:** `.deepPartial` and `z.string().ip` are `undefined`. `z.function().args(...)` throws `is not a function`. Use `z.ipv4()` / `z.ipv6()` (or a union of both), and see the official guide for the new `z.function({ input, output })`. | `grep -rnE "deepPartial\|\.ip\(\|\.cidr\(\|z\.function\(" src` |
| 7 | Stricter validation | **Verified:** `z.number()` rejects `Infinity`. `.int()` rejects integers outside the safe range (`2 ** 60`). `.uuid()` rejects ids that aren't RFC 9562 compliant, such as `00000000-0000-0000-0000-000000000001`. Use `z.guid()` for the old, looser check. | Review validation of IDs and numbers from outside your app |
| 8 | `z.unknown()` / `z.any()` object keys are required | **Verified:** `z.object({ a: z.unknown() }).parse({})` fails with `expected nonoptional`, but succeeded on 3.x. Add `.optional()` where the key may be missing. | `grep -rnE "z\.(unknown\|any)\(\)" src` |
| 9 | `superRefine`'s `ctx.path` removed | **Verified:** `ctx.path` is `undefined` on 4.6.7. | `grep -rn "ctx\.path" src` |
| 10 | Internals moved (`._def` → `._zod.def`), `ZodEffects` gone | Code that walks schemas (form generators, OpenAPI exporters) breaks. Upgrade those libraries rather than patching them. | `grep -rnE "_def\b\|ZodEffects\|typeName" src` |

Deprecated but still working on 4.6.7 (**verified**): `z.string().email()` (prefer `z.email()`),
`.merge()` (prefer `.extend()`), `.strict()` (prefer `z.strictObject()`), `z.nativeEnum()` (prefer
`z.enum()`), `.flatten()` / `.format()` (prefer `z.flattenError()` / `z.treeifyError()`). Single-argument
`z.record(valueSchema)` works on 4.6.7 but **throws** on the `zod/v4` subpath of 3.25.76, so always use
the two-argument form `z.record(z.string(), valueSchema)`.

## Step 0: prerequisites

```bash
git switch -c upgrade/zod-4
echo ".upshift/" >> .gitignore
```

Most Zod 4 breakage is **silent**: different messages, defaults or coercion, with no exception. Your test
gate must assert on parsed output and on error messages, not only on `success`. If you have a type-check
step, include it. Upshift runs the `test` script, or `testCommand` from `.upshiftrc.json`.
`testCommand` is split on whitespace and run without a shell, so use one script:

```jsonc
// package.json
"scripts": { "verify": "tsc --noEmit && npm test" }
// .upshiftrc.json
{ "testCommand": "npm run verify" }
```

## Step 1: land on zod 3.25.76 and update Zod-aware libraries

```bash
upshift upgrade zod --to 3.25.76 -y          # Verified: 3.22.4 → 3.25.76, tests passed
git commit -am "chore: zod 3.25.76"
```

`3.25.76` is a minor bump, so there's no major-approval prompt. Then bring each Zod-aware library up to a
release whose peer range includes `^4.0.0` (`npm view <pkg> peerDependencies`), with one
`upshift upgrade <pkg> --to <version> -y` and one commit per library.

## Step 2: pre-flight (read-only)

```bash
upshift plan                                     # Verified: "zod 3.25.76 → 4.6.7 (high, major)"
upshift explain zod --risk --from 3.25.76 --to 4.6.7
upshift changelog zod --from 3.25.76 --to 4.6.7 --limit 10
upshift migrate zod --list                       # Verified: no bundled template for zod
upshift upgrade zod --to 4.6.7 --dry-run
```

Optional: `upshift explain zod --ai --from 3.25.76 --to 4.6.7` is free and unmetered with your own API key (OpenAI, Anthropic, Gemini) or a local model; it costs 1 credit only on the optional Hosted AI.

- `upgrade --dry-run` writes nothing since 0.5.8 (v0.5.7 also saved a backup snapshot).
- `--to` only accepts exact versions or `latest`, `next`, `beta`, `alpha`, `rc` and `canary`. `^4.0.0`
  is rejected. Watch out for `--to next`: on zod, `next` is a **3.25 beta**, not 4.x.

**Verified:** bumping straight to 4.6.7 at this point failed the fixture's tests
(`z.string(...).ip is not a function`). Upshift printed `Rolled back to the previous state (package.json
and lockfile restored).`, and `package.json` was back on `^3.25.76`.

## Step 3: migrate the code on 3.25 via `zod/v4`

### 3a. Point imports at `zod/v4`

Save this as `upgrade-templates/zod-v4-imports.json`:

```json
{
  "name": "zod-v4-imports",
  "description": "Point imports at the zod/v4 subpath, which zod 3.25.x and zod 4.x both ship",
  "from": "3.25.x",
  "to": "4.x",
  "package": "zod",
  "steps": [
    { "id": "esm-sq", "description": "ESM import, single quotes", "find": "from 'zod';", "replace": "from 'zod/v4';" },
    { "id": "esm-dq", "description": "ESM import, double quotes", "find": "from \"zod\";", "replace": "from \"zod/v4\";" },
    { "id": "cjs-sq", "description": "CommonJS require, single quotes", "find": "require('zod')", "replace": "require('zod/v4')" },
    { "id": "cjs-dq", "description": "CommonJS require, double quotes", "find": "require(\"zod\")", "replace": "require(\"zod/v4\")" }
  ],
  "links": ["https://zod.dev/v4/changelog", "https://zod.dev/v4/versioning"]
}
```

```bash
upshift migrate --template-file upgrade-templates/zod-v4-imports.json --dry-run
upshift migrate --template-file upgrade-templates/zod-v4-imports.json
npm test        # now fails wherever v3-only APIs are used: that's your work list
```

`upshift migrate` does literal substring replacement across every `.js .ts .jsx .tsx .mjs .cjs` file in
the project, skipping only `node_modules`, `.git` and `dist`. Statements without a semicolon, or imports
like `import * as z from 'zod'`, need a step of their own. On a large codebase you can work file by file
instead: change the imports in one module, fix it, and commit. 3.x and v4 schemas can live side by side
during the migration, but don't compose a v3 schema with a v4 one.

### 3b. Fix each file against the v4 API

Work through the breaking-change table. The fixture's diff (**verified**: tests passed on 3.25.76
through `zod/v4`):

```diff
-const { z } = require('zod');
+const { z } = require('zod/v4');
 const User = z.object({
-  name: z.string({ required_error: 'Name is required', invalid_type_error: 'Name must be text' }),
-  email: z.string().email({ message: 'Bad email' }),
-  ip: z.string().ip().optional(),
-  tags: z.record(z.string()).optional(),
+  name: z.string({ error: (iss) => (iss.input === undefined ? 'Name is required' : 'Name must be text') }),
+  email: z.email({ error: 'Bad email' }),
+  ip: z.union([z.ipv4(), z.ipv6()]).optional(),
+  tags: z.record(z.string(), z.string()).optional(),
 });
-const Settings = z.object({ theme: z.string().default('light') }).deepPartial();
+const Settings = z.object({ theme: z.string().default('light') }).partial();
 …
-  r.error.errors.map((i) => i.message)
-  r.error.flatten().fieldErrors
+  r.error.issues.map((i) => i.message)
+  z.flattenError(r.error).fieldErrors
```

One fixture test then **still** failed, and this is the kind of change to look out for: `Settings.parse({})`
returned `{ theme: 'light' }` instead of `{}` (breaking change 5). Decide for each case whether the new
behaviour is what you want. If it isn't, remove the default or move it.

There is also a community codemod, `npx zod-v3-to-v4` (1.22.5 on npm). It wasn't run while writing this
guide. Run it on a clean tree and review the diff.

```bash
npm test
git commit -am "refactor: Zod 4 API via zod/v4 (still on zod 3.25.76)"
```

## Step 4: the version bump

```bash
upshift upgrade zod --to 4.6.7 -y
npm ls zod                       # every copy should be 4.x, or a library still pins 3.x
git commit -am "feat: zod 4.6.7"
```

**Verified:** `Tests passed.` and `Upgrade complete`, with `package.json` on `"zod": "^4.6.7"`. npm
writes a caret range even if you pinned an exact version, so re-pin by hand if your repo requires that.
`-y` is required in non-interactive shells. Without it, a major bump exits with `Major upgrade requires
approval`. Don't pass `--skip-tests` here: since 0.5.8 it really does turn off the test gate
(and with it the automatic rollback).

## Step 5 (optional): point imports back at `zod`

`zod/v4` is still available in zod 4, so this step is cosmetic. Do it once you no longer need to roll
back to 3.25. Swap `find` and `replace` in the Step 3a template, save it as
`upgrade-templates/zod-root-imports.json`, and run it:

```bash
upshift migrate --template-file upgrade-templates/zod-root-imports.json --dry-run
upshift migrate --template-file upgrade-templates/zod-root-imports.json
npm test
git commit -am "chore: import zod from the package root"
```

**Verified:** this rewrote the import back to `require('zod')`, and the tests passed on 4.6.7. After
this commit, rolling back to 3.25 needs the reverse step as well.

## Rollback, step by step

`upshift rollback` restores **only** `package.json` and the lockfile from `.upshift/backups/<timestamp>/`,
then reinstalls (`src/lib/rollback.ts`). It never touches source files.

| You're at | How to get back | Notes |
| --- | --- | --- |
| Any committed step | `git reset --hard <previous-commit> && npm ci` | This always works because each step is its own commit. |
| `upgrade zod` failed tests | Nothing to do: Upshift already rolled back | Check with `npm ls zod`. |
| zod 4 installed, imports on `zod/v4` | `upshift rollback --yes`, or `git restore package.json package-lock.json && npm ci` | **Verified:** after going back to 3.25.76, the same `zod/v4` code still passed its tests. Your source needs no change. |
| After Step 5 (imports on `zod`) | Revert the Step 5 commit **and** restore the dependencies | With root imports, 3.25 gives you the v3 API again. |
| Template rewrites | `git restore .` | Templates aren't covered by Upshift backups. |
| You want an older snapshot | `upshift rollback --list`, then `upshift rollback -i` | `-i` needs an interactive terminal. |

## Verification checklist

- [ ] `npm ls zod` shows only 4.x, or you know which dependency still needs 3.x.
- [ ] `grep -rnE "required_error|invalid_type_error|errorMap|\.errors\b|deepPartial" src` returns nothing.
- [ ] User-facing error messages are still the ones you wrote (breaking changes 2 to 4).
- [ ] Parsed objects with `.default()` and `.partial()` / `.optional()` match what callers expect (breaking change 5).
- [ ] IDs, numbers and IP addresses from outside the app still validate (breaking changes 6 and 7).
- [ ] The type-check passes, and any form, OpenAPI or ORM integration was upgraded and still works.

## References

- Zod 4 changelog and migration guide: <https://zod.dev/v4/changelog>
- How `zod/v4` and `zod/v3` subpaths are versioned: <https://zod.dev/v4/versioning>
- How Upshift templates work: [`migrations/README.md`](../../migrations/README.md)
