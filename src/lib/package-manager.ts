import { existsSync, readFileSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { loadConfig, parseTestCommand } from "./config.js";
import { findLockfileRoot, findWorkspaceRoot } from "./monorepo.js";
import { normalizeOutdated, type CurrentSource } from "./locked-versions.js";
import { getYarnBerryOutdated, isYarnBerry } from "./yarn-berry.js";

export type PackageManager = "npm" | "yarn" | "pnpm" | "bun";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "yarn", "pnpm", "bun"];

/** Lockfiles each package manager writes, in the order they are checked. Bun ≥1.2 writes the text `bun.lock`; older Bun wrote the binary `bun.lockb`. */
const LOCKFILES_BY_PM: ReadonlyArray<[PackageManager, readonly string[]]> = [
  ["pnpm", ["pnpm-lock.yaml"]],
  ["yarn", ["yarn.lock"]],
  ["bun", ["bun.lock", "bun.lockb"]],
  ["npm", ["package-lock.json", "npm-shrinkwrap.json"]],
];

/**
 * The package manager named by package.json's `packageManager` field (Corepack format, e.g.
 * "pnpm@9.1.0+sha512..."), or null when it is absent, unreadable or names an unknown tool.
 */
export function readPackageManagerField(cwd: string): PackageManager | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8").replace(/^\uFEFF/, "")) as {
      packageManager?: unknown;
    };
    if (typeof pkg.packageManager !== "string") return null;
    const name = pkg.packageManager.trim().split("@")[0];
    return (PACKAGE_MANAGERS as readonly string[]).includes(name) ? (name as PackageManager) : null;
  } catch {
    return null;
  }
}

/** Package managers whose lockfile is present in `dir`, in precedence order (pnpm, yarn, bun, npm). */
export function lockfileManagersIn(dir: string): PackageManager[] {
  return LOCKFILES_BY_PM.filter(([, files]) => files.some((f) => existsSync(path.join(dir, f)))).map(([pm]) => pm);
}

/**
 * Detect the package manager for `cwd` from the lockfile next to its package.json.
 * When several lockfiles are present (e.g. a project mid-migration), package.json's
 * `packageManager` field decides if it names one of them; otherwise pnpm > yarn > bun > npm.
 * With no lockfile, the `packageManager` field is used, then npm.
 *
 * In a workspace package the lockfile usually lives at the workspace root: use
 * {@link resolvePackageManager} there.
 */
export function detectPackageManager(cwd: string): PackageManager {
  const fromField = readPackageManagerField(cwd);
  const present = lockfileManagersIn(cwd);
  if (present.length > 0) {
    return fromField && present.includes(fromField) ? fromField : present[0];
  }
  if (fromField) return fromField;
  if (existsSync(path.join(cwd, "package.json"))) return "npm";

  throw new Error("No package.json or lockfile found. Run in a project directory.");
}

/**
 * Detect the package manager for `cwd`, looking at the workspace root when `cwd` is a workspace
 * package without its own lockfile (npm/yarn/pnpm/Bun workspaces keep one lockfile at the root).
 * `lockRoot` is the directory whose lockfile governs installs in `cwd`.
 */
export function resolvePackageManager(cwd: string): { pm: PackageManager; lockRoot: string } {
  const lockRoot = findLockfileRoot(cwd);
  if (lockRoot.lockfile) return { pm: detectPackageManager(lockRoot.dir), lockRoot: lockRoot.dir };

  // No lockfile yet: a workspace root's `packageManager` field still applies to its packages.
  if (!readPackageManagerField(cwd)) {
    try {
      const root = findWorkspaceRoot(cwd);
      if (root && path.resolve(root.root) !== path.resolve(cwd)) {
        const fromRoot = readPackageManagerField(root.root);
        if (fromRoot) return { pm: fromRoot, lockRoot: root.root };
      }
    } catch {
      // unreadable workspace config: fall back to cwd
    }
  }
  return { pm: detectPackageManager(cwd), lockRoot: cwd };
}

