import { describe, it, expect, vi, beforeEach } from "vitest";
import { runCommand } from "./exec.js";
import { getVulnerabilitySummaryForDirectory } from "./scan.js";

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(),
}));

const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 1 });

describe("getVulnerabilitySummaryForDirectory (feeds Slack/Discord/webhook notifications)", () => {
  beforeEach(() => {
    vi.mocked(runCommand).mockReset();
  });

  it("does not double-count npm 7+ `metadata.vulnerabilities.total`", async () => {
    vi.mocked(runCommand).mockResolvedValueOnce(
      ok(
        JSON.stringify({
          vulnerabilities: {
            a: { name: "a", severity: "high" },
            b: { name: "b", severity: "critical" },
          },
          metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 1, total: 2 } },
        })
      )
    );
    await expect(getVulnerabilitySummaryForDirectory("/tmp/x", "npm")).resolves.toEqual({
      vulnerabilityCount: 2,
      criticalCount: 1,
    });
    expect(runCommand).toHaveBeenCalledWith("npm", ["audit", "--json"], "/tmp/x", [0, 1, 2], { timeoutMs: 300_000 });
  });

  it("sums yarn auditSummary severities (no total key)", async () => {
    const lines = [
      { type: "auditAdvisory", data: { advisory: { module_name: "a", severity: "low" } } },
      { type: "auditSummary", data: { vulnerabilities: { info: 0, low: 2, moderate: 1, high: 0, critical: 3 } } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n");
    vi.mocked(runCommand).mockResolvedValueOnce(ok(lines));
    await expect(getVulnerabilitySummaryForDirectory("/tmp/x", "yarn")).resolves.toEqual({
      vulnerabilityCount: 6,
      criticalCount: 3,
    });
  });

  it("falls back to advisory items when counts are empty", async () => {
    vi.mocked(runCommand).mockResolvedValueOnce(
      ok(
        JSON.stringify({
          advisories: {
            "1": { module_name: "a", severity: "critical" },
            "2": { module_name: "b", severity: "moderate" },
          },
          metadata: { vulnerabilities: {} },
        })
      )
    );
    await expect(getVulnerabilitySummaryForDirectory("/tmp/x", "pnpm")).resolves.toEqual({
      vulnerabilityCount: 2,
      criticalCount: 1,
    });
  });

  it("ignores junk values in npm metadata", async () => {
    vi.mocked(runCommand).mockResolvedValueOnce(
      ok(
        JSON.stringify({ metadata: { vulnerabilities: { low: -3, high: "2", critical: null, moderate: 1, total: 9 } } })
      )
    );
    await expect(getVulnerabilitySummaryForDirectory("/tmp/x", "npm")).resolves.toEqual({
      vulnerabilityCount: 1,
      criticalCount: 0,
    });
  });

  it("returns unknown (null), not zeros, when the audit command fails", async () => {
    vi.mocked(runCommand).mockRejectedValueOnce(new Error("boom"));
    await expect(getVulnerabilitySummaryForDirectory("/tmp/x", "npm")).resolves.toEqual({
      vulnerabilityCount: null,
      criticalCount: null,
      auditError: { code: "AUDIT_FAILED", message: "boom" },
    });
  });
});
