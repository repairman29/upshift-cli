import chalk from "chalk";
import ora from "ora";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { runCommand } from "./exec.js";
import { getBunOutdated, resolvePackageManager, type PackageManager } from "./package-manager.js";
import { normalizeOutdated, formatCurrent, type CurrentSource } from "./locked-versions.js";
import { formatExcluded, partitionExcluded, resolveExcludePatterns, type ExcludedPackage } from "./exclude.js";
import { summarizeVulnerabilityCounts } from "./health-score.js";
import { fetchWithRetry, fetchWithTimeout } from "./http.js";
import { getRegistryOutdated, getYarnBerryOutdated, isYarnBerry, npmRegistry } from "./yarn-berry.js";
import { npmWorkspaceContext } from "./npm-workspace.js";
import {
  detectEcosystem,
  getPythonOutdated,
  getRubyOutdated,
  getGoOutdated,
  getCargoOutdated,
  getCargoAudit,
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
  vulnerabilities: VulnerabilitySummary | null;
};

/**
 * Raw scan data that throws when the outdated check fails, so callers can't mistake a failed scan
 * for "everything is current" (debt and pr-description used to). Node only.
 */
export async function runScanData(cwd: string, opts: { vulnerabilities?: boolean } = {}): Promise<ScanData> {
  const packageManager = detectPackageManager(cwd);
  const outdated = await getOutdatedDependencies(packageManager, cwd);
  // Vulnerability data is optional here: an audit failure means "unavailable" (null), not a failed scan.
  const vulnerabilities =
    opts.vulnerabilities === false ? null : await getVulnerabilities(packageManager, cwd).catch(() => null);
  return { packageManager, outdated, vulnerabilities };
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
      let cargoAudit: Awaited<ReturnType<typeof getCargoAudit>> | undefined;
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
        [outdated, cargoAudit] = await Promise.all([getCargoOutdated(options.cwd), getCargoAudit(options.cwd)]);
        label = "rust (cargo)";
      } else {
        outdated = await getGoOutdated(options.cwd);
        label = "go";
      }
      const filtered = partitionExcluded(outdated, excludePatterns);
      outdated = filtered.kept;
      const excluded = filtered.excluded;
      spinner.succeed("Scan complete");
      const reportPayload = options.report
        ? {
            status: "ok",
            ecosystem: label,
            outdated,
            licenses: licenses ?? undefined,
            diamondConflicts: diamonds?.length ? diamonds : undefined,
            cargoAudit: cargoAudit ?? undefined,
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
        if (cargoAudit) out.cargoAudit = cargoAudit;
        if (excluded.length) out.excluded = excluded;
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
        return;
      }
      renderHumanOutput(label, outdated, null, licenses);
      renderExcluded(excluded);
      if (diamonds?.length) renderDiamondConflicts(diamonds);
      if (cargoAudit?.vulnerabilities.length) renderCargoAudit(cargoAudit);
      return;
    }

    const packageManager = detectPackageManager(options.cwd);
    const { kept: outdated, excluded } = partitionExcluded(
      await getOutdatedDependencies(packageManager, options.cwd),
      excludePatterns
    );
    const vulnerabilities = await getVulnerabilities(packageManager, options.cwd);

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

    spinner.succeed("Scan complete");

    if (options.json) {
      const out: Record<string, unknown> = {
        status: "ok",
        packageManager,
        outdated,
        vulnerabilities,
      };
      if (licenses) out.licenses = licenses;
      if (excluded.length) out.excluded = excluded;
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      return;
    }

    renderHumanOutput(packageManager, outdated, vulnerabilities, licenses);
    renderExcluded(excluded);
  } catch (error) {
    spinner.fail("Scan failed");
    throw error;
  }
}

