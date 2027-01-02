import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../lib/scan.js", () => ({ runScanForSuggest: vi.fn() }));
vi.mock("../lib/explain.js", () => ({
  assessRisk: vi.fn(async () => ({ level: "low", reasons: [] })),
  createAuditMemo: vi.fn(() => new Map()),
}));
vi.mock("../lib/http.js", () => ({
  fetchWithTimeout: vi.fn(async () => {
    throw new Error("offline");
  }),
}));

import { runScanForSuggest } from "../lib/scan.js";
import { assessRisk } from "../lib/explain.js";
import { runPlan } from "../lib/plan.js";
import { runSuggest } from "../lib/suggest.js";
import { parsePlanMode } from "./plan.js";
import { parseSuggestLimit } from "./suggest.js";
import { planCommand } from "./plan.js";
import { suggestCommand } from "./suggest.js";
import { mkdtempSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

const scanMock = vi.mocked(runScanForSuggest);

beforeEach(() => {
  scanMock.mockReset();
  process.exitCode = undefined;
});

describe("plan/suggest when the scan fails", () => {
  it("runPlan throws instead of reporting 'No outdated dependencies'", async () => {
    scanMock.mockResolvedValue(null);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(runPlan({ cwd: "/nowhere", json: true })).rejects.toThrow(/Could not scan dependencies/);
    expect(out).not.toHaveBeenCalled();
    out.mockRestore();
  });

  it("runSuggest throws instead of reporting 'You're up to date'", async () => {
    scanMock.mockResolvedValue(null);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(runSuggest({ cwd: "/nowhere", json: true })).rejects.toThrow(/Could not scan dependencies/);
    expect(out).not.toHaveBeenCalled();
    out.mockRestore();
  });

  it("still reports an empty plan (exit 0) when the scan succeeds with nothing outdated", async () => {
    scanMock.mockResolvedValue({ packageManager: "npm", outdated: [], vulnerabilities: null });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runPlan({ cwd: "/nowhere", json: true });
    expect(JSON.parse(String(out.mock.calls[0][0]))).toEqual({ steps: [], message: "No outdated packages" });
    out.mockRestore();
  });

  it.each([
    ["plan", planCommand],
    ["suggest", suggestCommand],
  ])("`%s` sets a non-zero exit code and prints the error to stderr", async (_name, factory) => {
    scanMock.mockResolvedValue(null);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await factory().parseAsync(["node", "x", "--json", "--cwd", "/nowhere"]);
    expect(process.exitCode).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("Could not scan dependencies"));
    expect(out).not.toHaveBeenCalled();
    err.mockRestore();
    out.mockRestore();
    process.exitCode = undefined;
  });

  it("runPlan tolerates a malformed package.json when ordering steps", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-plan-"));
    writeFileSync(path.join(dir, "package.json"), "{ not json");
    scanMock.mockResolvedValue({
      packageManager: "npm",
      outdated: [{ name: "a", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" }] as never,
      vulnerabilities: null,
    });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runPlan({ cwd: dir, json: true });
    const parsed = JSON.parse(String(out.mock.calls[0][0]));
    expect(parsed.steps.map((s: { name: string }) => s.name)).toEqual(["a"]);
    out.mockRestore();
  });
});

describe("plan for packages installed ahead of `latest`", () => {
  const ahead = { name: "vite", current: "8.5.0-beta.0", wanted: "8.5.0-beta.0", latest: "8.4.6" };
  const behind = { name: "ms", current: "2.1.2", wanted: "2.1.3", latest: "2.1.3" };

  async function planJson(outdated: (typeof ahead)[]) {
    scanMock.mockResolvedValue({ packageManager: "npm", outdated, vulnerabilities: null });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runPlan({ cwd: "/nowhere", json: true });
    const doc = JSON.parse(String(out.mock.calls[0][0]));
    out.mockRestore();
    return doc;
  }

  it("never plans a downgrade", async () => {
    expect((await planJson([ahead, behind])).steps.map((s: { name: string }) => s.name)).toEqual(["ms"]);
  });

  it("is an empty plan when nothing else is outdated", async () => {
    expect(await planJson([ahead])).toEqual({ steps: [], message: "No outdated packages" });
  });
});

describe("option validation", () => {
  it("parsePlanMode accepts known modes and rejects typos instead of widening to 'all'", () => {
    expect(parsePlanMode(undefined)).toBe("all");
    expect(parsePlanMode("patch")).toBe("patch");
    expect(() => parsePlanMode("ptach")).toThrow(/Invalid --mode "ptach"/);
  });

  it("parseSuggestLimit accepts positive integers only", () => {
    expect(parseSuggestLimit("5")).toBe(5);
    expect(parseSuggestLimit(undefined)).toBe(5);
    for (const bad of ["abc", "0", "-3", "2.5", "3x", ""]) {
      expect(() => parseSuggestLimit(bad)).toThrow(/Invalid --limit/);
    }
  });

  it("`plan --mode bogus` exits non-zero without scanning", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await planCommand().parseAsync(["node", "x", "--mode", "bogus"]);
    expect(process.exitCode).toBe(1);
    expect(scanMock).not.toHaveBeenCalled();
    err.mockRestore();
    process.exitCode = undefined;
  });
});

