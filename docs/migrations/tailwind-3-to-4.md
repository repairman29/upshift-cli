# Tailwind CSS 3 → 4

**Target:** `tailwindcss` 3.x → **4.3.5** (`latest` on 2026-12-12). Depending on your build setup you also
need `@tailwindcss/postcss`, `@tailwindcss/vite` or `@tailwindcss/cli` at the same version.
**Official guide:** <https://tailwindcss.com/docs/upgrade-guide>

Read the [general protocol and gotchas](./README.md) first. This guide refers to them by number.

## Why this upgrade works differently

React and ESLint can be migrated piece by piece and then bumped. Tailwind 4 changes the build plugin, the
CSS entry point, the config format and the class names **all at once**, and the v4 PostCSS plugin needs
`tailwindcss@4`. There's no in-between state that builds on both majors. So:

- **`upshift upgrade tailwindcss --to 4.3.5` on its own will always fail the test gate.** That's
  expected and safe. **Verified:** on a PostCSS fixture Upshift printed `Tests failed after upgrading
  tailwindcss.`, restored `package.json` and the lockfile, and left the tree clean.
- The real migration is done by the official tool, `npx @tailwindcss/upgrade`. It edits CSS, templates,
  config **and** `package.json`.
- **Git is the rollback mechanism.** Upshift adds pre-flight checks, a snapshot of the dependency state,
  a template for leftovers, and test-gated follow-up bumps.

## The breaking changes that bite most

| # | Change | What breaks | Handled by `@tailwindcss/upgrade`? |
| --- | --- | --- | --- |
| 1 | **PostCSS plugin moved to `@tailwindcss/postcss`.** Import handling and vendor prefixing are built in, so `postcss-import` and `autoprefixer` are no longer needed. | The build fails because `tailwindcss` can't be used as a PostCSS plugin any more. | **Verified: yes.** It rewrote `postcss.config.js` to `'@tailwindcss/postcss': {}`, installed the plugin and removed `autoprefixer`. |
| 2 | **`@tailwind base/components/utilities` replaced by `@import "tailwindcss";`** | CSS output is empty or broken. | **Verified: yes.** |
| 3 | **CSS-first config.** `tailwind.config.js` isn't auto-detected any more; theme values move into `@theme { … }` as CSS variables, or you keep the JS file with `@config "./tailwind.config.js";`. | Custom colors, spacing and fonts disappear. | **Verified: yes.** `theme.extend.colors.brand` became `@theme { --color-brand: #0f766e; }` and `tailwind.config.js` was deleted. |
| 4 | **Utility scale renames**: `shadow-sm`→`shadow-xs`, `shadow`→`shadow-sm`, `rounded`→`rounded-sm`, `rounded-sm`→`rounded-xs`, `blur`→`blur-sm`, `outline-none`→`outline-hidden`, `ring`→`ring-3`, and the same for `drop-shadow-*` and `backdrop-blur-*`. | Everything still builds, but shadows, radii and blur are one step smaller. A silent visual regression. | **Verified: yes** for `shadow-sm`, `rounded`, `outline-none` and `ring`. Don't try this with find/replace (see below). |
| 5 | **Default `ring` width 3px→1px and colour blue-500→`currentColor`. Default border colour gray-200→`currentColor`.** | Focus rings and borders look different. | **Verified: partly.** It adds a compatibility `@layer base` block that keeps v3 border colours. Ring colour is up to you. |
| 6 | **Opacity utilities removed**: `bg-opacity-*`, `text-opacity-*`, `border-opacity-*`, etc. Use `/` modifiers such as `bg-black/50`. | **Silent**: the class produces no CSS at all. | **Verified: NO** for `bg-brand bg-opacity-50`. The tool left it as it was, and v4.3.5 emitted **no rule** for `.bg-opacity-50`. Fix by hand. |
| 7 | **Arbitrary CSS-variable syntax**: `bg-[--brand]` became `bg-(--brand)`. **Variant stacking now reads left to right**: `first:*:pt-0` became `*:first:pt-0`. | Styles stop matching. | Yes, per the official docs |
| 8 | **`@layer utilities { .x {…} }` became `@utility x {…}`. `theme()` became `var(--…)`.** | Custom utilities lose their variants, such as `hover:x`. | Mostly, per the official docs. Review the diff. |
| 9 | **`hover:` only applies on devices that support hover** (`@media (hover: hover)`) | Touch devices lose their hover styles. | No. This is a behaviour change to accept or override. |
| 10 | **Modern browsers only**: Safari 16.4+, Chrome 111+, Firefox 128+. | Older browsers get broken layouts because v4 relies on `@property` and `color-mix()`. | No. This is a product decision. **If you have to support older browsers, stay on 3.4.x** (`v3-lts` dist-tag, 3.4.19). |
| 11 | **Sass, Less and Stylus aren't supported** as preprocessors in front of v4. `corePlugins` and `resolveConfig` are gone. | The build fails. | No |

