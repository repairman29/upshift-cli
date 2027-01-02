import { isMajorBump } from "./version-bump-kind.js";
import type { AuditStatus } from "./vulnerability-audit.js";

/** Minimal shape of a vulnerability summary (matches `VulnerabilitySummary` in scan.ts). */
export type VulnerabilityCountsInput = {
  counts: Record<string, number | undefined>;
  items: Array<{ severity: string }>;
} | null;

export type VulnerabilityTotals = { vulnerabilityCount: number; criticalCount: number };

const SEVERITY_KEYS = ["info", "low", "moderate", "high", "critical"] as const;

/**
 * Collapse a package-manager audit summary into totals.
 *
 * npm and pnpm report `metadata.vulnerabilities` with a `total` key alongside the
 * per-severity counts; yarn reports only per-severity counts. Only the severity
 * keys (`info`, `low`, `moderate`, `high`, `critical`) are summed: summing every
 * value (the old behaviour) double-counted npm's `total`, and `total` itself is
 * never trusted over the buckets. Non-numeric, non-finite and negative values
 * count as 0; fractional values are floored.
 *
 * No summary (`null`) means the audit did not finish, so the totals are `null` too: unknown, not zero.
 *
 * Shared by notifications (`getVulnerabilitySummaryForDirectory`), `radar`,
 * `workspaces` and `badge`.
 */
export function summarizeVulnerabilityCounts(
  summary: VulnerabilityCountsInput | undefined
): VulnerabilityTotals | null {
  if (!summary) return null;
  const c = summary.counts ?? {};
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

  let vulnerabilityCount = SEVERITY_KEYS.reduce((sum, key) => sum + num(c[key]), 0);
  let criticalCount = num(c.critical);

  // Some package managers return advisories but no aggregate counts.
  const items = summary.items ?? [];
  if (vulnerabilityCount === 0 && items.length > 0) {
    vulnerabilityCount = items.length;
    criticalCount = items.filter((i) => i.severity === "critical").length;
  }

  return { vulnerabilityCount, criticalCount: Math.min(criticalCount, vulnerabilityCount) };
}

export type HealthGrade = "A" | "B" | "C" | "D" | "F";

interface HealthScoreBase {
  outdatedCount: number;
  majorOutdated: number; // packages with major version gap
  details: string[];
  auditStatus: AuditStatus;
}

export interface KnownHealthScore extends HealthScoreBase {
  score: number; // 0-100
  grade: HealthGrade;
  vulnCount: number;
  criticalCount: number;
  auditStatus: "ok";
}

/** The audit did not finish. Vulnerabilities can cost up to 60 points, so any grade would be a guess. */
export interface UnknownHealthScore extends HealthScoreBase {
  score: null;
  grade: "unknown";
  vulnCount: null;
  criticalCount: null;
  auditStatus: "unknown";
}

export type HealthScore = KnownHealthScore | UnknownHealthScore;

export function gradeFor(score: number): HealthGrade {
  return score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
}

/**
 * Dependency health score shared by `radar`, `badge` and `workspaces --score`.
 * `vulns: null` means the audit did not finish; the result then has no score and no grade.
 */
export function computeHealthScore(
  outdated: Array<{ current: string; latest: string }>,
  vulns: VulnerabilityTotals | null
): HealthScore {
  let score = 100;
  const details: string[] = [];

  const vulnCount = vulns?.vulnerabilityCount ?? 0;
  const criticalCount = Math.min(vulns?.criticalCount ?? 0, vulnCount);
  const outdatedCount = outdated.length;

  let majorOutdated = 0;
  for (const pkg of outdated) {
    if (isMajorBump(pkg.current, pkg.latest)) majorOutdated++;
  }

  if (criticalCount > 0) {
    const deduct = Math.min(40, criticalCount * 15);
    score -= deduct;
    details.push(`-${deduct} pts: ${criticalCount} critical vulnerabilit${criticalCount !== 1 ? "ies" : "y"}`);
  }
  if (vulnCount > criticalCount) {
    const nonCritical = vulnCount - criticalCount;
    const deduct = Math.min(20, nonCritical * 5);
    score -= deduct;
    details.push(`-${deduct} pts: ${nonCritical} non-critical vulnerabilit${nonCritical !== 1 ? "ies" : "y"}`);
  }
  if (majorOutdated > 0) {
    const deduct = Math.min(20, majorOutdated * 4);
    score -= deduct;
    details.push(`-${deduct} pts: ${majorOutdated} package${majorOutdated !== 1 ? "s" : ""} behind a major version`);
  }
  if (outdatedCount > majorOutdated) {
    const minorOutdated = outdatedCount - majorOutdated;
    const deduct = Math.min(10, Math.floor(minorOutdated * 0.5));
    if (deduct > 0) {
      score -= deduct;
      details.push(`-${deduct} pts: ${minorOutdated} package${minorOutdated !== 1 ? "s" : ""} on minor/patch updates`);
    }
  }

  const shared = { outdatedCount, majorOutdated, details };
  if (!vulns) {
    return { score: null, grade: "unknown", vulnCount: null, criticalCount: null, ...shared, auditStatus: "unknown" };
  }
  score = Math.max(0, Math.round(score));
  return { score, grade: gradeFor(score), vulnCount, criticalCount, ...shared, auditStatus: "ok" };
}