describe("suggest output", () => {
  const riskMock = vi.mocked(assessRisk);
  const entry = (name: string, latest = "1.0.1") => ({ name, current: "1.0.0", wanted: "1.0.0", latest });

  function mockScan(outdated: ReturnType<typeof entry>[]): void {
    scanMock.mockResolvedValue({ packageManager: "npm", outdated, vulnerabilities: null });
  }

  /** Run a command, returning everything written to stdout. */
  async function run(factory: typeof suggestCommand, ...args: string[]): Promise<string> {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await factory().parseAsync(["node", "x", ...args]);
      return out.mock.calls.map((c) => String(c[0])).join("");
    } finally {
      out.mockRestore();
    }
  }

  function projectWith(config: Record<string, unknown>): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-suggest-"));
    writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify(config));
    return dir;
  }

  beforeEach(() => riskMock.mockClear());

  it("applies config and --exclude patterns before assessing risk, and reports them", async () => {
    mockScan([entry("typescript"), entry("eslint"), entry("chalk")]);
    const cwd = projectWith({ exclude: ["typescript"] });
    const json = JSON.parse(await run(suggestCommand, "--json", "--cwd", cwd, "--exclude", "eslint*"));
    expect(json.suggestions.map((s: { name: string }) => s.name)).toEqual(["chalk"]);
    expect(json.excluded).toEqual([
      { name: "typescript", pattern: "typescript" },
      { name: "eslint", pattern: "eslint*" },
    ]);
    expect(riskMock.mock.calls.map((c) => c[1])).toEqual(["chalk"]);
    expect(await run(suggestCommand, "--cwd", cwd)).toContain("Skipped 1 excluded package: typescript");
  });

  it("exits 0 and lists what was skipped when everything is excluded", async () => {
    mockScan([entry("eslint")]);
    const text = await run(suggestCommand, "--cwd", "/nowhere", "--exclude", "eslint");
    expect(text).toContain("every outdated dependency is excluded");
    expect(text).toContain("Skipped 1 excluded package: eslint");
    expect(text).not.toContain("up to date");
    const json = JSON.parse(await run(suggestCommand, "--json", "--cwd", "/nowhere", "--exclude", "eslint"));
    expect(json).toMatchObject({ suggestions: [], excluded: [{ name: "eslint", pattern: "eslint" }] });
    expect(process.exitCode).toBeUndefined();
    expect(riskMock).not.toHaveBeenCalled();
  });

  it("does not suggest downgrades when `latest` is older than the installed version", async () => {
    mockScan([entry("tsup", "0.9.0")]);
    const json = JSON.parse(await run(suggestCommand, "--json", "--cwd", "/nowhere"));
    expect(json).toEqual({ suggestions: [], message: "No newer versions to suggest" });
    expect(await run(suggestCommand, "--cwd", "/nowhere")).toContain("No newer versions to suggest");
    expect(riskMock).not.toHaveBeenCalled();
  });

  it("keeps the JSON keys unchanged when nothing is excluded", async () => {
    mockScan([entry("chalk")]);
    const json = JSON.parse(await run(suggestCommand, "--json", "--cwd", "/nowhere"));
    expect(Object.keys(json)).toEqual(["packageManager", "suggestions"]);
    expect(Object.keys(json.suggestions[0])).toEqual(["name", "current", "latest", "upgradeType", "risk", "reason"]);
  });

  it("claims 'low risk' in the heading only when every displayed row is low risk", async () => {
    mockScan([entry("chalk"), entry("zod", "3.0.0")]);
    riskMock.mockImplementation(
      async (_cwd, name) => ({ level: name === "zod" ? "high" : "low", reasons: [] }) as never
    );
    try {
      expect(await run(suggestCommand, "--cwd", "/nowhere")).not.toMatch(/low risk, high value/);
      // The high-risk row is cut off by --limit, so the claim holds for what is shown.
      expect(await run(suggestCommand, "--cwd", "/nowhere", "--limit", "1")).toMatch(/low risk, high value/);
    } finally {
      riskMock.mockImplementation(async () => ({ level: "low", reasons: [] }) as never);
    }
  });

  it("caps risk assessments at 15, or at --limit when higher", async () => {
    mockScan(Array.from({ length: 30 }, (_, i) => entry(`p${i}`)));
    await run(suggestCommand, "--json", "--cwd", "/nowhere");
    expect(riskMock).toHaveBeenCalledTimes(15);
    riskMock.mockClear();
    const json = JSON.parse(await run(suggestCommand, "--json", "--cwd", "/nowhere", "--limit", "20"));
    expect(json.suggestions).toHaveLength(20);
    expect(riskMock).toHaveBeenCalledTimes(20);
  });

  it("`plan --mode patch` explains an empty plan, and leaves its JSON alone", async () => {
    mockScan([entry("zod", "2.0.0")]);
    const text = await run(planCommand, "--mode", "patch", "--cwd", "/nowhere");
    expect(text).toContain("No patch upgrades to plan. 1 outdated package needs a larger bump");
    expect(text).not.toMatch(/Upgrade plan|for each/);
    const json = JSON.parse(await run(planCommand, "--mode", "patch", "--json", "--cwd", "/nowhere"));
    expect(json).toEqual({ packageManager: "npm", mode: "patch", steps: [] });
  });

  it("plan sorts safest first (patch -> minor -> major, low -> medium -> high, tie-breaking by declaredOrder)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-plan-sort-"));
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "major-first-in-pkg": "1.0.0",
          "minor-risky": "1.0.0",
          "minor-safe-b": "1.0.0",
          "patch-safe": "1.0.0",
          "minor-safe-a": "1.0.0",
        },
      })
    );
    mockScan([
      { name: "major-first-in-pkg", current: "1.0.0", wanted: "1.0.0", latest: "2.0.0" },
      { name: "minor-risky", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" },
      { name: "minor-safe-b", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" },
      { name: "patch-safe", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" },
      { name: "minor-safe-a", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" },
    ]);
    riskMock.mockImplementation(async (_cwd, name) => {
      if (name === "major-first-in-pkg") return { level: "high", reasons: [] } as never;
      if (name === "minor-risky") return { level: "medium", reasons: [] } as never;
      return { level: "low", reasons: [] } as never;
    });
    try {
      const json = JSON.parse(await run(planCommand, "--json", "--cwd", dir));
      expect(json.steps.map((s: { name: string }) => s.name)).toEqual([
        "patch-safe",
        "minor-safe-b", // declared before minor-safe-a in package.json
        "minor-safe-a",
        "minor-risky",
        "major-first-in-pkg",
      ]);
    } finally {
      riskMock.mockImplementation(async () => ({ level: "low", reasons: [] }) as never);
    }
  });
});

