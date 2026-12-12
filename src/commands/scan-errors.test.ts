import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));

import { runCommand } from "../lib/exec.js";
import { scanCommand } from "./scan.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

const run = vi.mocked(runCommand);
let dir: string;
let out: string;
let err: string;

beforeEach(() => {
  run.mockReset();
  process.exitCode = undefined;
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-scan-cmd-"));
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  // ora's spinner and console.error both end up here.
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    err += String(c);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    err += a.join(" ") + "\n";
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe("upshift scan when the scan fails", () => {
  it("prints a one-line error (no stack trace) and exits 1 for a malformed package.json", async () => {
    writeFileSync(path.join(dir, "package.json"), "{bad");
    await expect(scanCommand().parseAsync(["node", "x", "--cwd", dir])).resolves.toBeDefined();
    expect(process.exitCode).toBe(1);
    expect(err).toMatch(/Error: Could not parse .*package\.json/);
    expect(err).not.toMatch(/\n\s+at /);
    expect(out).toBe("");
  });

  it("with --json, writes exactly one {error: {code, message}} document to stdout and exits 1", async () => {
    writeFileSync(path.join(dir, "package.json"), "{bad");
    await scanCommand().parseAsync(["node", "x", "--json", "--cwd", dir]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out)).toEqual({
      error: { code: "INVALID_PACKAGE_JSON", message: expect.stringMatching(/Could not parse .*package\.json/) },
    });
  });

  it("uses the package manager failure code when npm outdated fails", async () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x" }));
    run.mockResolvedValue({ stdout: "", stderr: "npm error code E500\n", exitCode: 1 });
    await scanCommand().parseAsync(["node", "x", "--json", "--cwd", dir]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out).error).toMatchObject({ code: "OUTDATED_FAILED", message: expect.stringMatching(/E500/) });
  });

  it("still exits 0 and prints the report on success", async () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x" }));
    run.mockResolvedValue({ stdout: "{}", stderr: "", exitCode: 0 });
    await scanCommand().parseAsync(["node", "x", "--json", "--cwd", dir]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(out)).toMatchObject({ status: "ok", packageManager: "npm", outdated: [] });
  });
});