export type VulnerabilitySummary = {
  counts: Record<string, number>;
  items: Array<{
    name: string;
    severity: string;
    range?: string;
    fixAvailable?: boolean | { name: string; version: string; isSemVerMajor?: boolean };
    via?: Array<string | { name: string; title?: string }>;
  }>;
};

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

/** Parse `npm outdated --json` / `pnpm outdated --json` output, throwing on the error shapes those tools emit. */
function parseOutdatedJson(
  pm: "npm" | "pnpm",
  cwd: string,
  result: { stdout: string; stderr: string; exitCode: number }
): Record<string, { current: string; wanted: string; latest: string; type?: string; dependencyType?: string }> {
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
  const entries = parsed as Record<
    string,
    { current: string; wanted: string; latest: string; type?: string; dependencyType?: string }
  >;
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
export async function getOutdatedDependencies(packageManager: PackageManager, cwd: string): Promise<OutdatedEntry[]> {
  return normalizeOutdated(cwd, await getOutdatedDependenciesRaw(packageManager, cwd));
}

async function getOutdatedDependenciesRaw(packageManager: PackageManager, cwd: string): Promise<OutdatedEntry[]> {
  assertPackageJsonParses(cwd);

  if (packageManager === "npm") {
    const ws = npmWorkspaceContext(cwd);
    if (ws && !ws.installed) {
      // `npm outdated` prints {} for a workspace package until it is installed (see npm-workspace.ts):
      // compare the declared ranges with the registry; `current` comes from package-lock.json.
      return getRegistryOutdated(cwd, { label: "npm", registry: npmRegistry(cwd), skip: ws.linkedSiblings });
    }
    const result = await runCommand("npm", ["outdated", "--json"], cwd, [0, 1]);
    let parsed: ReturnType<typeof parseOutdatedJson>;
    try {
      parsed = parseOutdatedJson("npm", cwd, result);
    } catch (err) {
      // npm loads every workspace's package.json, so one broken sibling fails the whole run with
      // errors like "Exit prior to config file resolving". Name the file that needs fixing.
      const bad = ws?.invalidWorkspaces ?? [];
      if (bad.length && err instanceof Error) {
        err.message += ` (workspace package.json that npm cannot read: ${bad.map((b) => b.path).join(", ")})`;
      }
      throw err;
    }

    return Object.entries(parsed)
      .filter(([name]) => !ws?.linkedSiblings.has(name))
      .map(([name, info]) => ({
        name,
        current: info.current,
        wanted: info.wanted,
        latest: info.latest,
        type: info.type,
      }));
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
          data?: string | { body?: Array<[string, string, string, string, string, string]> };
        };
        if (obj.type === "error") {
          // e.g. {"type":"error","data":"SyntaxError: .../package.json: Expected property name ...\n    at ..."}
          const msg = typeof obj.data === "string" ? obj.data.split("\n")[0] : JSON.stringify(obj.data);
          errors.push(msg);
          continue;
        }
        if (obj.type === "table" && typeof obj.data === "object" && obj.data?.body) {
          sawTable = true;
          for (const row of obj.data.body) {
            // [name, current, wanted, latest, type, url]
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

async function getVulnerabilities(packageManager: PackageManager, cwd: string): Promise<VulnerabilitySummary | null> {
  if (packageManager === "npm") {
    const result = await runCommand("npm", ["audit", "--json"], cwd, [0, 1, 2]);
    const stdout = result.stdout.trim();
    if (!stdout) return null;

    const parsed = JSON.parse(stdout) as {
      metadata?: { vulnerabilities?: Record<string, number> };
      vulnerabilities?: Record<
        string,
        {
          name: string;
          severity: string;
          range?: string;
          fixAvailable?: boolean | { name: string; version: string; isSemVerMajor?: boolean };
          via?: Array<string | { name: string; title?: string }>;
        }
      >;
    };

    const counts = parsed.metadata?.vulnerabilities ?? {};
    const items = Object.values(parsed.vulnerabilities ?? {}).map((item) => ({
      name: item.name,
      severity: item.severity,
      range: item.range,
      fixAvailable: item.fixAvailable,
      via: item.via,
    }));

    return { counts, items };
  }

  if (packageManager === "yarn") {
    // Yarn 2+ replaced `yarn audit` with `yarn npm audit` (different output): report "unavailable"
    // rather than parsing nothing into a false zero.
    if (isYarnBerry(cwd)) return null;
    // yarn audit --json outputs NDJSON with advisories
    const result = await runCommand("yarn", ["audit", "--json"], cwd, [0, 1, 2, 4, 8, 16]);
    const stdout = result.stdout.trim();
    if (!stdout) return null;

    const counts: Record<string, number> = {};
    const items: VulnerabilitySummary["items"] = [];

    for (const line of stdout.split("\n")) {
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          data?: {
            advisory?: {
              module_name?: string;
              severity?: string;
              vulnerable_versions?: string;
              title?: string;
            };
            vulnerabilities?: { info?: number; low?: number; moderate?: number; high?: number; critical?: number };
          };
        };
        if (obj.type === "auditAdvisory" && obj.data?.advisory) {
          const adv = obj.data.advisory;
          items.push({
            name: adv.module_name ?? "unknown",
            severity: adv.severity ?? "unknown",
            range: adv.vulnerable_versions,
            via: adv.title ? [adv.title] : undefined,
          });
        }
        if (obj.type === "auditSummary" && obj.data?.vulnerabilities) {
          const v = obj.data.vulnerabilities;
          if (v.info) counts["info"] = v.info;
          if (v.low) counts["low"] = v.low;
          if (v.moderate) counts["moderate"] = v.moderate;
          if (v.high) counts["high"] = v.high;
          if (v.critical) counts["critical"] = v.critical;
        }
      } catch {
        // skip malformed lines
      }
    }

    return { counts, items };
  }

  if (packageManager === "pnpm") {
    // pnpm audit --json
    const result = await runCommand("pnpm", ["audit", "--json"], cwd, [0, 1, 2]);
    const stdout = result.stdout.trim();
    if (!stdout) return null;

    try {
      const parsed = JSON.parse(stdout) as {
        metadata?: { vulnerabilities?: Record<string, number> };
        advisories?: Record<
          string,
          {
            module_name?: string;
            severity?: string;
            vulnerable_versions?: string;
            title?: string;
          }
        >;
      };

      const counts = parsed.metadata?.vulnerabilities ?? {};
      const items = Object.values(parsed.advisories ?? {}).map((adv) => ({
        name: adv.module_name ?? "unknown",
        severity: adv.severity ?? "unknown",
        range: adv.vulnerable_versions,
        via: adv.title ? [adv.title] : undefined,
      }));

      return { counts, items };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Aggregate vulnerability counts for notifications (npm, yarn, pnpm audit).
 */
export async function getVulnerabilitySummaryForDirectory(
  cwd: string,
  pm: PackageManager
): Promise<{ vulnerabilityCount: number; criticalCount: number }> {
  try {
    const summary = await getVulnerabilities(pm, cwd);
    return summarizeVulnerabilityCounts(summary);
  } catch {
    return { vulnerabilityCount: 0, criticalCount: 0 };
  }
}

function renderExcluded(excluded: ExcludedPackage[]): void {
  if (excluded.length) process.stdout.write(chalk.gray(`\n${formatExcluded(excluded)}\n`));
}

function renderHumanOutput(
  packageManager: string,
  outdated: OutdatedEntry[],
  vulnerabilities: VulnerabilitySummary | null,
  licenses?: Record<string, string>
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
function renderCargoAudit(audit: {
  vulnerabilities: Array<{
    id: string;
    package: string;
    version: string;
    title: string;
    severity?: string;
    url?: string;
  }>;
  warnings: Array<{ id: string; package: string; kind: string; title: string }>;
}): void {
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
