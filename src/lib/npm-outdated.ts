/**
 * Two things `npm outdated --json` gets wrong for direct dependencies:
 *
 * 1. It skips devDependencies that are not on disk, so a fresh clone (or `npm ci --omit=dev`) never
 *    hears about them. Dependencies get no such treatment, so npm is asked again with the missing
 *    ones listed as dependencies. Asking npm, not the registry, keeps the project's auth, scoped
 *    registries and proxy settings.
 * 2. It keys an alias as `<name>:<real>@<range>`, which is not the name of any dependency.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runCommand } from "./exec.js";
import { readDeclaredRanges } from "./locked-versions.js";

function readDevDependencies(cwd: string): Record<string, string> {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    const other = { ...pkg.dependencies, ...pkg.optionalDependencies };
    return Object.fromEntries(
      Object.entries<unknown>(pkg.devDependencies ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string" && !(e[0] in other)
      )
    );
  } catch {
    return {};
  }
}

/** Registry devDependencies of `cwd` that are in neither its own nor the workspace root's node_modules. */
export function missingDevDependencies(
  cwd: string,
  root: string = cwd,
  skip?: ReadonlySet<string>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(readDevDependencies(cwd)).filter(
      ([name, spec]) =>
        !skip?.has(name) &&
        // Not file:, workspace:, git or GitHub (`user/repo`) references.
        (spec.startsWith("npm:") || !/[:/#]/.test(spec)) &&
        ![cwd, root].some((dir) => existsSync(path.join(dir, "node_modules", name)))
    )
  );
}

/** `npm outdated --json` for `deps` alone, in an empty project that uses the `.npmrc` in `configDir`. */
export async function runNpmOutdatedFor(
  deps: Record<string, string>,
  configDir: string
): Promise<Awaited<ReturnType<typeof runCommand>>> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-outdated-"));
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, dependencies: deps }));
    const npmrc = path.resolve(configDir, ".npmrc");
    if (existsSync(npmrc)) {
      try {
        // A link, so that tokens are not copied around.
        symlinkSync(npmrc, path.join(dir, ".npmrc"));
      } catch {
        // Windows needs extra rights for links. mkdtemp made the directory private to this user.
        copyFileSync(npmrc, path.join(dir, ".npmrc"));
      }
    }
    return await runCommand("npm", ["outdated", "--json"], dir, [0, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Maps npm's key for each aliased dependency of `cwd` to the name package.json uses. */
export function npmAliasKeys(cwd: string): Map<string, string> {
  const keys = new Map<string, string>();
  for (const [name, spec] of readDeclaredRanges(cwd)) {
    if (spec.startsWith("npm:"))
      keys.set(
        spec.replace("npm", () => name),
        name
      );
  }
  return keys;
}
