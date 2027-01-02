/**
 * `upshift pr-description` for pending upgrades: which packages it lists, the vulnerability note,
 * and that --clipboard hands the text to the clipboard tool without a shell.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { buildPRDescription, prDescriptionCommand } from "./pr-description.js";
import { runScanData } from "../lib/scan.js";
import { clearConfigCache } from "../lib/config.js";

vi.mock("../lib/scan.js", () => ({ runScanData: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, fail: () => spinner, stop: () => spinner };
  return { default: () => spinner };
});

let dir: string;
let out: string;
let err: string;
const originalPath = process.env.PATH;

const entry = (name: string, current: string, latest: string) => ({ name, current, wanted: current, latest });
const scan = (...outdated: ReturnType<typeof entry>[]) =>
  vi.mocked(runScanData).mockResolvedValue({ packageManager: "npm", outdated, vulnerabilities: null });
const run = (...args: string[]) => prDescriptionCommand().parseAsync(["node", "x", "--cwd", dir, ...args]);

/** Put a fake `xclip`/`pbcopy`/`wl-copy` first on PATH. */
function fakeClipboard(script: string): void {
  for (const tool of ["xclip", "pbcopy", "wl-copy"]) {
    writeFileSync(path.join(dir, tool), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(dir, tool), 0o755);
  }
  process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
}

beforeEach(() => {
  clearConfigCache();
  vi.stubEnv("WAYLAND_DISPLAY", "");
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-prdesc-"));
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out += String(c);
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...a) => void (out += a.join(" ") + "\n"));
  vi.spyOn(console, "error").mockImplementation((...a) => void (err += a.join(" ") + "\n"));
});

afterEach(() => {
  process.env.PATH = originalPath;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("pr-description --clipboard", () => {
  it("copies the text verbatim and never runs backticks or $() in it", async () => {
    const copied = path.join(dir, "copied.md");
    const marker = path.join(dir, "executed");
    fakeClipboard(`cat > '${copied}'`);
    scan(entry("ms", "2.1.2", "2.1.3"));
    const title = `deps \`touch ${marker}\` $(touch ${marker}) "$HOME"`;
    await run("--clipboard", "--title", title);
    expect(existsSync(marker)).toBe(false);
    const text = readFileSync(copied, "utf8");
    expect(text).toContain(`## ${title}\n`);
    expect(text).toContain("- [ ] `npm test` passes");
    expect(out).toContain("copied to clipboard");
  });

  it("prints the description when the clipboard tool fails", async () => {
    fakeClipboard("exit 1");
    scan(entry("ms", "2.1.2", "2.1.3"));
    await run("--clipboard");
    expect(out).toContain("- `ms` 2.1.2 → 2.1.3");
    expect(out).toContain("Could not copy to clipboard");
  });
});

describe("pr-description package selection", () => {
  it("leaves out config and --exclude packages, and says so on stderr only", async () => {
    writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify({ exclude: ["typescript"] }));
    scan(
      entry("typescript", "5.9.3", "7.1.2"),
      entry("@types/node", "25.0.0", "26.0.0"),
      entry("ms", "2.1.2", "2.1.3")
    );
    await run("--exclude", "@types/*");
    expect(out).toContain("`ms` 2.1.2 → 2.1.3");
    expect(out).not.toMatch(/typescript|@types\/node|Skipped/);
    expect(err).toContain("Skipped 2 excluded packages: typescript, @types/node (@types/*)");
  });

  it("does not describe a downgrade as an upgrade", async () => {
    scan(entry("vite", "8.5.0-beta.0", "8.4.6"));
    await run();
    expect(out).toContain("No outdated dependencies found.");
    expect(out).not.toContain("vite");
  });
});

describe("pr-description vulnerability note", () => {
  const outdated = [entry("ms", "2.1.2", "2.1.3")];

  it("uses the scan's severity counts and does not claim the update fixes them", () => {
    const md = buildPRDescription(outdated, { counts: { high: 1, critical: 1, total: 2 }, items: [] });
    expect(md).toContain("reports **2 known vulnerabilities** (1 critical) before this update");
    expect(md).not.toContain("addresses");
    expect(buildPRDescription(outdated, { counts: { low: 1, total: 1 }, items: [] })).toContain(
      "**1 known vulnerability** before"
    );
  });

  it("says the status is unknown when the audit did not finish", () => {
    const failure = { code: "AUDIT_FAILED", message: "npm audit failed: ENOLOCK" } as const;
    expect(buildPRDescription(outdated, null, undefined, failure)).toContain(
      "**Vulnerability status unknown:** the dependency audit did not complete (npm audit failed: ENOLOCK)."
    );
    expect(buildPRDescription(outdated, { counts: { total: 0 }, items: [] })).not.toContain("unknown");
  });

  it("is absent without vulnerabilities or audit data", () => {
    expect(buildPRDescription(outdated, { counts: { total: 0 }, items: [] })).not.toContain("known vulnerab");
    expect(buildPRDescription(outdated, null)).not.toContain("known vulnerab");
  });
});
