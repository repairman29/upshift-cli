import { describe, it, expect } from "vitest";
import { parseNpmAudit } from "./audit.js";

describe("parseNpmAudit", () => {
  it("returns an empty result for a finished report with no findings", () => {
    const r = parseNpmAudit(JSON.stringify({ vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } }));
    expect(r.vulnerabilities).toEqual([]);
    expect(r.summary.total).toBe(0);
  });

  it("throws on empty output instead of reporting zero vulns", () => {
    expect(() => parseNpmAudit("   \n")).toThrow(/printed no report/);
  });

  it("throws a clear error on non-JSON output instead of a raw SyntaxError", () => {
    expect(() => parseNpmAudit("npm ERR! something broke")).toThrow(/Could not parse `npm audit --json`/);
  });

  it("surfaces npm's error payload (e.g. missing lockfile) instead of reporting zero vulns", () => {
    const out = JSON.stringify({ error: { code: "ENOLOCK", summary: "This command requires an existing lockfile." } });
    expect(() => parseNpmAudit(out)).toThrow("npm audit failed: ENOLOCK: This command requires an existing lockfile.");
  });

  it.each(["null", "[]", "{}", '"ok"'])("throws on JSON that is not an audit report: %s", (out) => {
    expect(() => parseNpmAudit(out)).toThrow(/not an audit report/);
  });

  it("throws on an HTTP error body, which has no `error` key", () => {
    expect(() => parseNpmAudit(JSON.stringify({ message: "404 Not Found", statusCode: 404 }))).toThrow(
      "npm audit failed: 404 Not Found"
    );
  });

  it("parses vulnerabilities, titles, urls and fix versions", () => {
    const out = JSON.stringify({
      vulnerabilities: {
        lodash: {
          name: "lodash",
          severity: "high",
          via: [{ title: "Prototype Pollution", url: "https://ghsa/1" }],
          range: "<4.17.21",
          fixAvailable: { name: "lodash", version: "4.17.21" },
          isDirect: true,
        },
        minimist: {
          name: "minimist",
          severity: "critical",
          via: ["mkdirp"],
          range: "<1.2.6",
          fixAvailable: true,
        },
      },
      metadata: { vulnerabilities: { critical: 1, high: 1, moderate: 0, low: 0, info: 0 } },
    });
    const r = parseNpmAudit(out);
    expect(r.vulnerabilities).toHaveLength(2);
    expect(r.vulnerabilities[0]).toMatchObject({
      name: "lodash",
      severity: "high",
      title: "Prototype Pollution",
      url: "https://ghsa/1",
      fixAvailable: true,
      fixVersion: "4.17.21",
      isDirect: true,
    });
    expect(r.vulnerabilities[1]).toMatchObject({ title: "mkdirp", fixVersion: undefined, isDirect: false });
    expect(r.summary).toEqual({ total: 2, critical: 1, high: 1, moderate: 0, low: 0, info: 0 });
  });

  it("tolerates missing via/name/range/severity and falls back to counted summary without metadata", () => {
    const out = JSON.stringify({
      vulnerabilities: {
        "left-pad": { severity: "moderate" },
        weird: { name: "weird", severity: "bogus", via: "not-an-array" },
        nulled: null,
      },
    });
    const r = parseNpmAudit(out);
    expect(r.vulnerabilities).toHaveLength(2);
    expect(r.vulnerabilities[0]).toMatchObject({
      name: "left-pad",
      severity: "moderate",
      title: "Unknown vulnerability",
      range: "*",
      fixAvailable: false,
    });
    expect(r.vulnerabilities[1].severity).toBe("info");
    expect(r.summary).toEqual({ total: 2, critical: 0, high: 0, moderate: 1, low: 0, info: 1 });
  });
});
