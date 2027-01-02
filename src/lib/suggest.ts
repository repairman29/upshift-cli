/**
 * Proactive upgrade suggestions: low risk, high value.
 * Telemetry and remote confidence lookups are off by default; confidence is only
 * queried when UPSHIFT_API_URL is configured and telemetry is explicitly opted in.
 */

import chalk from "chalk";
import { fetchWithTimeout } from "./http.js";
import { runScanForSuggest } from "./scan.js";
import { assessRisk, type AuditMemo } from "./explain.js";
import { formatExcluded, partitionExcluded, resolveExcludePatterns } from "./exclude.js";
import { auditMemoFromScan, auditStatusJson, auditUnknownReason } from "./vulnerability-audit.js";
import { isTelemetryEnabled } from "./telemetry.js";
import { getUpgradeType, isDowngrade } from "./version-bump-kind.js";

interface ConfidenceData {
  confidence: number | null;
  grade: "high" | "medium" | "low" | null;
  totalSignals: number;
}

export async function fetchConfidence(
  packageName: string,
  fromVersion: string,
  toVersion: string,
  cwd: string = process.cwd()
): Promise<ConfidenceData | null> {
  const apiBase = process.env.UPSHIFT_API_URL?.trim();
  if (!apiBase || !isTelemetryEnabled(process.env, cwd, packageName)) {
    return null;
  }
  try {
    const url = `${apiBase.replace(/\/+$/, "")}/api/confidence?package=${encodeURIComponent(packageName)}&from=${encodeURIComponent(fromVersion)}&to=${encodeURIComponent(toVersion)}`;
    const res = await fetchWithTimeout(url, {}, 3000);
    if (!res.ok) return null;
    return (await res.json()) as ConfidenceData;
  } catch {
    return null;
  }
}

export type SuggestOptions = {
  cwd: string;
  json: boolean;
  limit?: number;
  /** Package names / globs to leave out (from --exclude); the config's `exclude`/`ignore` are added. */
  exclude?: string[];
};

export type Suggestion = {
  name: string;
  current: string;
  latest: string;
  upgradeType: "major" | "minor" | "patch";
  risk: "low" | "medium" | "high";
  reason: string;
};

/** Risk is assessed (network + audit per package) for this many candidates, or `limit` if higher. */
const MIN_ASSESSED = 15;

const BUMP_ORDER = { patch: 0, minor: 1, major: 2 } as const;

/**
 * Order candidates before the assessment cap: patch, then minor, then major, keeping scan order
 * within each. Otherwise a safe patch late in the scan is dropped without being looked at.
 */
export function preRankCandidates<T extends { upgradeType: Suggestion["upgradeType"] }>(candidates: T[]): T[] {
  return [...candidates].sort((a, b) => BUMP_ORDER[a.upgradeType] - BUMP_ORDER[b.upgradeType]);
}

/** Final order: prefer low risk + patch/minor, then by name. */
export function rankSuggestions<T extends Pick<Suggestion, "name" | "risk" | "upgradeType">>(suggestions: T[]): T[] {
  const score = (s: T) =>
    (s.risk === "low" ? 3 : s.risk === "medium" ? 2 : 0) +
    (s.upgradeType === "patch" ? 2 : s.upgradeType === "minor" ? 1 : 0);
  return [...suggestions].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
}