export type OutdatedPackage = {
  name: string;
  /** Installed version; filled from the lockfile/package.json when node_modules is absent ("" if unknown). */
  current: string;
  wanted: string;
  latest: string;
  type?: string;
  /** Set when `current` came from the lockfile or package.json rather than the package manager. */
  currentSource?: CurrentSource;
};

/**
 * Outdated direct dependencies. npm/pnpm omit `current` without node_modules (fresh clone);
 * it is then filled from the lockfile or package.json (see `currentSource`).
 */
export async function getOutdatedPackages(cwd: string, pm?: PackageManager): Promise<OutdatedPackage[]> {
  return normalizeOutdated(cwd, await getOutdatedPackagesRaw(cwd, pm));
}

async function getOutdatedPackagesRaw(cwd: string, pm?: PackageManager): Promise<OutdatedPackage[]> {
  const packageManager = pm ?? detectPackageManager(cwd);

  if (packageManager === "npm") {
    const result = await runCommand("npm", ["outdated", "--json"], cwd, [0, 1]);
    const stdout = result.stdout.trim();
    if (!stdout) return [];

    const parsed = JSON.parse(stdout) as Record<
      string,
      { current: string; wanted: string; latest: string; type?: string }
    >;

    return Object.entries(parsed).map(([name, info]) => ({
      name,
      current: info.current,
      wanted: info.wanted,
      latest: info.latest,
      type: info.type,
    }));
  }

  if (packageManager === "yarn") {
    // Yarn 2+ has no `outdated` command (it printed a usage error, read as "up to date").
    if (isYarnBerry(cwd)) return getYarnBerryOutdated(cwd);
    const result = await runCommand("yarn", ["outdated", "--json"], cwd, [0, 1]);
    const stdout = result.stdout.trim();
    if (!stdout) return [];

    const entries: OutdatedPackage[] = [];
    for (const line of stdout.split("\n")) {
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          data?: { body?: Array<[string, string, string, string, string, string]> };
        };
        if (obj.type === "table" && obj.data?.body) {
          for (const row of obj.data.body) {
            entries.push({
              name: row[0],
              current: row[1],
              wanted: row[2],
              latest: row[3],
              type: row[4],
            });
          }
        }
      } catch {
        // skip malformed lines
      }
    }
    return entries;
  }

  if (packageManager === "pnpm") {
    const result = await runCommand("pnpm", ["outdated", "--json"], cwd, [0, 1]);
    const stdout = result.stdout.trim();
    if (!stdout) return [];

    const parsed = JSON.parse(stdout) as Record<
      string,
      { current: string; wanted: string; latest: string; dependencyType?: string }
    >;

    return Object.entries(parsed).map(([name, info]) => ({
      name,
      current: info.current,
      wanted: info.wanted,
      latest: info.latest,
      type: info.dependencyType,
    }));
  }

  if (packageManager === "bun") {
    return getBunOutdated(cwd);
  }

  return [];
}

/** Run `bun outdated` (which has no --json flag) and parse its table; throws if Bun reports an error. */
export async function getBunOutdated(cwd: string): Promise<OutdatedPackage[]> {
  const result = await runCommand("bun", ["outdated"], cwd, [0, 1]);
  if (result.exitCode !== 0) {
    const reason =
      result.stderr
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join("; ") || "no error output";
    throw Object.assign(new Error(`bun outdated failed in ${cwd}: ${reason}`), { code: "OUTDATED_FAILED" });
  }
  return parseBunOutdated(result.stdout);
}

const BUN_DEP_TYPES: Record<string, string> = {
  dev: "devDependencies",
  peer: "peerDependencies",
  optional: "optionalDependencies",
};

/**
 * Parse the table `bun outdated` prints (Bun has no `--json` for it). Accepts ASCII `|` and
 * box-drawing `│` separators and ANSI colour codes; columns are found by header name, so the
 * extra `Workspace` column Bun adds with `--filter` is fine. Output with no table (nothing outdated)
 * yields []. A table without the expected header throws rather than silently reporting "up to date".
 */
