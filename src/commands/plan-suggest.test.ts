import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../lib/scan.js", () => ({ runScanForSuggest: vi.fn() }));
vi.mock("../lib/explain.js", () => ({ assessRisk: vi.fn(async () => ({ level: "low", reasons: [] })) }));

import { runScanForSuggest } from "../lib/scan.js";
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