describe("plan/suggest when the audit did not finish", () => {
  const outdated = [{ name: "ms", current: "2.1.2", wanted: "2.1.3", latest: "2.1.3" }];
  const unaudited = {
    packageManager: "npm",
    outdated,
    vulnerabilities: null,
    auditError: { code: "AUDIT_FAILED" as const, message: "npm audit failed: ENOLOCK" },
  };

  async function output(run: () => Promise<void>): Promise<string> {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await run();
    const text = out.mock.calls.map((c) => String(c[0])).join("");
    out.mockRestore();
    return text;
  }

  it.each([
    ["plan", (json: boolean) => runPlan({ cwd: "/nowhere", json })],
    ["suggest", (json: boolean) => runSuggest({ cwd: "/nowhere", json })],
  ])("%s says so and does not call the upgrade safe", async (_name, run) => {
    scanMock.mockResolvedValue(unaudited);
    const text = await output(() => run(false));
    expect(text).toContain("npm audit failed: ENOLOCK");
    expect(text).not.toMatch(/safe to upgrade/i);

    expect(JSON.parse(await output(() => run(true)))).toMatchObject({
      auditStatus: "unknown",
      auditError: unaudited.auditError,
    });
  });

  it("risk checks reuse the scan's audit instead of running another one", async () => {
    const memoOf = () => vi.mocked(assessRisk).mock.lastCall![4]!.auditCache!.get(path.resolve("/nowhere"));
    scanMock.mockResolvedValue(unaudited);
    await output(() => runPlan({ cwd: "/nowhere", json: true }));
    await expect(memoOf()).resolves.toBeNull();

    const items = [{ name: "ms", severity: "high" }];
    scanMock.mockResolvedValue({ packageManager: "pnpm", outdated, vulnerabilities: { counts: {}, items } });
    await output(() => runPlan({ cwd: "/nowhere", json: true }));
    await expect(memoOf()).resolves.toEqual(new Set(["ms"]));
  });
});
