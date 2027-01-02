/**
 * `cargo audit` that is missing, fails, times out or prints something unreadable used to read as an empty
 * list, so a Rust project with known advisories looked clean. The payloads are what cargo 1.9x and
 * cargo-audit 0.23 really print.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { badgeCommand } from "./badge.js";
import { radarCommand } from "./radar.js";
import { scanCommand } from "./scan.js";
import { runCommand } from "../lib/exec.js";
import { stubRegistry } from "../lib/registry-fixtures.js";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});

const run = vi.mocked(runCommand);
let dir: string;
let out: string;

type Behaviour = { stdout?: string; stderr?: string; exitCode?: number } | Error;

function cargoAudit(behaviour: Behaviour) {
  run.mockImplementation(async (cmd, args) => {
    if (cmd !== "cargo" || args[0] !== "audit") throw new Error(`no such command: ${cmd} ${args[0]}`);
    if (behaviour instanceof Error) throw behaviour;
    return { stdout: "", stderr: "", exitCode: 1, ...behaviour };
  });
}
const failed = (message: string, extra: object) => Object.assign(new Error(message), extra);

async function cli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, ...args: string[]): Promise<number> {
  out = "";
  process.exitCode = undefined;
  try {
    await cmd.parseAsync(["node", "upshift", ...args, "--cwd", dir]);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    return Number(/^exit (\d+)$/.exec((e as Error).message)?.[1] ?? NaN);
  } finally {
    process.exitCode = undefined;
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-cargo-"));
  writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\n');
  stubRegistry({});
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void (out += a.join(" ") + "\n"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const CLEAN = {
  database: {},
  lockfile: { "dependency-count": 1 },
  vulnerabilities: { found: false, count: 0, list: [] },
  warnings: {},
};
const FINDING = {
  advisory: {
    id: "RUSTSEC-2021-0003",
    package: "smallvec",
    title: "Buffer overflow in SmallVec::insert_many",
    url: "https://github.com/servo/rust-smallvec/issues/252",
    cvss: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
  },
  package: { name: "smallvec", version: "1.6.0" },
};
const report = (vulnerabilities: object, warnings: object = {}) =>
  JSON.stringify({ ...CLEAN, vulnerabilities, warnings });

describe("a cargo audit that did not finish", () => {
  const cases: Array<[string, Behaviour, string, RegExp]> = [
    [
      "cargo-audit is not installed",
      failed("Command failed: cargo audit --json (exit 101)", {
        stderr: "error: no such command: `audit`\n\nhelp: a command with a similar name exists: `add`\n",
        exitCode: 101,
      }),
      "AUDIT_NOT_INSTALLED",
      /cargo install cargo-audit --locked/,
    ],
    [
      "cargo itself is not installed",
      failed("cargo is not installed or not on PATH", { code: "ENOENT" }),
      "AUDIT_NOT_INSTALLED",
      /cargo is not installed/,
    ],
    [
      "the advisory database cannot be fetched",
      { stderr: "error: couldn't fetch advisory database: git operation failed\nCaused by:\n  -> An IO error\n" },
      "AUDIT_FAILED",
      /couldn't fetch advisory database/,
    ],
    [
      "it crashes",
      failed("Command failed: cargo audit --json (killed by SIGSEGV)", { stderr: "", signal: "SIGSEGV" }),
      "AUDIT_FAILED",
      /SIGSEGV/,
    ],
    ["it times out", failed("Command timed out", { code: "ETIMEDOUT" }), "AUDIT_TIMEOUT", /UPSHIFT_AUDIT_TIMEOUT_MS/],
    ["it prints nothing", { exitCode: 0 }, "AUDIT_INVALID_OUTPUT", /no report/],
    ["its output is cut off", { stdout: '{"database":{"advis' }, "AUDIT_INVALID_OUTPUT", /Could not parse/],
    ["its output is other JSON", { stdout: "{}", exitCode: 0 }, "AUDIT_INVALID_OUTPUT", /not an audit report/],
    [
      "it counts findings that it does not list",
      { stdout: report({ found: true, count: 2, list: [] }) },
      "AUDIT_INVALID_OUTPUT",
      /listed 0/,
    ],
  ];

  it.each(cases)("%s: scan --json says unknown, with the reason", async (_name, behaviour, code, message) => {
    cargoAudit(behaviour);
    expect(await cli(scanCommand(), "--json")).toBe(0);
    const json = JSON.parse(out);
    expect(json).toMatchObject({ status: "ok", auditStatus: "unknown", auditError: { code }, cargoAudit: null });
    expect(json.auditError.message).toMatch(message);
  });

  it.each(cases)("%s: the text output and the report file do not look clean", async (_name, behaviour, code) => {
    cargoAudit(behaviour);
    const file = path.join(dir, "report.json");
    await cli(scanCommand(), "--report", file);
    expect(out).toMatch(/Vulnerabilities: unknown \(/);
    expect(out).toContain("This is not a clean result");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ auditStatus: "unknown", auditError: { code } });
  });

  it("gives a Rust project no grade at all", async () => {
    cargoAudit({});
    expect(await cli(radarCommand(), "--json")).toBe(1);
    expect(out).not.toMatch(/"grade": "[A-F]"|"score": \d/);
    expect(await cli(badgeCommand())).toBe(1);
    expect(out).not.toMatch(/grade|\/100/i);
  });
});

describe("a cargo audit that finished", () => {
  it("reports zero as a checked result", async () => {
    cargoAudit({ stdout: JSON.stringify(CLEAN), exitCode: 0 });
    await cli(scanCommand(), "--json");
    const json = JSON.parse(out);
    expect(json).toMatchObject({ auditStatus: "ok", cargoAudit: { vulnerabilities: [], warnings: [] } });
    expect(json).not.toHaveProperty("auditError");
    await cli(scanCommand());
    expect(out).toContain("Vulnerabilities: none (cargo audit)");
  });

  it("lists the findings when a yanked crate has no advisory", async () => {
    // "advisory": null used to throw, which turned the whole report into an empty one.
    const yanked = [{ kind: "yanked", package: { name: "old", version: "0.1.0" }, advisory: null }];
    cargoAudit({ stdout: report({ found: true, count: 1, list: [FINDING] }, { yanked }) });
    await cli(scanCommand(), "--json");
    expect(JSON.parse(out).cargoAudit).toEqual({
      vulnerabilities: [
        {
          id: "RUSTSEC-2021-0003",
          package: "smallvec",
          version: "1.6.0",
          title: FINDING.advisory.title,
          url: FINDING.advisory.url,
        },
      ],
      warnings: [{ id: "", package: "old", kind: "yanked", title: "yanked 0.1.0" }],
    });
    await cli(scanCommand());
    expect(out).toContain("Vulnerabilities: 1 (cargo audit)");
    expect(out).toContain("smallvec");
  });

  it("maps numeric CVSS scores to severities", async () => {
    const scored = (score: number) => ({ ...FINDING, advisory: { ...FINDING.advisory, cvss: { score } } });
    cargoAudit({ stdout: report({ found: true, count: 4, list: [9.8, 7, 4, 1].map(scored) }) });
    await cli(scanCommand(), "--json");
    const severities = JSON.parse(out).cargoAudit.vulnerabilities.map((v: { severity: string }) => v.severity);
    expect(severities).toEqual(["critical", "high", "medium", "low"]);
  });
});
