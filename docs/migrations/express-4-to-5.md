# Express 4 → 5

**Target:** `express` 4.x → **5.3.0** (`latest` on 2026-12-12). Express 4 is still published under the
`latest-4` dist-tag (4.22.3). If you use TypeScript, `@types/express` goes from 4.17.x to **5.0.6**.
**Official guide:** <https://expressjs.com/en/guide/migrating-5.html>

## How this guide was verified

Every `upshift` command and flag below comes from the command definitions in `src/commands/*.ts`. Every
statement about what Upshift does ("rollback restores X") comes from `src/lib/*.ts`. Both were checked by
running the built CLI (`node dist/cli.js`, v0.5.7) on a throwaway Express 4.22.3 fixture with Node
22.23.5 and npm 10.9.9. Upshift behaviour that changed in 0.5.8 is called out where it
applies (see the [gotchas](./README.md#gotchas-found-in-the-source-read-these-before-your-first-major-upgrade)).

**Verified** means the output was seen on that fixture run. Everything else about Express itself comes
from the official migration guide linked above.

## The breaking changes that bite most

| # | Change | What breaks | How to find it |
| --- | --- | --- | --- |
| 1 | Route paths use the new `path-to-regexp` syntax | **Verified on 5.3.0:** `'/files/*'`, `'/user/:id?'`, `'/a/(.*)'` and `'/x/:id(\\d+)'` all **throw at startup** (`Missing parameter name`, `Unexpected ?`, `Unexpected (`). Wildcards must be named (`'/files/*splat'`), optional parts use braces (`'/user{/:id}'`), and inline regex is gone. | `grep -rnE "\.(get\|post\|put\|patch\|delete\|all\|use\|route)\(\s*['\"][^'\"]*[*?(]" .` |
| 2 | A named wildcard is an **array** | **Verified:** for `'/files/*splat'`, `GET /files/a/b` gives `req.params.splat === ['a', 'b']`, not `'a/b'`. Code that used `req.params[0]` gets `undefined`. | Search for `req.params[0]` |
| 3 | Removed methods: `req.param()`, `app.del()`, `res.sendfile()` | **Verified:** all three are `undefined` on 5.3.0. Calling one throws `TypeError: … is not a function` at request time, not at startup. | `grep -rnE "req\.param\(\|\.del\(\|res\.sendfile\(" .` |
| 4 | Old signatures that now **silently** do the wrong thing | **Verified:** `res.send(201)` returns status **200** with body `"201"`. `res.json(obj, 201)` returns status **200** and drops the status. Neither throws, so only tests catch them. | `grep -rnE "res\.(send\|json\|jsonp)\([^)]*,\s*[0-9]{3}\)\|res\.send\([0-9]{3}\)" .` |
| 5 | The `'back'` magic string is gone from `res.redirect()` and `res.location()` | **Verified:** `res.redirect('back')` sends `Location: back`, a relative URL, instead of the referrer. | `grep -rn "'back'" .` |
| 6 | `req.query` uses the `simple` parser by default | **Verified:** `?a[b]=1` gives `{ "a[b]": "1" }` instead of `{ a: { b: "1" } }`. To keep the old nested parsing, call `app.set('query parser', 'extended')`. | Look for nested query params in your API |
| 7 | `req.body` is `undefined` when no body parser ran | **Verified:** it was `{}` in Express 4. Code like `req.body.x` without a parser now throws. `express.urlencoded()` also defaults to `extended: false`. | `grep -rn "req\.body\." .` |
| 8 | Rejected promises from async handlers reach your error middleware | **Verified:** an `async` handler that throws returns your error handler's 500. On Express 4 with Node 22 the same code **crashed the process** (unhandled rejection). This change is a fix, but check that your error handler doesn't leak stack traces. | Review error middleware |
| 9 | `res.status()` accepts only integers from 100 to 999 | **Verified:** `res.status(99.5)` throws `Invalid status code`. | Review dynamic status codes |
| 10 | Node.js 18 or later | `express@5.3.0` declares `"engines": { "node": ">= 18" }`. | `node -v` |

Other changes from the official guide that the fixture didn't cover: `req.host` keeps the port,
`express.static` ignores dotfiles by default, `res.clearCookie` ignores
`maxAge` and `expires`, and `req.acceptsCharset`-style singular methods became plural (`acceptsCharsets`
and so on).

## Step 0: prerequisites

```bash
git switch -c upgrade/express-5
echo ".upshift/" >> .gitignore
```

Upshift's test gate is the only thing that decides whether the bump is kept or rolled back, and changes
3 to 9 above fail **at request time**, not at startup. A test that only `require`s your app passes even
when every route is broken. Make sure your tests make real HTTP requests (for example with `supertest`,
or `fetch` against `app.listen(0)`), and assert status codes, not just bodies.

Upshift runs the `test` script from `package.json`, or the `testCommand` in `.upshiftrc.json`.
`testCommand` is split on whitespace and run **without a shell** (`parseTestCommand()` in
`src/lib/config.ts`), so `&&` doesn't work there. Put the chain in one npm script:

```jsonc
// package.json
"scripts": { "verify": "npm run lint && npm test" }
// .upshiftrc.json
{ "testCommand": "npm run verify" }
```

## Step 1: land on the newest Express 4

```bash
upshift upgrade express --to 4.22.3 -y
git commit -am "chore: express 4.22.3"
```

Express 4 already prints `express deprecated …` warnings for most of the APIs removed in 5. **Verified**
on 4.22.3 for `res.send(status)` and `req.param(name)`. Run your test suite and note every deprecation
line; they are your to-do list.

## Step 2: pre-flight (read-only)

```bash
upshift plan                                          # Verified: "express 4.22.3 → 5.3.0 (medium, major)"
upshift explain express --risk --from 4.22.3 --to 5.3.0
upshift changelog express --from 4.22.3 --to 5.3.0 --limit 10
upshift migrate express --list                        # Verified: "No migration templates found for "express""
upshift upgrade express --to 5.3.0 --dry-run          # prints the npm command and the test command
```

Optional: `upshift explain express --ai --from 4.22.3 --to 5.3.0` is free and unmetered with your own API key (OpenAI, Anthropic, Gemini) or a local model; it costs 1 credit only on the optional Hosted AI.

Notes:

- `upshift changelog` reads GitHub releases. It wasn't verified here because the sandbox's GitHub API
  access returned 401/403. Set `GITHUB_TOKEN` if you hit rate limits.
- `upshift upgrade --dry-run` writes nothing since 0.5.8 (v0.5.7 also saved a backup snapshot).
- `--to` must be an exact version or one of `latest`, `next`, `beta`, `alpha`, `rc` and `canary`
  (`versionSchema` in `src/lib/validate.ts`). **Verified:** `--to ^5.0.0` is rejected with `Invalid
  version`. The same regex also rejects the `latest-4` tag. Without `--to`, Upshift installs `latest`.

## Step 3: fix everything you can while still on Express 4

Changes 3, 4 and 5 all have replacements that **also work on Express 4**. Ship them first, behind
your normal tests, so the version bump itself stays small.

### 3a. Custom template for the mechanical renames

Save this as `upgrade-templates/express-5-prep.json`:

```json
{
  "name": "express-5-prep",
  "description": "Express 5 removals with a drop-in replacement that also works on Express 4",
  "from": "4.x",
  "to": "5.x",
  "package": "express",
  "steps": [
    { "id": "sendfile", "description": "res.sendfile() was removed; use res.sendFile()",
      "find": "res.sendfile(", "replace": "res.sendFile(" },
    { "id": "app-del", "description": "app.del() was removed; use app.delete()",
      "find": "app.del(", "replace": "app.delete(" },
    { "id": "router-del", "description": "router.del() was removed; use router.delete()",
      "find": "router.del(", "replace": "router.delete(" },
    { "id": "redirect-back-sq", "description": "The 'back' magic string was removed from res.redirect()",
      "find": "res.redirect('back')", "replace": "res.redirect(req.get('Referrer') || '/')" },
    { "id": "redirect-back-dq", "description": "The \"back\" magic string was removed from res.redirect()",
      "find": "res.redirect(\"back\")", "replace": "res.redirect(req.get(\"Referrer\") || \"/\")" }
  ],
  "links": ["https://expressjs.com/en/guide/migrating-5.html"]
}
```

```bash
upshift migrate --template-file upgrade-templates/express-5-prep.json --dry-run
upshift migrate --template-file upgrade-templates/express-5-prep.json
git diff
npm test
```

**Verified:** on the fixture this rewrote `res.sendfile(`, `app.del(` and `res.redirect('back')` (3
occurrences, 1 file), and the Express 4 tests still passed. A second run reported `0 occurrences`, so it
is safe to re-run.

How the template engine behaves (`applyTemplate()` in `src/lib/migrate.ts`):

- It does **literal substring** replacement, not AST rewriting. `app.del(` also matches `myapp.del(`,
  and the redirect steps assume your request variable is called `req`. Review `git diff`.
- It rewrites every `.js .ts .jsx .tsx .mjs .cjs` file under the project and skips only
  `node_modules`, `.git` and `dist`. It *will* touch `build/`, `coverage/` and vendored code.
- Keep the template outside your source folders, and run `upshift migrate` from the project root.
  Project-local templates in `./migrations/` are read relative to the current directory, not `--cwd`.

### 3b. The Express codemod (optional), and the bug it can introduce

The Express team published `@expressjs/codemod`. **It is now deprecated on npm** and points to
codemod.com, but 0.0.5 still runs:

```bash
npx @expressjs/codemod upgrade .
```

**Verified** on the fixture: it correctly rewrote `res.json({ ok: true }, 201)` to
`res.status(201).json({ ok: true })`. However, it rewrote `req.param('q')`, where `q` was a **query
string** value, to `req.params.q`. That is wrong: the value is in `req.query.q`, and the tests caught it.
`req.param()` searched params, then body, then query, so each call site needs a person to decide.
Review every `req.param` rewrite by hand.

### 3c. Manual fixes

- `req.param(name)` → `req.params.name`, `req.body.name` or `req.query.name`, whichever is correct for
  that call.
- `res.send(status)` → `res.sendStatus(status)`. `res.send(body, status)` and `res.json(obj, status)` →
  `res.status(status).send(body)` / `.json(obj)`.
- `res.redirect(url, status)` → `res.redirect(status, url)`.
- If any route depends on nested query objects, add `app.set('query parser', 'extended')` now. It works on
  4 and 5.
- Make every `req.body` access defensive, or make sure a body parser always runs first.

```bash
npm test
git commit -am "refactor: Express 5-compatible APIs (still on 4.22.3)"
```

## Step 4: the version bump and route syntax (one commit)

The route-syntax change (breaking change 1) **can't be shipped ahead of the bump**. **Verified:** Express
4.22.3 accepts `'/user{/:id}'` and `'/files/*splat'` without an error, but treats them as literal paths,
so `GET /user/7` returns **404**. Make the route edits in your working tree, then run the test-gated
upgrade so they are tested together:

```diff
-app.get('/files/*', (req, res) => res.send(req.params[0]));
-app.get('/user/:id?', (req, res) => res.json({ id: req.params.id || null }));
+app.get('/files/*splat', (req, res) => res.send(req.params.splat.join('/')));
+app.get('/user{/:id}', (req, res) => res.json({ id: req.params.id || null }));
```

```bash
upshift upgrade express --to 5.3.0 -y
# TypeScript projects: @types/express is a separate package
upshift upgrade @types/express --to 5.0.6 -y
npm ls express                        # must show 5.3.0
git commit -am "feat: express 5.3.0"
```

`-y` is required in CI and other non-interactive shells. Without it, a major bump with the default
`approval.mode: prompt` exits with `Major upgrade requires approval`.

**Verified, both ways:**

- Running the bump **before** Step 3 and the route edits: Upshift printed `Tests failed after upgrading
  express.` and `Rolled back to the previous state (package.json and lockfile restored).`, exited 1, and
  `npm ls express` showed 4.22.3 again.
- Running it **after** them: `Tests passed.` and `Upgrade complete`. `package.json` then had
  `"express": "^5.3.0"`. npm writes a caret range even if you pinned an exact version before, so re-pin
  by hand if your repo requires exact versions.

Don't pass `--skip-tests` here: since 0.5.8 it really does turn off the test gate (and with it the
automatic rollback).

## Rollback, step by step

`upshift rollback` restores **only** `package.json` and the lockfile from `.upshift/backups/<timestamp>/`,
then reinstalls (`src/lib/rollback.ts`). It never touches your source files.

| You're at | How to get back | Notes |
| --- | --- | --- |
| Any committed step | `git reset --hard <previous-commit> && npm ci` | This always works because each step is its own commit. |
| `upgrade express` failed tests | Nothing to do: Upshift already rolled back | Check with `npm ls express`, then `git restore` your route edits or keep fixing them. |
| Bump passed, not committed, you need Express 4 back | `upshift rollback --yes` **and** `git restore <files with route edits>` | **Verified:** `rollback --yes` alone put Express 4.22.3 back, but the Express 5 route syntax stayed and the tests failed, because Express 4 silently 404s those routes. Restoring the source with git fixed it. |
| You want an older snapshot | `upshift rollback --list`, then `upshift rollback -i` | `-i` needs an interactive terminal. |
| Step 3 template or codemod rewrites | `git restore .` | Templates and codemods aren't covered by Upshift backups. |

## Verification checklist

- [ ] `npm ls express` shows 5.x, and nothing in the tree pulls in a second copy of Express 4 for your app.
- [ ] The app starts. Route-syntax errors are thrown when the route is registered, so a successful start
      means none are left.
- [ ] `grep -rnE "req\.param\(|res\.sendfile\(|\.del\(|'back'" .` (excluding `node_modules`) returns nothing.
- [ ] Each endpoint returns the **status code** you expect, especially the ones that used
      `res.send(<number>)` or `res.json(obj, status)`.
- [ ] Wildcard handlers treat `req.params.<name>` as an array.
- [ ] Query parsing matches what clients send (`'query parser'` setting).
- [ ] Error middleware handles rejected promises without leaking stack traces.

## References

- Express 5 migration guide: <https://expressjs.com/en/guide/migrating-5.html>
- Path syntax errors: <https://git.new/pathToRegexpError>
- How Upshift templates work: [`migrations/README.md`](../../migrations/README.md)
