import { describe, it, expect } from "vitest";
import {
  badgeVulnCounts,
  buildBadge,
  computeBadgeScore,
  escapeHtmlAttr,
  escapeMarkdownAlt,
  shieldsEscape,
} from "./badge.js";

describe("shieldsEscape", () => {
  it("doubles dashes and underscores so shields does not split or space them", () => {
    expect(shieldsEscape("dev-deps")).toBe("dev--deps");
    expect(shieldsEscape("my_deps")).toBe("my__deps");
  });

  it("percent-encodes after escaping", () => {
    expect(shieldsEscape("95/100 A")).toBe("95%2F100%20A");
    expect(shieldsEscape("a?b#c")).toBe("a%3Fb%23c");
  });
});

describe("buildBadge", () => {
  const base = { score: 95, grade: "A", color: "brightgreen", style: "flat" };

  it("produces exactly three dash-separated segments for a dashed label", () => {
    const { url } = buildBadge({ ...base, label: "dev-deps" });
    const path = new URL(url).pathname.replace("/badge/", "");
    // Split on single dashes only (not doubled ones).
    const segments = path.split(/(?<!-)-(?!-)/);
    expect(segments).toEqual(["dev--deps", "95%2F100%20A", "brightgreen"]);
  });

  it("escapes the label in Markdown alt text and HTML attributes", () => {
    const { markdown, html } = buildBadge({ ...base, label: 'deps "x" [y] <z>' });
    expect(markdown.startsWith('![deps "x" \\[y\\] <z>](https://img.shields.io/badge/')).toBe(true);
    expect(html).toContain('alt="deps &quot;x&quot; [y] &lt;z&gt;"');
    expect(html).not.toContain('"x"');
  });

  it("encodes the style query parameter", () => {
    expect(buildBadge({ ...base, label: "d", style: "flat&x=1" }).url).toContain("?style=flat%26x%3D1");
  });
});

describe("escape helpers", () => {
  it("escapeMarkdownAlt escapes brackets/backslashes and flattens newlines", () => {
    expect(escapeMarkdownAlt("a]b[c\\d\ne")).toBe("a\\]b\\[c\\\\d e");
  });
  it("escapeHtmlAttr escapes & first", () => {
    expect(escapeHtmlAttr('&"<>')).toBe("&amp;&quot;&lt;&gt;");
  });
});

const summary = (counts: Record<string, number>, items: Array<{ name: string; severity: string }> = []) => ({
  counts,
  items,
});

describe("badgeVulnCounts", () => {
  it("is null for a missing summary: unknown, not zero", () => {
    expect(badgeVulnCounts(null)).toBeNull();
  });

  it("sums severity buckets without double-counting npm's `total` key", () => {
    expect(badgeVulnCounts(summary({ low: 1, high: 2, critical: 1, total: 4 }))).toEqual({ total: 4, critical: 1 });
  });

  it("ignores an inconsistent `total` (shared helper with notifications)", () => {
    expect(badgeVulnCounts(summary({ high: 1, total: 50 }))).toEqual({ total: 1, critical: 0 });
  });

  it("ignores negative / NaN / non-numeric counts", () => {
    const counts = { low: -5, high: Number.NaN, moderate: "3" } as unknown as Record<string, number>;
    expect(badgeVulnCounts(summary(counts))).toEqual({ total: 0, critical: 0 });
  });

  it("falls back to items when no per-severity counts are reported", () => {
    const items = [
      { name: "a", severity: "critical" },
      { name: "b", severity: "low" },
    ];
    expect(badgeVulnCounts(summary({}, items))).toEqual({ total: 2, critical: 1 });
  });
});

describe("computeBadgeScore", () => {
  it("is 100/A/brightgreen with nothing outdated or vulnerable", () => {
    expect(computeBadgeScore([], summary({ total: 0 }))).toEqual({ score: 100, grade: "A", color: "brightgreen" });
  });

  it("has no score or grade without an audit result (regression: it was 100/A)", () => {
    expect(computeBadgeScore([], null)).toEqual({ score: null, grade: "unknown", color: "lightgrey" });
    expect(
      buildBadge({ label: "deps", style: "flat", score: null, grade: "unknown", color: "lightgrey" }).url
    ).toContain("/badge/deps-unknown-lightgrey?");
  });

  it("deducts for vulnerabilities from a real scan summary (regression: they were ignored)", () => {
    // 1 critical (-15) + 2 non-critical (-10)
    expect(computeBadgeScore([], summary({ critical: 1, high: 2, total: 3 })).score).toBe(75);
  });

  it("caps each deduction and floors the grade sensibly", () => {
    const outdated = Array.from({ length: 50 }, () => ({ current: "1.0.0", latest: "2.0.0" }));
    const r = computeBadgeScore(outdated, summary({ critical: 100, high: 100 }));
    // -40 critical, -20 other vulns, -20 major outdated
    expect(r).toEqual({ score: 20, grade: "F", color: "red" });
  });

  it("does not count unparseable versions as major bumps", () => {
    expect(computeBadgeScore([{ current: "git", latest: "linked" }], summary({ total: 0 })).score).toBe(100);
  });
});