export function parseBunOutdated(output: string): OutdatedPackage[] {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const rows = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[|│]/.test(l))
    .map((l) =>
      l
        .replace(/^[|│]|[|│]$/g, "")
        .split(/[|│]/)
        .map((c) => c.trim())
    )
    // separator rows are made only of dashes / box-drawing rules
    .filter((cells) => cells.some((c) => c && !/^[-─┼┬┴├┤┌┐└┘]+$/.test(c)));
  if (rows.length === 0) return [];

  const header = rows[0].map((c) => c.toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const [iName, iCurrent, iUpdate, iLatest] = [col("package"), col("current"), col("update"), col("latest")];
  if ([iName, iCurrent, iUpdate, iLatest].some((i) => i < 0)) {
    throw Object.assign(new Error(`Unrecognised \`bun outdated\` output: ${rows[0].join(" | ").slice(0, 200)}`), {
      code: "OUTDATED_FAILED",
    });
  }

  const entries: OutdatedPackage[] = [];
  for (const cells of rows.slice(1)) {
    const m = /^(.+?)(?:\s+\((dev|peer|optional)\))?$/.exec(cells[iName] ?? "");
    if (!m) continue;
    entries.push({
      name: m[1],
      current: cells[iCurrent] ?? "",
      wanted: cells[iUpdate] ?? "",
      latest: cells[iLatest] ?? "",
      type: m[2] ? BUN_DEP_TYPES[m[2]] : "dependencies",
    });
  }
  return entries;
}

export type DeclaredDependency = {
  /** The range as written in package.json, e.g. "1.2.3", "^1.2.3", "~1.2.3". */
  range: string;
  /** Declared under devDependencies (and not dependencies). */
  dev: boolean;
};

/** How a package is declared in cwd/package.json, or null if it is not a direct dependency. */
export function getDeclaredDependency(cwd: string, packageName: string): DeclaredDependency | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const prod = pkg.dependencies?.[packageName];
    if (typeof prod === "string") return { range: prod, dev: false };
    const dev = pkg.devDependencies?.[packageName];
    if (typeof dev === "string") return { range: dev, dev: true };
  } catch {
    // no or unreadable package.json: fall through to the package manager defaults
  }
  return null;
}

/**
 * Arguments for adding/upgrading one package so the edit matches how it is already declared:
 * an exact pin stays exact, a ~range stays ~, and a devDependency stays a devDependency.
 * (A plain `npm install x@1.2.3` would rewrite an exact pin "1.2.0" to "^1.2.3", and
 * `yarn add`/`pnpm add` without -D would move a devDependency into dependencies.)
 */
export function getAddArgs(
  pm: PackageManager,
  packageName: string,
  version?: string,
  declared?: DeclaredDependency | null
): string[] {
  const range = declared?.range.trim() ?? "";
  const exact = /^=?v?\d+\.\d+\.\d+(?:[-+][\w.+-]*)?$/.test(range);
  const tilde = range.startsWith("~");
  const spec = version ? `${packageName}@${tilde && /^\d/.test(version) ? "~" : ""}${version}` : packageName;

  const args = pm === "npm" ? ["install", spec] : ["add", spec];
  const shortFlags = pm === "yarn" || pm === "bun";
  if (declared?.dev) args.push(shortFlags ? "--dev" : "--save-dev");
  if (exact) args.push(shortFlags ? "--exact" : "--save-exact");
  return args;
}

export async function installPackage(
  cwd: string,
  packageName: string,
  version?: string,
  pm?: PackageManager
): Promise<void> {
  const packageManager = pm ?? detectPackageManager(cwd);
  await runCommand(
    packageManager,
    getAddArgs(packageManager, packageName, version, getDeclaredDependency(cwd, packageName)),
    cwd
  );
}

export async function reinstallDependencies(cwd: string, pm?: PackageManager): Promise<void> {
  const packageManager = pm ?? detectPackageManager(cwd);

  if (packageManager === "npm") {
    await runCommand("npm", ["install"], cwd);
  } else if (packageManager === "yarn") {
    await runCommand("yarn", ["install"], cwd);
  } else if (packageManager === "pnpm") {
    await runCommand("pnpm", ["install"], cwd);
  } else if (packageManager === "bun") {
    await runCommand("bun", ["install"], cwd);
  }
}