export async function runSuggest(options: SuggestOptions): Promise<void> {
  const limit = options.limit ?? 5;

  const scanResult = await runScanForSuggest(options.cwd);
  if (!scanResult) {
    // A failed scan must not masquerade as "you're up to date" (exit 0) - that hides real errors in CI.
    throw new Error(
      `Could not scan dependencies in ${options.cwd}. Check that package.json is valid and run \`upshift scan\` for details.`
    );
  }
  const { kept: outdated, excluded } = partitionExcluded(
    scanResult.outdated,
    resolveExcludePatterns(options.cwd, "suggest", options.exclude ?? [])
  );
  const excludedJson = excluded.length ? { excluded } : {};
  if (outdated.length === 0) {
    if (options.json) {
      const message = excluded.length ? "All outdated packages are excluded" : "No outdated packages";
      process.stdout.write(JSON.stringify({ suggestions: [], message, ...excludedJson }, null, 2) + "\n");
    } else if (excluded.length) {
      process.stdout.write("Nothing to suggest: every outdated dependency is excluded.\n");
      process.stdout.write(chalk.gray(`${formatExcluded(excluded)}\n`));
    } else {
      process.stdout.write(chalk.green("No outdated dependencies. You're up to date.\n"));
    }
    return;
  }

  const upgrades = outdated
    // Without node_modules `current` can be empty; fall back to the in-range `wanted`, like `plan`.
    .map(({ name, current, wanted, latest }) => ({ name, current: current || wanted, latest }))
    .filter((entry) => !isDowngrade(entry.current, entry.latest));
  if (upgrades.length === 0) {
    const message = "No newer versions to suggest";
    if (options.json) {
      process.stdout.write(JSON.stringify({ suggestions: [], message, ...excludedJson }, null, 2) + "\n");
    } else {
      process.stdout.write(`${message}: installed versions are ahead of the registry's \`latest\`.\n`);
      if (excluded.length) process.stdout.write(chalk.gray(`${formatExcluded(excluded)}\n`));
    }
    return;
  }

  const candidates = preRankCandidates(
    upgrades.map((entry) => ({ ...entry, upgradeType: getUpgradeType(entry.current, entry.latest) }))
  ).slice(0, Math.max(MIN_ASSESSED, limit));

  const auditCache: AuditMemo = auditMemoFromScan(options.cwd, scanResult);
  const assessed: Suggestion[] = [];
  for (const entry of candidates) {
    const { upgradeType } = entry;
    const risk = await assessRisk(options.cwd, entry.name, entry.current, entry.latest, { auditCache });
    let reason = "";
    if (risk.level === "low" && (upgradeType === "patch" || upgradeType === "minor")) {
      reason = scanResult.auditError
        ? "Low risk, but vulnerabilities in the current version are unknown"
        : "Low risk, safe to upgrade";
    } else if (risk.level === "medium" && upgradeType === "minor") {
      reason = "Minor bump, moderate risk - review changelog";
    } else if (risk.level === "high") {
      reason = risk.reasons[0] ?? "Higher risk - run `upshift explain " + entry.name + " --ai`";
    } else {
      reason = risk.reasons[0] ?? "Review before upgrading";
    }

    assessed.push({
      name: entry.name,
      current: entry.current,
      latest: entry.latest,
      upgradeType,
      risk: risk.level,
      reason,
    });
  }

  const top = rankSuggestions(assessed).slice(0, limit);

  if (options.json) {
    process.stdout.write(
      JSON.stringify(
        {
          packageManager: scanResult.packageManager,
          suggestions: top,
          ...excludedJson,
          ...(scanResult.auditError ? auditStatusJson(scanResult) : {}),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  // Enrich top suggestions with confidence data only when opted in + UPSHIFT_API_URL is set.
  const enriched = await Promise.all(
    top.map(async (s) => {
      const conf = await fetchConfidence(s.name, s.current, s.latest, options.cwd);
      return { ...s, confidence: conf };
    })
  );

  const heading = top.every((s) => s.risk === "low")
    ? "Recommended upgrades (low risk, high value):"
    : "Suggested upgrades (safest first; check the risk of each):";
  process.stdout.write(chalk.bold(`${heading}\n\n`));
  for (const s of enriched) {
    const riskColor = s.risk === "low" ? chalk.green : s.risk === "medium" ? chalk.yellow : chalk.red;
    process.stdout.write(
      `  ${chalk.cyan(s.name)} ${s.current} -> ${s.latest} ${riskColor(`(${s.risk})`)} - ${s.reason}\n`
    );
    if (s.confidence?.confidence !== null && s.confidence?.confidence !== undefined) {
      const gradeLabel = s.confidence.grade ? ` (${s.confidence.grade})` : "";
      process.stdout.write(
        chalk.gray(
          `  Community confidence: ${s.confidence.confidence}% (${s.confidence.totalSignals} upgrades)${gradeLabel}\n`
        )
      );
    }
  }
  if (scanResult.auditError) {
    process.stdout.write(
      chalk.yellow(
        `\nVulnerabilities are unknown, so they are not part of these risks: ${auditUnknownReason(scanResult.auditError)}\n`
      )
    );
  }
  if (excluded.length) process.stdout.write(chalk.gray(`\n${formatExcluded(excluded)}\n`));
  process.stdout.write(
    chalk.gray("\nRun `upshift explain <package> --ai` for details, or `upshift upgrade <package>` to apply.\n")
  );
}
