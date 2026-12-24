import { describe, it, expect } from "vitest";
import { buildReportDescription, parseBatchReport } from "./pr-description.js";
import type { BatchReport } from "../lib/batch-upgrade.js";

const report: BatchReport = {
  schemaVersion: 1,
  ecosystem: "npm",
  mode: "minor",
  dryRun: false,
  isolate: true,
  planned: [],
  upgraded: [
    { name: "a", from: "1.0.0", to: "1.4.0", type: "minor" },
    { name: "@s/b", from: "2.0.0", to: "2.0.1", type: "patch" },
  ],
  failed: [{ name: "c", from: "3.0.0", to: "3.1.0", type: "minor", stage: "test", reason: "expected | got\n  2" }],
  tests: "failed",
  rolledBack: false,
};

describe("pr-description --from-report", () => {
  it("lists what landed, what was held back and why, and how it was tested", () => {
    const md = buildReportDescription(report);
    expect(md).toContain("## chore(deps): minor/patch upgrades for 2 dependencies");
    expect(md).toContain("| `a` | 1.0.0 | 1.4.0 | minor |");
    expect(md).toContain("| `@s/b` | 2.0.0 | 2.0.1 | patch |");
    expect(md).toContain("### Held back");
    // reason is flattened to one line and table pipes are escaped
    expect(md).toContain("- `c` 3.0.0 → 3.1.0 (minor): tests failed — expected \\| got 2");
    expect(md).toContain("Each upgrade was tested on its own");
    expect(md).toContain("`upshift upgrade --all-minor --report`");
  });

  it("explains peer-conflict reverts and packages skipped after a failed restore", () => {
    const md = buildReportDescription({
      ...report,
      failed: [
        {
          name: "@stripe/stripe-js",
          from: "5.2.0",
          to: "5.9.0",
          type: "minor",
          stage: "peer",
          reason:
            "@stripe/react-stripe-js@3.1.0 requires peer @stripe/stripe-js@~5.2.0 (found @stripe/stripe-js@5.9.0).",
        },
        { name: "d", from: "1.0.0", to: "1.0.1", type: "patch", stage: "skipped", reason: "not attempted" },
      ],
    });
    expect(md).toContain(
      "- `@stripe/stripe-js` 5.2.0 → 5.9.0 (minor): peer-dependency conflict — @stripe/react-stripe-js"
    );
    expect(md).toContain("- `d` 1.0.0 → 1.0.1 (patch): not attempted");
  });

  it("handles an empty run and a title override", () => {
    const md = buildReportDescription({ ...report, upgraded: [], failed: [], tests: "none", mode: "all" });
    expect(md).toContain("## chore(deps): no dependency upgrades landed");
    expect(md).not.toContain("### Upgraded");
    expect(md).not.toContain("### Held back");
    expect(md).toContain("No test command was found");
    expect(md).toContain("`upshift upgrade --all --report`");
    expect(buildReportDescription(report, "deps: weekly")).toMatch(/^## deps: weekly\n/);
  });

  it("parseBatchReport accepts v1 reports and rejects anything else", () => {
    expect(parseBatchReport(JSON.stringify(report))).toEqual(report);
    expect(() => parseBatchReport("{}")).toThrow(/schemaVersion 1/);
    expect(() => parseBatchReport(JSON.stringify({ ...report, schemaVersion: 2 }))).toThrow();
    expect(() => parseBatchReport("not json")).toThrow();
  });
});
