/**
 * Offline ranking eval for `upshift suggest`: runs the real `suggest` command over the cases in
 * tests/evals/suggest-ranking.json with the scan and risk lookups mocked, and checks the exact order.
 * It measures ranking policy only, not whether the upgrades would succeed in a real project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

vi.mock("./scan.js", () => ({ runScanForSuggest: vi.fn() }));
vi.mock("./explain.js", () => ({ assessRisk: vi.fn() }));
vi.mock("./http.js", () => ({
  fetchWithTimeout: vi.fn(async () => {
    throw new Error("network call in offline eval");
  }),
}));

import { runScanForSuggest, type OutdatedEntry } from "./scan.js";
import { assessRisk } from "./explain.js";
import { fetchWithTimeout } from "./http.js";
import { runSuggest, type Suggestion } from "./suggest.js";

type EvalCase = {
  id: string;
  why: string;
  defect?: string;
  knownGap?: string;
  outdated: OutdatedEntry[];
  risk?: Record<string, Suggestion["risk"]>;
  limit?: number;
  config?: Record<string, unknown>;
  exclude?: string[];
  expected: string[];
  ideal?: string[];
  expectedTypes?: Record<string, Suggestion["upgradeType"]>;
  expectedCurrent?: Record<string, string>;
};

const { cases } = JSON.parse(
  readFileSync(new URL("../../tests/evals/suggest-ranking.json", import.meta.url), "utf8")
) as { cases: EvalCase[] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-suggest-eval-"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("network call in offline eval");
    })
  );
  vi.mocked(assessRisk).mockReset();
  vi.mocked(fetchWithTimeout).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function runCase(c: EvalCase): Promise<Suggestion[]> {
  if (c.config) writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify(c.config));
  vi.mocked(runScanForSuggest).mockResolvedValue({
    packageManager: "npm",
    outdated: c.outdated,
    vulnerabilities: null,
  });
  vi.mocked(assessRisk).mockImplementation(async (_cwd, name) => ({
    level: c.risk?.[name] ?? "low",
    majorDelta: 0,
    hasVulnerabilities: false,
    weeklyDownloads: 0,
    reasons: [],
  }));
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runSuggest({ cwd: dir, json: true, limit: c.limit, exclude: c.exclude });
    return JSON.parse(out.mock.calls.map((call) => String(call[0])).join("")).suggestions;
  } finally {
    out.mockRestore();
  }
}

describe("suggest ranking eval", () => {
  it("has unique case ids, and known gaps that differ from the ideal order", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases.filter((x) => x.knownGap)) expect(c.ideal, c.id).not.toEqual(c.expected);
  });

  it.each(cases.map((c) => [`${c.defect ?? (c.knownGap ? "known gap" : "policy")}: ${c.id}`, c] as const))(
    "%s",
    async (_label, c) => {
      const suggestions = await runCase(c);

      expect(
        suggestions.map((s) => s.name),
        c.why
      ).toEqual(c.expected);
      for (const [name, type] of Object.entries(c.expectedTypes ?? {})) {
        expect(suggestions.find((s) => s.name === name)?.upgradeType).toBe(type);
      }
      for (const [name, current] of Object.entries(c.expectedCurrent ?? {})) {
        expect(suggestions.find((s) => s.name === name)?.current).toBe(current);
      }
      expect(vi.mocked(assessRisk).mock.calls.length).toBeLessThanOrEqual(Math.max(15, c.limit ?? 5));
      expect(fetchWithTimeout).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  );
});
