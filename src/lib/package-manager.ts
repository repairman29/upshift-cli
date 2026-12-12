import { existsSync, readFileSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { loadConfig, parseTestCommand } from "./config.js";

export type PackageManager = "npm" | "yarn" | "pnpm";

export function detectPackageManager(cwd: string): PackageManager {
  const pnpmLock = path.join(cwd, "pnpm-lock.yaml");
  const yarnLock = path.join(cwd, "yarn.lock");
  const npmLock = path.join(cwd, "package-lock.json");
  const pkgJson = path.join(cwd, "package.json");

  if (existsSync(pnpmLock)) return "pnpm";
  if (existsSync(yarnLock)) return "yarn";
  if (existsSync(npmLock)) return "npm";
  if (existsSync(pkgJson)) return "npm";

  throw new Error("No package.json or lockfile found. Run in a project directory.");
}

export type OutdatedPackage = {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  type?: string;
};

export async function getOutdatedPackages(cwd: string, pm?: PackageManager): Promise<OutdatedPackage[]> {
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

  return [];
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
  if (declared?.dev) args.push(pm === "yarn" ? "--dev" : "--save-dev");
  if (exact) args.push(pm === "yarn" ? "--exact" : "--save-exact");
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
  }
}

export function getLockfileName(pm: PackageManager): string {
  switch (pm) {
    case "npm":
      return "package-lock.json";
    case "yarn":
      return "yarn.lock";
    case "pnpm":
      return "pnpm-lock.yaml";
  }
}

export function getInstallCommand(pm: PackageManager): string {
  switch (pm) {
    case "npm":
      return "npm install";
    case "yarn":
      return "yarn";
    case "pnpm":
      return "pnpm install";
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
  }
}