## Step 0: prerequisites

```bash
git switch -c upgrade/tailwind-4
echo ".upshift/" >> .gitignore
git status --porcelain       # must be empty: the upgrade tool expects a clean tree
node --version               # the official upgrade tool requires Node.js 20+
```

**The test gate must build CSS and check it.** Unit tests rarely notice missing styles. At a minimum,
build the stylesheet and assert that key selectors exist. Visual regression tests (Playwright or
Chromatic screenshots) are much better, because breaking changes 4–6 only show up visually.

```jsonc
// package.json
"scripts": {
  "build:css": "postcss src/styles.css -o dist/out.css",
  "verify": "npm run build:css && node scripts/check-css.cjs && npm test"
}
// .upshiftrc.json: one command, no shell operators (README gotcha 8)
{ "testCommand": "npm run verify" }
```

```js
// scripts/check-css.cjs: fail the gate if critical utilities stop being generated
const css = require("fs").readFileSync("dist/out.css", "utf8");
for (const sel of [".bg-brand", ".container"]) { // pick selectors your app actually uses
  if (!css.includes(sel)) { console.error("missing " + sel); process.exit(1); }
}
```

## Step 1: land on the newest Tailwind 3 release

```bash
upshift upgrade tailwindcss --to 3.4.19 -y
git commit -am "chore: tailwindcss 3.4.19"
```

## Step 2: pre-flight (read-only, plus one snapshot)

```bash
upshift plan
upshift explain tailwindcss --risk --from 3.4.19 --to 4.3.5
upshift changelog tailwindcss --from 3.4.19 --to 4.3.5 --limit 20
upshift migrate tailwindcss --list            # no bundled Tailwind template
upshift upgrade tailwindcss --to 4.3.5 --dry-run
```

The final `--dry-run` also **saves a backup of the current `package.json` and lockfile** in
`.upshift/backups/<timestamp>/` (`createBackup()` runs before the dry-run check; README gotcha 3). Because
`@tailwindcss/upgrade` changes dependencies itself, without going through Upshift, this is the only
Upshift snapshot of the pre-upgrade dependencies you'll have. Git remains the main rollback.

Write down which files still use the removed opacity utilities, because the tool may not fix them (breaking
change 6):

```bash
grep -rnoE "\b(bg|text|border|divide|ring|placeholder)-opacity-[0-9]+" src
```

## Step 3: run the official upgrade tool

```bash
npx @tailwindcss/upgrade
git status --short && git diff
```

**Verified** on a PostCSS fixture (3.4.19 → 4.3.5). The tool:

- migrated `src/styles.css` (`@import 'tailwindcss';`, an `@theme` block, and a border-colour compatibility layer)
- updated `tailwindcss` to `^4.3.5`, installed `@tailwindcss/postcss`, removed `autoprefixer`, and
  rewrote `postcss.config.js`
- moved `tailwind.config.js` into CSS and deleted it
- rewrote class names in `src/Card.jsx`: `shadow-sm`→`shadow-xs`, `rounded`→`rounded-sm`,
  `outline-none`→`outline-hidden`, `ring`→`ring-3`, `overflow-ellipsis`→`text-ellipsis`
- **left `flex-shrink-0` and `bg-opacity-50` unchanged**

Vite users should switch to `@tailwindcss/vite`, and CLI users to `@tailwindcss/cli`. The tool handles
these too. Check that `package.json` scripts now call the right binary.

## Step 4: clean up what the tool missed

### 4a. Leftovers template (safe, exact tokens only)

Save this as `upgrade-templates/tailwind-4-leftovers.json`:

```json
{
  "name": "tailwind-4-leftovers",
  "description": "Deprecated Tailwind v3 utilities the official upgrade tool may leave behind",
  "from": "3.x",
  "to": "4.x",
  "package": "tailwindcss",
  "steps": [
    { "id": "flex-shrink-0", "description": "flex-shrink-0 -> shrink-0", "find": "flex-shrink-0", "replace": "shrink-0" },
    { "id": "flex-grow-0", "description": "flex-grow-0 -> grow-0", "find": "flex-grow-0", "replace": "grow-0" },
    { "id": "overflow-ellipsis", "description": "overflow-ellipsis -> text-ellipsis", "find": "overflow-ellipsis", "replace": "text-ellipsis" }
  ],
  "links": ["https://tailwindcss.com/docs/upgrade-guide"]
}
```

