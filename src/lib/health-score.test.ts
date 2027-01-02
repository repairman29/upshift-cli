import { describe, it, expect } from "vitest";
import { computeHealthScore, gradeFor, summarizeVulnerabilityCounts } from "./health-score.js";

describe("summarizeVulnerabilityCounts", () => {
  it("uses npm/pnpm `total` instead of double-counting it with the severities", () => {
    expect(
      summarizeVulnerabilityCounts({
        counts: { info: 0, low: 1, moderate: 2, high: 0, critical: 1, total: 4 },
        items: [],
      })
    ).toEqual({ vulnerabilityCount: 4, criticalCount: 1 });
  });

  it("sums only severity keys and never trusts `total` over the buckets", () => {
    // 1 high + 1 critical: summing Object.values() would report 4.
    expect(summarizeVulnerabilityCounts({ counts: { high: 1, critical: 1, total: 2 }, items: [] })).toEqual({
      vulnerabilityCount: 2,
      criticalCount: 1,
    });
    // A stray/inconsistent total (or any unknown key) is ignored.
    expect(summarizeVulnerabilityCounts({ counts: { low: 1, total: 99, unknown: 7 }, items: [] })).toEqual({
      vulnerabilityCount: 1,
      criticalCount: 0,
    });
  });

  it("floors fractional counts and ignores Infinity", () => {
    expect(
      summarizeVulnerabilityCounts({ counts: { low: 2.7, high: Number.POSITIVE_INFINITY, critical: 1.2 }, items: [] })
    ).toEqual({ vulnerabilityCount: 3, criticalCount: 1 });
  });

  it("sums severities when there is no total (yarn)", () => {
    expect(summarizeVulnerabilityCounts({ counts: { low: 2, critical: 3 }, items: [] })).toEqual({
      vulnerabilityCount: 5,
      criticalCount: 3,
    });
  });

  it("falls back to advisory items when counts are empty", () => {
    expect(
      summarizeVulnerabilityCounts({
        counts: {},
        items: [{ severity: "critical" }, { severity: "low" }],
      })
    ).toEqual({ vulnerabilityCount: 2, criticalCount: 1 });
  });

  it("handles null and junk values", () => {
    expect(summarizeVulnerabilityCounts(null)).toBeNull(); // no audit result: unknown, not zero
    expect(
      summarizeVulnerabilityCounts({
        counts: { low: -1, high: Number.NaN, critical: "2" as unknown as number },
        items: [],
      })
    ).toEqual({ vulnerabilityCount: 0, criticalCount: 0 });
  });
});

describe("computeHealthScore", () => {
  const clean = { vulnerabilityCount: 0, criticalCount: 0 };

  it("scores a clean project 100/A", () => {
    expect(computeHealthScore([], clean)).toEqual({
      score: 100,
      grade: "A",
      outdatedCount: 0,
      vulnCount: 0,
      criticalCount: 0,
      majorOutdated: 0,
      details: [],
      auditStatus: "ok",
    });
  });

  it("gives no score and no grade when the audit result is missing (regression: it was 100/A)", () => {
    expect(computeHealthScore([{ current: "1.0.0", latest: "2.0.0" }], null)).toEqual({
      score: null,
      grade: "unknown",
      outdatedCount: 1,
      vulnCount: null,
      criticalCount: null,
      majorOutdated: 1,
      details: ["-4 pts: 1 package behind a major version"],
      auditStatus: "unknown",
    });
  });

  it("deducts for vulnerabilities (regression: vulns used to be ignored) with correct plurals", () => {
    const r = computeHealthScore([], { vulnerabilityCount: 3, criticalCount: 1 });
    expect(r.score).toBe(100 - 15 - 10);
    expect(r.details).toEqual(["-15 pts: 1 critical vulnerability", "-10 pts: 2 non-critical vulnerabilities"]);
  });

  it("caps each deduction and never goes below 0", () => {
    const outdated = Array.from({ length: 50 }, () => ({ current: "1.0.0", latest: "2.0.0" }));
    const r = computeHealthScore(outdated, { vulnerabilityCount: 100, criticalCount: 10 });
    expect(r.score).toBe(100 - 40 - 20 - 20);
    expect(r.majorOutdated).toBe(50);
    expect(r.grade).toBe("F");
  });

  it("clamps criticalCount to vulnCount", () => {
    expect(computeHealthScore([], { vulnerabilityCount: 1, criticalCount: 5 }).criticalCount).toBe(1);
  });

  it("does not treat unparseable versions as major gaps", () => {
    const r = computeHealthScore([{ current: "git", latest: "2.0.0" }], clean);
    expect(r.majorOutdated).toBe(0);
    expect(r.score).toBe(100);
  });

  it("grades at the documented boundaries", () => {
    expect([90, 89, 75, 74, 60, 59, 40, 39].map(gradeFor)).toEqual(["A", "B", "B", "C", "C", "D", "D", "F"]);
  });
});