export async function runTests(cwd: string, pm?: PackageManager): Promise<void> {
  const testCommand = parseTestCommand(loadConfig(cwd).testCommand);
  if (testCommand) {
    await runCommand(testCommand[0], testCommand.slice(1), cwd);
    return;
  }

  const packageManager = pm ?? detectPackageManager(cwd);

  if (packageManager === "npm") {
    await runCommand("npm", ["test"], cwd);
  } else if (packageManager === "yarn") {
    await runCommand("yarn", ["test"], cwd);
  } else if (packageManager === "pnpm") {
    await runCommand("pnpm", ["test"], cwd);
  } else if (packageManager === "bun") {
    // `bun test` is Bun's own test runner and ignores the "test" script; `bun run test` runs the script.
    await runCommand("bun", ["run", "test"], cwd);
  }
}

export async function runAudit(cwd: string, pm?: PackageManager): Promise<{ stdout: string; exitCode: number }> {
  const packageManager = pm ?? detectPackageManager(cwd);

  if (packageManager === "npm") {
    const result = await runCommand("npm", ["audit", "--json"], cwd, [0, 1, 2]);
    return { stdout: result.stdout, exitCode: result.exitCode };
  }

  if (packageManager === "yarn") {
    const result = await runCommand("yarn", ["audit", "--json"], cwd, [0, 1, 2, 4, 8, 16]);
    return { stdout: result.stdout, exitCode: result.exitCode };
  }

  if (packageManager === "pnpm") {
    const result = await runCommand("pnpm", ["audit", "--json"], cwd, [0, 1, 2]);
    return { stdout: result.stdout, exitCode: result.exitCode };
  }

  if (packageManager === "bun") throw new Error(BUN_AUDIT_UNSUPPORTED);

  return { stdout: "", exitCode: 0 };
}

export async function runAuditFix(cwd: string, pm?: PackageManager): Promise<void> {
  const packageManager = pm ?? detectPackageManager(cwd);

  if (packageManager === "npm") {
    await runCommand("npm", ["audit", "fix"], cwd);
  } else if (packageManager === "yarn") {
    // Yarn doesn't have audit fix, suggest npm
    throw new Error("Yarn doesn't support audit fix. Run: npm audit fix");
  } else if (packageManager === "pnpm") {
    // pnpm doesn't have audit fix either
    throw new Error("pnpm doesn't support audit fix. Run: npm audit fix");
  } else if (packageManager === "bun") {
    throw new Error(BUN_AUDIT_UNSUPPORTED);
  }
}

/** Shown when an audit is requested for a Bun project; `bun audit` output is not parsed yet. */
export const BUN_AUDIT_UNSUPPORTED =
  "Vulnerability audit is not supported for Bun projects yet. Run `bun audit` directly to see advisories.";

export function getLockfileName(pm: PackageManager): string {
  switch (pm) {
    case "npm":
      return "package-lock.json";
    case "yarn":
      return "yarn.lock";
    case "pnpm":
      return "pnpm-lock.yaml";
    case "bun":
      return "bun.lock";
  }
}

/**
 * Every lockfile `pm` may read or write. Back up/restore all of them: Bun may have either the
 * text `bun.lock` or the legacy binary `bun.lockb`.
 */
export function getLockfileNames(pm: PackageManager): string[] {
  return pm === "bun" ? ["bun.lock", "bun.lockb"] : [getLockfileName(pm)];
}

export function getInstallCommand(pm: PackageManager): string {
  switch (pm) {
    case "npm":
      return "npm install";
    case "yarn":
      return "yarn";
    case "pnpm":
      return "pnpm install";
    case "bun":
      return "bun install";
  }
}

export function getAddCommand(pm: PackageManager, packageName: string, version?: string): string {
  const spec = version ? `${packageName}@${version}` : packageName;

  switch (pm) {
    case "npm":
      return `npm install ${spec}`;
    case "yarn":
      return `yarn add ${spec}`;
    case "pnpm":
      return `pnpm add ${spec}`;
    case "bun":
      return `bun add ${spec}`;
  }
}