```bash
upshift migrate --template-file upgrade-templates/tailwind-4-leftovers.json --dry-run
upshift migrate --template-file upgrade-templates/tailwind-4-leftovers.json
```

**Verified:** this rewrote `flex-shrink-0` to `shrink-0` in `src/Card.jsx` and the CSS build still
passed. (v4.3.5 still emits `.flex-shrink-0`, but `shrink-0` is the supported name.)

> **Don't put the scale renames (breaking change 4) in a find/replace template.** `upshift migrate`
> replaces literal substrings (README gotcha 9). A `"rounded"` → `"rounded-sm"` step would also hit
> `rounded-lg` (giving `rounded-sm-lg`) and would double-apply if run again. The renames are also
> chained (`shadow-sm`→`shadow-xs` *and* `shadow`→`shadow-sm`), so the order of steps decides the result.
> The official tool handles this with real class parsing. `migrate` also only scans
> `.js/.ts/.jsx/.tsx/.mjs/.cjs`. It **does not touch `.html`, `.vue`, `.svelte` or `.css`**, so check
> those files by hand.

### 4b. Opacity utilities (by hand)

Using the `grep` list from Step 2, fold each one into a colour modifier:

```diff
- <div className="bg-brand bg-opacity-50">
+ <div className="bg-brand/50">
```

Then confirm none are left: `grep -rnE "\b[a-z]+-opacity-[0-9]+" src` should return nothing, apart from
plain `opacity-*`, which is still valid.

### 4c. Run the gate and commit

```bash
npm run verify
git add -A && git commit -m "feat: tailwindcss 4.3.5"
```

## Step 5: test-gated follow-up bumps

Once v4 is committed, make every later 4.x bump through Upshift so that each one is gated and rolled
back on failure. Move `tailwindcss` and its build plugin together, one test-gated command each, and commit
only when both pass:

```bash
upshift upgrade tailwindcss --to <next 4.x.y> -y
upshift upgrade @tailwindcss/postcss --to <same 4.x.y> -y   # or @tailwindcss/vite / @tailwindcss/cli
```

If you use `prettier-plugin-tailwindcss`, bump it to a release that supports v4 in the same way.

## Rollback, step by step

| You're at | How to get back | Notes |
| --- | --- | --- |
| `upshift upgrade tailwindcss --to 4.3.5` failed tests | Nothing to do: Upshift already rolled back | **Verified.** This always happens when you bump without Step 3. |
| `@tailwindcss/upgrade` ran, not committed | `git restore --staged --worktree . && npm ci` | It changed CSS, templates, config **and** `package.json`. Git restores all of them, including the deleted `tailwind.config.js`. On the fixture the tool created no new untracked files, so check `git status` before you reach for `git clean`. |
| Same, but only want the dependencies back | `upshift rollback --list`, then `upshift rollback --yes` | Restores the snapshot from the Step 2 `--dry-run`, if it's still the newest backup (README gotcha 3). Source and CSS are **not** restored (gotcha 1). |
| Committed, then found a visual regression | `git revert <tailwind-4-commit> && npm ci` | Steps 1–2 are separate commits, so the revert is clean. |
| Need older-browser support | Stay on, or go back to, `tailwindcss@3.4.19` (the `v3-lts` dist-tag) | Breaking change 10 has no workaround in v4. |

## Verification checklist

- [ ] `npm ls tailwindcss @tailwindcss/postcss` shows matching 4.x versions, with no stray 3.x left in the tree.
- [ ] Your CSS entry file has `@import "tailwindcss";` and no `@tailwind` directives.
- [ ] Custom theme values (colours, fonts, spacing) appear in the built CSS as `--color-*`, `--font-*` etc.
- [ ] No `*-opacity-N` utilities are left (breaking change 6). They fail silently.
- [ ] Shadows, radii, rings and borders were checked visually on key pages (breaking changes 4–5). Screenshot diffs are best.
- [ ] Hover styles behave acceptably on touch devices (breaking change 9).
- [ ] The browser support matrix was signed off (breaking change 10).
- [ ] Files `upshift migrate` doesn't scan (`.html`, `.vue`, `.svelte`, `.css`) were reviewed.

## References

- Upgrade guide: <https://tailwindcss.com/docs/upgrade-guide>
- Tailwind CSS v4.0 announcement: <https://tailwindcss.com/blog/tailwindcss-v4>
- Compatibility (browsers, preprocessors): <https://tailwindcss.com/docs/compatibility>
