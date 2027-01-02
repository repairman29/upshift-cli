import chalk from "chalk";
import ora from "ora";
import { existsSync, readFileSync, realpathSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { getBunOutdated, resolvePackageManager, type PackageManager } from "./package-manager.js";
import { normalizeOutdated, formatCurrent, type CurrentSource } from "./locked-versions.js";
import { formatExcluded, partitionExcluded, resolveExcludePatterns, type ExcludedPackage } from "./exclude.js";
import { summarizeVulnerabilityCounts } from "./health-score.js";
import { fetchWithRetry, fetchWithTimeout } from "./http.js";
import { getRegistryOutdated, getYarnBerryOutdated, isYarnBerry, npmRegistry } from "./yarn-berry.js";
import { npmWorkspaceContext, packageName } from "./npm-workspace.js";
import { missingDevDependencies, npmAliasKeys, runNpmOutdatedFor } from "./npm-outdated.js";
import {
  auditStatusJson,
  auditUnknownReason,
  tryAuditDependencies,
  tryCargoAudit,
  type AuditFailure,
  type CargoAuditReport,
  type VulnerabilitySummary,
} from "./vulnerability-audit.js";
import {
  detectEcosystem,
  getPythonOutdated,
  getRubyOutdated,
  getGoOutdated,
  getCargoOutdated,
  detectPythonDiamondConflicts,
} from "./ecosystem.js";

export type ScanOptions = {
  cwd: string;
  json: boolean;
  licenses?: boolean;
  report?: string;
  /** When set with report, POST report to a self-hosted Radar endpoint (env UPSHIFT_RADAR_UPLOAD_URL + UPSHIFT_RADAR_TOKEN) */
  uploadUrl?: string;
  uploadToken?: string;
  /** Package names / globs to leave out (from --exclude); the config's `exclude`/`ignore`/`scan.exclude` are added. */
  exclude?: string[];
};

export type OutdatedEntry = {
  name: string;
  /** Installed version; filled from the lockfile/package.json when node_modules is absent ("" if unknown). */
  current: string;
  wanted: string;
  latest: string;
  type?: string;
  /** Set when `current` was not reported by the package manager but read from the lockfile or package.json. */
  currentSource?: CurrentSource;
};

async function uploadReport(uploadUrl: string, token: string, report: Record<string, unknown>): Promise<void> {
  // Bounded, not retried (a POST): a dead upload endpoint must not hang a CI scan.
  const res = await fetchWithTimeout(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Upload-Token": token,
    },
    body: JSON.stringify({ report }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Radar report upload failed (${res.status}): ${err}`);
  }
}

export type ScanData = {
  packageManager: string;
  outdated: OutdatedEntry[];
  /** null means unknown (see `auditError`), never "none found". */
  vulnerabilities: VulnerabilitySummary | null;
  /** Why `vulnerabilities` is null. Absent when the audit worked or was not requested. */
  auditError?: AuditFailure;
};

/**
 * Raw scan data that throws when the outdated check fails, so callers can't mistake a failed scan
 * for "everything is current" (debt and pr-description used to). Node only.
 */
export async function runScanData(cwd: string, opts: { vulnerabilities?: boolean } = {}): Promise<ScanData> {
  const packageManager = detectPackageManager(cwd);
  const outdated = await getOutdatedDependencies(packageManager, cwd);
  if (opts.vulnerabilities === false) return { packageManager, outdated, vulnerabilities: null };
  // A failed audit degrades the scan to "vulnerabilities unknown"; it does not fail it.
  return { packageManager, outdated, ...(await tryAuditDependencies(packageManager, cwd)) };
}

/** Returns raw scan data for use by suggest/plan/Radar, or null if the scan failed. Node only. */
export async function runScanForSuggest(cwd: string): Promise<ScanData | null> {
  try {
    return await runScanData(cwd);
  } catch {
    return null;
  }
}

export async function runScan(options: ScanOptions): Promise<void> {
  const spinner = ora("Scanning dependencies...").start();
  try {
    const ecosystem = detectEcosystem(options.cwd);
    const excludePatterns = resolveExcludePatterns(options.cwd, "scan", options.exclude ?? []);

    if (ecosystem !== "node") {
      let outdated: OutdatedEntry[];
      let label: string;
      let licenses: Record<string, string> | undefined;
      let cargo: Awaited<ReturnType<typeof tryCargoAudit>> | undefined;
      let diamonds: Awaited<ReturnType<typeof detectPythonDiamondConflicts>> | undefined;

      if (ecosystem === "python") {
        outdated = await getPythonOutdated(options.cwd);
        label = "python (pip/poetry/pypi)";
        if (options.licenses) licenses = await getPythonLicenses(options.cwd);
        // Always check for diamond conflicts on Python projects
        diamonds = await detectPythonDiamondConflicts(options.cwd);
      } else if (ecosystem === "ruby") {
        outdated = await getRubyOutdated(options.cwd);
        label = "ruby (bundler)";
      } else if (ecosystem === "rust") {
        [outdated, cargo] = await Promise.all([getCargoOutdated(options.cwd), tryCargoAudit(options.cwd)]);
        label = "rust (cargo)";
      } else {
        outdated = await getGoOutdated(options.cwd);
        label = "go";
      }
      const filtered = partitionExcluded(outdated, excludePatterns);
      outdated = filtered.kept;
      const excluded = filtered.excluded;
      // `cargoAudit` is null when the audit did not finish: an empty list would read as "none found".
      const auditJson = cargo ? { cargoAudit: cargo.cargoAudit, ...auditStatusJson(cargo) } : {};
      spinner.succeed(cargo?.auditError ? "Scan complete, but without vulnerability results" : "Scan complete");
      const reportPayload = options.report
        ? {
            status: "ok",
            ecosystem: label,
            outdated,
            licenses: licenses ?? undefined,
            diamondConflicts: diamonds?.length ? diamonds : undefined,
            ...auditJson,
            excluded: excluded.length ? excluded : undefined,
            cwd: options.cwd,
            timestamp: new Date().toISOString(),
          }
        : undefined;
      if (reportPayload && options.report) {
        const { writeFileSync } = await import("fs");
        writeFileSync(options.report, JSON.stringify(reportPayload, null, 2), "utf8");
      }
      if (options.uploadUrl && options.uploadToken && reportPayload) {
        await uploadReport(options.uploadUrl, options.uploadToken, reportPayload);
      }
      if (options.json) {
        const out: Record<string, unknown> = { status: "ok", ecosystem: label, outdated };
        if (licenses) out.licenses = licenses;
        if (diamonds?.length) out.diamondConflicts = diamonds;
        Object.assign(out, auditJson);
        if (cargo?.auditError) {
          console.error(`Warning: vulnerabilities are unknown: ${auditUnknownReason(cargo.auditError)}`);
        }
        if (excluded.length) out.excluded = excluded;
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
        return;
      }
      renderHumanOutput(label, outdated, null, licenses, cargo?.auditError, cargo?.cargoAudit);
      renderExcluded(excluded);
      if (diamonds?.length) renderDiamondConflicts(diamonds);
      if (cargo?.cargoAudit) renderCargoAudit(cargo.cargoAudit);
      return;
    }

    const packageManager = detectPackageManager(options.cwd);
    const { kept: outdated, excluded } = partitionExcluded(
      await getOutdatedDependencies(packageManager, options.cwd),
      excludePatterns
    );
    const { vulnerabilities, auditError } = await tryAuditDependencies(packageManager, options.cwd);
    const auditJson = auditStatusJson({ vulnerabilities, auditError });

    let licenses: Record<string, string> | undefined;
    if (options.licenses && packageManager === "npm") {
      licenses = await getLicenses(options.cwd);
    }

    const reportPayload = options.report
      ? {
          status: "ok",
          packageManager,
          outdated,
          vulnerabilities,
          ...auditJson,
          licenses: licenses ?? undefined,
          excluded: excluded.length ? excluded : undefined,
          cwd: options.cwd,
          timestamp: new Date().toISOString(),
        }
      : undefined;
    if (reportPayload && options.report) {
      const { writeFileSync } = await import("fs");
      writeFileSync(options.report, JSON.stringify(reportPayload, null, 2), "utf8");
    }
    if (options.uploadUrl && options.uploadToken && reportPayload) {
      await uploadReport(options.uploadUrl, options.uploadToken, reportPayload);
      const { emitAuditEvent } = await import("./audit-log.js");
      await emitAuditEvent("scan_upload", "report", undefined, {
        outdated_count: reportPayload.outdated?.length ?? 0,
        cwd: options.cwd,
      });
    }

    spinner.succeed(vulnerabilities ? "Scan complete" : "Scan complete, but without vulnerability results");

    if (options.json) {
      const out: Record<string, unknown> = {
        status: "ok",
        packageManager,
        outdated,
        vulnerabilities,
        ...auditJson,
      };
      if (!vulnerabilities) console.error(`Warning: vulnerabilities are unknown: ${auditUnknownReason(auditError)}`);
      if (licenses) out.licenses = licenses;
      if (excluded.length) out.excluded = excluded;
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      return;
    }

    renderHumanOutput(packageManager, outdated, vulnerabilities, licenses, auditError);
    renderExcluded(excluded);
  } catch (error) {
    spinner.fail("Scan failed");
    throw error;
  }
}

export type { VulnerabilitySummary };

async function getLicenses(cwd: string): Promise<Record<string, string>> {
  const { readFileSync, existsSync } = await import("fs");
  const path = await import("path");
  const pkgPath = path.join(cwd, "package.json");
  if (!existsSync(pkgPath)) return {};
  const raw = readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(raw) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const licenses: Record<string, string> = {};
  for (const name of Object.keys(deps)) {
    try {
      const result = await runCommand("npm", ["view", name, "license", "--json"], cwd, [0, 1]);
      const trimmed = result.stdout.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          licenses[name] = typeof parsed === "string" ? parsed : (parsed?.license ?? "unknown");
        } catch {
          licenses[name] = trimmed;
        }
      }
    } catch {
      licenses[name] = "unknown";
    }
  }
  return licenses;
}

/** Python: fetch license per direct dep from PyPI. */
async function getPythonLicenses(cwd: string): Promise<Record<string, string>> {
  const reqPath = path.join(cwd, "requirements.txt");
  const pyPath = path.join(cwd, "pyproject.toml");
  const names: string[] = [];
  if (existsSync(reqPath)) {
    const raw = readFileSync(reqPath, "utf8");
    for (const line of raw.split("\n")) {
      const m = line.match(/^([a-zA-Z0-9_-]+)/);
      if (m && !line.startsWith("#")) names.push(m[1]);
    }
  }
  if (existsSync(pyPath)) {
    const raw = readFileSync(pyPath, "utf8");
    const depMatch = raw.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
    if (depMatch) {
      for (const part of depMatch[1].split(/["']([a-zA-Z0-9_-]+)["']/)) {
        if (part && /^[a-zA-Z0-9_-]+$/.test(part)) names.push(part);
      }
    }
  }
  const seen = new Set<string>();
  const licenses: Record<string, string> = {};
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    try {
      const res = await fetchWithRetry(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        licenses[name] = "unknown";
        continue;
      }
      const data = (await res.json()) as { info?: { license?: string; classifiers?: string[] } };
      const info = data.info;
      let licenseStr = info?.license?.trim();
      if (!licenseStr && info?.classifiers?.length) {
        const licenseClassifier = info.classifiers.find((c) => c.startsWith("License ::"));
        if (licenseClassifier) licenseStr = licenseClassifier.replace(/^License :: /, "");
      }
      licenses[name] = licenseStr || "unknown";
    } catch {
      licenses[name] = "unknown";
    }
  }
  return licenses;
}

/** Package manager for a scan: workspace packages use the lockfile at the workspace root. */
function detectPackageManager(cwd: string): PackageManager {
  return resolvePackageManager(cwd).pm;
}

/**
 * Throw if cwd/package.json exists but is not valid JSON. Some npm versions (10.x) print `{}` and exit 0
 * for `npm outdated --json` on a malformed package.json, which would otherwise read as "nothing outdated".
 */
function assertPackageJsonParses(cwd: string): void {
  const pkgPath = path.join(cwd, "package.json");
  if (!existsSync(pkgPath)) return;
  try {
    JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw Object.assign(new Error(`Could not parse ${pkgPath}: ${reason}`), { code: "INVALID_PACKAGE_JSON" });
  }
}

/** Most useful error lines from a package manager's stderr (npm `npm ERR!`/`npm error`, pnpm `ERROR`). */
function summarizeStderr(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/complete log of this run/i.test(l));
  const errorLines = lines.filter((l) => /^(npm (ERR!|error)|\S*\s*ERR(OR)?\b)/i.test(l));
  const picked = (errorLines.length ? errorLines : lines)
    .slice(0, 4)
    .map((l) => l.replace(/^npm (ERR!|error)\s*/i, ""));
  return picked.join("; ") || "no error output";
}

/** npm/pnpm `--json` failures print `{"error": {code, summary, detail}}`. Not to be confused with a package named "error". */
function jsonErrorMessage(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const err = (parsed as Record<string, unknown>).error;
  if (!err || typeof err !== "object") return null;
  const e = err as Record<string, unknown>;
  if ("latest" in e || "wanted" in e || "current" in e) return null;
  const parts = [e.code, e.summary ?? e.message, e.detail].filter(
    (p): p is string => typeof p === "string" && p !== ""
  );
  return parts.length ? parts.join(": ") : JSON.stringify(err);
}

function outdatedFailure(pm: string, cwd: string, reason: string): Error {
  return Object.assign(new Error(`${pm} outdated failed in ${cwd}: ${reason}`), { code: "OUTDATED_FAILED" });
}

type OutdatedJson = {
  current: string;
  wanted: string;
  latest: string;
  type?: string;
  dependencyType?: string;
  /** npm: the package that depends on it. */
  dependent?: string;
};

/** The name npm gives a package from its location: the directory, with its scope directory if it has one. */
function npmFolderName(dir: string): string {
  const full = realpathSync(dir); // npm sees the real path of its working directory
  const scope = path.basename(path.dirname(full));
  return scope.startsWith("@") ? `${scope}/${path.basename(full)}` : path.basename(full);
}

/** Parse `npm outdated --json` / `pnpm outdated --json` output, throwing on the error shapes those tools emit. */
function parseOutdatedJson(
  pm: "npm" | "pnpm",
  cwd: string,
  result: { stdout: string; stderr: string; exitCode: number }
): Record<string, OutdatedJson> {
  const stdout = result.stdout.trim();
  if (!stdout) {
    // Both exit 1 *with JSON on stdout* when something is outdated; exit 1 with nothing on stdout is a failure.
    if (result.exitCode !== 0) throw outdatedFailure(pm, cwd, summarizeStderr(result.stderr));
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw outdatedFailure(pm, cwd, `unexpected non-JSON output: ${stdout.slice(0, 200)}`);
  }
  const jsonErr = jsonErrorMessage(parsed);
  if (jsonErr) throw outdatedFailure(pm, cwd, jsonErr);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw outdatedFailure(pm, cwd, `unexpected output: ${stdout.slice(0, 200)}`);
  }
  const entries = parsed as Record<string, OutdatedJson>;
  const isNpmError = /npm (ERR!|error)/i.test(result.stderr) || /^\s*\S*\s*ERR(OR)?\b/m.test(result.stderr);
  if (result.exitCode !== 0 && Object.keys(entries).length === 0 && isNpmError) {
    throw outdatedFailure(pm, cwd, summarizeStderr(result.stderr));
  }
  return entries;
}

/**
 * Outdated direct dependencies. In a fresh clone (no node_modules) npm and pnpm omit `current`;
 * it is filled from the lockfile (or the package.json range) so callers never see `undefined`
 * and bump kinds (major/minor/patch) are computed against the real version.
 */
export async function getOutdatedDependencies(
  packageManager: PackageManager,
  cwd: string,
  opts: { ownOnly?: boolean } = {}
): Promise<OutdatedEntry[]> {
  return normalizeOutdated(cwd, await getOutdatedDependenciesRaw(packageManager, cwd, opts.ownOnly ?? false));
}

/**
 * npm (at a workspace root) and Yarn 1 (anywhere in a workspace) list the outdated dependencies of every
 * workspace package. `ownOnly` keeps those of `cwd` itself: an upgrade must not add the others to its
 * package.json.
 */
async function getOutdatedDependenciesRaw(
  packageManager: PackageManager,
  cwd: string,
  ownOnly: boolean
): Promise<OutdatedEntry[]> {
  assertPackageJsonParses(cwd);

  if (packageManager === "npm") {
    const ws = npmWorkspaceContext(cwd);
    if (ws && !ws.installed) {
      // `npm outdated` prints {} for a workspace package until it is installed (see npm-workspace.ts):
      // compare the declared ranges with the registry; `current` comes from package-lock.json.
      return getRegistryOutdated(cwd, { label: "npm", registry: npmRegistry(cwd), skip: ws.linkedSiblings });
    }
    // npm leaves out devDependencies that are not on disk: ask for those separately, at the same time.
    const root = ws?.root ?? cwd;
    const missing = missingDevDependencies(cwd, root, ws?.linkedSiblings);
    const [main, extra] = await Promise.allSettled([
      runCommand("npm", ["outdated", "--json"], cwd, [0, 1]),
      Object.keys(missing).length ? runNpmOutdatedFor(missing, root) : null,
    ]);
    if (main.status === "rejected") throw main.reason;
    let parsed: ReturnType<typeof parseOutdatedJson>;
    try {
      parsed = parseOutdatedJson("npm", cwd, main.value);
    } catch (err) {
      // npm loads every workspace's package.json, so one broken sibling fails the whole run with
      // errors like "Exit prior to config file resolving". Name the file that needs fixing.
      const bad = ws?.invalidWorkspaces ?? [];
      if (bad.length && err instanceof Error) {
        err.message += ` (workspace package.json that npm cannot read: ${bad.map((b) => b.path).join(", ")})`;
      }
      throw err;
    }

    if (extra.status === "rejected") throw extra.reason;
    const parsedMissing = extra.value ? parseOutdatedJson("npm", cwd, extra.value) : {};

    const aliases = npmAliasKeys(cwd);
    const toEntries = (from: typeof parsed, onlyOwn: boolean): OutdatedEntry[] =>
      Object.entries(from).flatMap(([key, value]) => {
        // A list when several workspace packages depend on it. npm names a dependent after its directory.
        const rows = [value].flat();
        const own = rows.find((row) => !row.dependent || row.dependent === npmFolderName(cwd));
        const info = own ?? (onlyOwn ? undefined : rows[0]);
        if (!info) return [];
        const { current, wanted, latest, type } = info;
        return [{ name: aliases.get(key) ?? key, current, wanted, latest, type }];
      });
    const entries = toEntries(parsed, ownOnly && ws !== null).filter((e) => !ws?.linkedSiblings.has(e.name));
    const listed = new Set(entries.map((e) => e.name));
    // That lookup runs in a temporary directory with only `missing` in it, so every row is this package's.
    for (const e of toEntries(parsedMissing, false)) {
      if (e.name in missing && !listed.has(e.name)) entries.push({ ...e, type: "devDependencies" });
    }
    return entries;
  }

  if (packageManager === "yarn") {
    // Yarn 2+ has no `outdated` command: compare declared ranges with the registry instead.
    if (isYarnBerry(cwd)) return getYarnBerryOutdated(cwd);
    // yarn outdated --json outputs NDJSON with type: "table"
    const result = await runCommand("yarn", ["outdated", "--json"], cwd, [0, 1]);
    const stdout = result.stdout.trim();
    if (!stdout) {
      if (result.exitCode !== 0) throw outdatedFailure("yarn", cwd, summarizeStderr(result.stderr));
      return [];
    }

    const entries: OutdatedEntry[] = [];
    const errors: string[] = [];
    let sawTable = false;
    for (const line of stdout.split("\n")) {
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          data?: string | { head?: string[]; body?: string[][] };
        };
        if (obj.type === "error") {
          // e.g. {"type":"error","data":"SyntaxError: .../package.json: Expected property name ...\n    at ..."}
          const msg = typeof obj.data === "string" ? obj.data.split("\n")[0] : JSON.stringify(obj.data);
          errors.push(msg);
          continue;
        }
        if (obj.type === "table" && typeof obj.data === "object" && obj.data?.body) {
          sawTable = true;
          // [name, current, wanted, latest, type, url], with a "Workspace" column before the type in a workspace
          const workspaceAt = obj.data.head?.indexOf("Workspace") ?? -1;
          for (const row of obj.data.body) {
            const workspace = workspaceAt < 0 ? undefined : row.splice(workspaceAt, 1)[0];
            if (ownOnly && workspace !== undefined && workspace !== packageName(cwd)) continue;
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
    if (!sawTable && errors.length) throw outdatedFailure("yarn", cwd, errors.join("; "));
    // yarn exits 1 only when it printed an outdated table; exit 1 without one is a failure.
    if (!sawTable && result.exitCode !== 0) throw outdatedFailure("yarn", cwd, summarizeStderr(result.stderr));
    return entries;
  }

  if (packageManager === "pnpm") {
    // pnpm outdated --json returns an object keyed by package name
    const result = await runCommand("pnpm", ["outdated", "--json"], cwd, [0, 1]);
    const parsed = parseOutdatedJson("pnpm", cwd, result);

    return Object.entries(parsed).map(([name, info]) => ({
      name,
      current: info.current,
      wanted: info.wanted,
      latest: info.latest,
      type: info.dependencyType,
    }));
  }

  if (packageManager === "bun") {
    // `bun outdated` has no --json flag: parse its table (throws OUTDATED_FAILED on errors).
    return getBunOutdated(cwd);
  }

  return [];
}

/**
 * Aggregate vulnerability counts for notifications. Counts are null, with the reason in `auditError`,
 * when the audit did not finish: a notification must not turn that into "no known vulnerabilities".
 */
export async function getVulnerabilitySummaryForDirectory(
  cwd: string,
  pm: PackageManager
): Promise<{ vulnerabilityCount: number | null; criticalCount: number | null; auditError?: AuditFailure }> {
  const { vulnerabilities, auditError } = await tryAuditDependencies(pm, cwd);
  const totals = summarizeVulnerabilityCounts(vulnerabilities);
  return totals ?? { vulnerabilityCount: null, criticalCount: null, auditError };
}

function renderExcluded(excluded: ExcludedPackage[]): void {
  if (excluded.length) process.stdout.write(chalk.gray(`\n${formatExcluded(excluded)}\n`));
}

function renderHumanOutput(
  packageManager: string,
  outdated: OutdatedEntry[],
  vulnerabilities: VulnerabilitySummary | null,
  licenses?: Record<string, string>,
  auditError?: AuditFailure,
  cargoAudit?: CargoAuditReport | null
): void {
  process.stdout.write(chalk.bold(`Package manager: ${packageManager}\n`));
  process.stdout.write("\n");
  if (outdated.length === 0) {
    process.stdout.write(chalk.green("No outdated dependencies found.\n"));
  } else {
    process.stdout.write(chalk.yellow("Outdated dependencies:\n"));
    for (const entry of outdated) {
      process.stdout.write(`- ${entry.name}: ${formatCurrent(entry)} -> ${entry.wanted} (latest ${entry.latest})\n`);
    }
  }

  if (licenses && Object.keys(licenses).length > 0) {
    process.stdout.write(chalk.bold("\nLicenses (direct deps):\n"));
    for (const [name, license] of Object.entries(licenses)) {
      process.stdout.write(`- ${name}: ${license}\n`);
    }
  }

  process.stdout.write("\n");
  if (auditError) {
    process.stdout.write(chalk.yellow(`Vulnerabilities: unknown (${auditUnknownReason(auditError)})\n`));
    process.stdout.write(chalk.yellow("This is not a clean result: no vulnerability check was completed.\n"));
    return;
  }
  if (cargoAudit) {
    const n = cargoAudit.vulnerabilities.length;
    process.stdout.write((n ? chalk.red : chalk.green)(`Vulnerabilities: ${n || "none"} (cargo audit)\n`));
    return;
  }
  if (!vulnerabilities) {
    process.stdout.write(chalk.gray("No vulnerability data available.\n"));
    return;
  }

  const countLines = Object.entries(vulnerabilities.counts).map(([severity, count]) => `${severity}: ${count}`);
  process.stdout.write(chalk.red(`Vulnerabilities: ${countLines.join(", ") || "none"}\n`));
  if (vulnerabilities.items.length === 0) {
    process.stdout.write(chalk.green("No vulnerability details found.\n"));
    return;
  }

  for (const item of vulnerabilities.items) {
    process.stdout.write(`- ${item.name} (${item.severity})\n`);
  }
}

/** Render diamond dependency conflict warnings. */
function renderDiamondConflicts(
  conflicts: Array<{
    package: string;
    pinnedAt: string;
    latestAvailable: string;
    blockedBy: string[];
    explanation: string;
  }>
): void {
  process.stdout.write(chalk.bold.yellow("\n⬡ Diamond Dependency Conflicts:\n"));
  for (const c of conflicts) {
    process.stdout.write(
      `  ${chalk.yellow("⚠")} ${chalk.bold(c.package)} pinned at ${c.pinnedAt} (latest: ${c.latestAvailable})\n`
    );
    if (c.blockedBy.length > 0) {
      process.stdout.write(`    Blocked by: ${c.blockedBy.join(", ")}\n`);
    }
    process.stdout.write(`    ${chalk.gray(c.explanation)}\n`);
  }
  process.stdout.write("\n");
}

/** Render Rust/Cargo security advisories. */
function renderCargoAudit(audit: CargoAuditReport): void {
  if (audit.vulnerabilities.length === 0 && audit.warnings.length === 0) return;
  process.stdout.write(chalk.bold.red("\n🦀 Cargo Audit (RustSec):\n"));
  for (const v of audit.vulnerabilities) {
    const sev = v.severity ?? "unknown";
    const sevColor = sev === "critical" ? chalk.bgRed : sev === "high" ? chalk.red : chalk.yellow;
    process.stdout.write(`  ${sevColor(sev.toUpperCase())} ${chalk.bold(v.package)} ${v.version} - ${v.title}\n`);
    if (v.url) process.stdout.write(`    ${chalk.gray(v.url)}\n`);
  }
  for (const w of audit.warnings) {
    process.stdout.write(`  ${chalk.yellow("WARN")} ${chalk.bold(w.package)} - ${w.title} (${w.kind})\n`);
  }
  process.stdout.write("\n");
}
