/**
 * `--json` output schema contract for `scan`, `debt` and `plan`: the exact set of keys and their
 * types, for the normal, empty, excluded and failure cases. CI jobs and dashboards parse these
 * documents, so adding a key is a deliberate change (update this file) and removing or retyping
 * one is a breaking change. Optional keys (`excluded`, `licenses`, `currentSource`, `auditError`) are listed
 * separately and must be absent unless they carry data.
 *
 * Known inconsistencies pinned as they are today (changing them is a schema change):
 *  - an empty plan is `{ steps, message }` without `packageManager` / `mode`;
 *  - `plan --json` reports failures on stderr (exit 1, empty stdout), not as an `{ error }` document.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { scanCommand } from "./scan.js";
import { debtCommand } from "./debt.js";
import { planCommand } from "./plan.js";
import { runCommand } from "../lib/exec.js";
import { clearConfigCache } from "../lib/config.js";

vi.mock("../lib/exec.js", () => ({ runCommand: vi.fn() }));
vi.mock("ora", () => {
  const spinner = { start: () => spinner, succeed: () => spinner, fail: () => spinner, stop: () => spinner, text: "" };
  return { default: () => spinner };
});
vi.mock("../lib/explain.js", async (orig) => ({
  ...(await orig<typeof import("../lib/explain.js")>()),
  assessRisk: vi.fn(async () => ({ level: "low", reasons: [] })),
}));

// ---------- a tiny exact-shape checker ----------

type Kind = "string" | "number" | "boolean" | "null" | "array" | "object";
type Shape = { required: Record<string, Kind | Kind[]>; optional?: Record<string, Kind | Kind[]> };

function kindOf(v: unknown): Kind {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v as Kind;
}

/** Problems with `value` against `shape` (empty = valid): missing, unexpected and mistyped keys. */
function shapeProblems(value: unknown, shape: Shape, where = "$"): string[] {
  if (kindOf(value) !== "object") return [`${where}: expected object, got ${kindOf(value)}`];
  const obj = value as Record<string, unknown>;
  const problems: string[] = [];
  const allowed = { ...shape.required, ...(shape.optional ?? {}) };
  for (const key of Object.keys(shape.required)) if (!(key in obj)) problems.push(`${where}.${key}: missing`);
  for (const [key, v] of Object.entries(obj)) {
    const want = allowed[key];
    if (!want) {
      problems.push(`${where}.${key}: unexpected key`);
      continue;
    }
    const kinds = Array.isArray(want) ? want : [want];
    if (!kinds.includes(kindOf(v))) problems.push(`${where}.${key}: expected ${kinds.join("|")}, got ${kindOf(v)}`);
  }
  return problems;
}

function expectShape(value: unknown, shape: Shape, where?: string) {
  expect(shapeProblems(value, shape, where)).toEqual([]);
}

function expectEach(list: unknown, shape: Shape, where: string) {
  expect(Array.isArray(list)).toBe(true);
  (list as unknown[]).forEach((item, i) => expectShape(item, shape, `${where}[${i}]`));
}

const EXCLUDED_ITEM: Shape = { required: { name: "string", pattern: "string" } };
const ERROR_DOC: Shape = { required: { error: "object" } };
const ERROR_BODY: Shape = { required: { code: "string", message: "string" } };

const SCAN: Shape = {
  required: {
    status: "string",
    packageManager: "string",
    outdated: "array",
    vulnerabilities: ["object", "null"],
    auditStatus: "string",
  },
  optional: { excluded: "array", licenses: "object", auditError: "object" },
};
const SCAN_OUTDATED: Shape = {
  required: { name: "string", current: "string", wanted: "string", latest: "string" },
  optional: { type: "string", currentSource: "string" },
};
const SCAN_VULNS: Shape = { required: { counts: "object", items: "array" } };

const AUDIT_ERROR: Shape = { required: { code: "string", message: "string" } };

const DEBT: Shape = {
  required: {
    totalPackages: "number",
    totalHours: "number",
    totalCostUsd: "number",
    hourlyRate: "number",
    breakdown: "object",
    entries: "array",
  },
  optional: { excluded: "array" },
};
const DEBT_BREAKDOWN: Shape = { required: { major: "number", minor: "number", patch: "number" } };
const DEBT_ENTRY: Shape = {
  required: {
    name: "string",
    current: "string",
    latest: "string",
    bumpType: "string",
    hasCodemod: "boolean",
    effortHours: "number",
  },
  optional: { currentSource: "string" },
};

const PLAN: Shape = {
  required: { packageManager: "string", mode: "string", steps: "array" },
  // auditStatus/auditError appear only when the audit did not finish.
  optional: { excluded: "array", auditStatus: "string", auditError: "object" },
};
const PLAN_EMPTY: Shape = { required: { steps: "array", message: "string" }, optional: { excluded: "array" } };
const PLAN_STEP: Shape = {
  required: {
    order: "number",
    name: "string",
    current: "string",
    target: "string",
    upgradeType: "string",
    risk: "string",
    reason: "string",
  },
};

// ---------- harness ----------

const run = vi.mocked(runCommand);
let dir: string;
let out: string;

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

const OUTDATED = {
  react: { current: "18.3.1", wanted: "18.3.1", latest: "19.3.1", type: "dependencies" },
  ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
  // Not installed (fresh clone): npm omits `current`, Upshift fills it from package-lock.json.
  "web-push": { wanted: "3.6.7", latest: "4.0.0", type: "dependencies" },
};
const AUDIT = {
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } },
  vulnerabilities: { glob: { name: "glob", severity: "moderate", range: "<10.5.0", fixAvailable: true, via: [] } },
};

function project(behaviour: { outdated?: object | "fail"; audit?: object | "none" } = {}, config?: unknown) {
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "app", dependencies: { react: "^18.2.0", ms: "^2.1.2", "web-push": "^3.6.0" } })
  );
  writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/web-push": { version: "3.6.7" } } })
  );
  if (config) writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify(config));
  run.mockImplementation(async (_cmd, args) => {
    if (args[0] === "outdated") {
      if (behaviour.outdated === "fail") return { stdout: "", stderr: "npm ERR! code E401", exitCode: 1 };
      return { stdout: JSON.stringify(behaviour.outdated ?? OUTDATED), stderr: "", exitCode: 1 };
    }
    if (args[0] === "audit") {
      if (behaviour.audit === "none") return { stdout: "", stderr: "", exitCode: 0 };
      return { stdout: JSON.stringify(behaviour.audit ?? AUDIT), stderr: "", exitCode: 1 };
    }
    throw new Error(`unexpected command: ${args.join(" ")}`);
  });
}

async function cli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, args: string[]): Promise<number> {
  out = "";
  process.exitCode = undefined;
  try {
    await cmd.parseAsync(["node", "upshift", ...args, "--cwd", dir]);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof ExitError) return e.code ?? 0;
    throw e;
  } finally {
    process.exitCode = undefined;
  }
}

/** stdout must be exactly one JSON document followed by a newline. */
function doc(): unknown {
  expect(out.endsWith("\n")).toBe(true);
  return JSON.parse(out);
}

/** On failure the error document comes first (process.exit is mocked, so later writes may follow). */
function errorDoc(): { error: { code: string; message: string } } {
  return JSON.parse(out.split(/\n(?=\{)/)[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearConfigCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-schema-"));
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("shape checker self-test", () => {
  it("reports missing, unexpected and mistyped keys", () => {
    const shape: Shape = { required: { a: "string" }, optional: { b: ["number", "null"] } };
    expect(shapeProblems({ a: "x" }, shape)).toEqual([]);
    expect(shapeProblems({ a: "x", b: null }, shape)).toEqual([]);
    expect(shapeProblems({}, shape)).toEqual(["$.a: missing"]);
    expect(shapeProblems({ a: 1, c: true }, shape)).toEqual([
      "$.a: expected string, got number",
      "$.c: unexpected key",
    ]);
    expect(shapeProblems([], shape)).toEqual(["$: expected object, got array"]);
  });
});

describe("scan --json schema", () => {
  it("normal: status/packageManager/outdated/vulnerabilities; no optional keys", async () => {
    project();
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, SCAN);
    expect(Object.keys(d)).toEqual(["status", "packageManager", "outdated", "vulnerabilities", "auditStatus"]);
    expect(d).toMatchObject({ status: "ok", packageManager: "npm", auditStatus: "ok" });
    expectEach(d.outdated, SCAN_OUTDATED, "outdated");
    expectShape(d.vulnerabilities, SCAN_VULNS, "vulnerabilities");
  });

  it("currentSource appears only on entries whose current was read from the lockfile", async () => {
    project();
    await cli(scanCommand(), ["--json"]);
    const outdated = (doc() as { outdated: Array<Record<string, unknown>> }).outdated;
    expect(outdated.find((e) => e.name === "web-push")).toMatchObject({ current: "3.6.7", currentSource: "lockfile" });
    expect(outdated.find((e) => e.name === "react")).not.toHaveProperty("currentSource");
  });

  it("audit unknown: vulnerabilities is null, auditStatus is unknown and auditError says why", async () => {
    project({ audit: "none" });
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, SCAN);
    expect(d).toMatchObject({ vulnerabilities: null, auditStatus: "unknown" });
    expectShape(d.auditError, AUDIT_ERROR, "auditError");
  });

  it("empty: outdated is [] (never omitted)", async () => {
    project({ outdated: {} });
    expect(await cli(scanCommand(), ["--json"])).toBe(0);
    const d = doc();
    expectShape(d, SCAN);
    expect((d as { outdated: unknown[] }).outdated).toEqual([]);
  });

  it("excluded: adds `excluded: [{name, pattern}]` only when something was excluded", async () => {
    project();
    expect(await cli(scanCommand(), ["--json", "--exclude", "react"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, SCAN);
    expectEach(d.excluded, EXCLUDED_ITEM, "excluded");
    expect(Object.keys(d)).toEqual([
      "status",
      "packageManager",
      "outdated",
      "vulnerabilities",
      "auditStatus",
      "excluded",
    ]);
  });

  it("failure: exactly one {error:{code,message}} document and exit 1", async () => {
    project({ outdated: "fail" });
    expect(await cli(scanCommand(), ["--json"])).toBe(1);
    const e = errorDoc();
    expectShape(e, ERROR_DOC);
    expectShape(e.error, ERROR_BODY, "error");
    expect(e.error.code).toBe("OUTDATED_FAILED");
  });
});

describe("debt --json schema", () => {
  it("normal: totals, breakdown and entries; no `excluded` key", async () => {
    project();
    expect(await cli(debtCommand(), ["--json"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, DEBT);
    expect(Object.keys(d)).toEqual([
      "totalPackages",
      "totalHours",
      "totalCostUsd",
      "hourlyRate",
      "breakdown",
      "entries",
    ]);
    expectShape(d.breakdown, DEBT_BREAKDOWN, "breakdown");
    expectEach(d.entries, DEBT_ENTRY, "entries");
    for (const e of d.entries as Array<{ bumpType: string }>) expect(["major", "minor", "patch"]).toContain(e.bumpType);
    // Totals are consistent with the entries.
    const entries = d.entries as Array<{ effortHours: number }>;
    expect(d.totalPackages).toBe(entries.length);
    expect(d.totalHours).toBe(entries.reduce((s, e) => s + e.effortHours, 0));
    expect(d.totalCostUsd).toBe((d.totalHours as number) * (d.hourlyRate as number));
  });

  it("empty: the same keys with zeros (never a different shape)", async () => {
    project({ outdated: {} });
    expect(await cli(debtCommand(), ["--json"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, DEBT);
    expect(d).toEqual({
      totalPackages: 0,
      totalHours: 0,
      totalCostUsd: 0,
      hourlyRate: 150,
      breakdown: { major: 0, minor: 0, patch: 0 },
      entries: [],
    });
  });

  it("excluded: adds `excluded` in both the non-empty and the all-excluded case", async () => {
    project();
    expect(await cli(debtCommand(), ["--json", "--exclude", "react"])).toBe(0);
    let d = doc() as Record<string, unknown>;
    expectShape(d, DEBT);
    expectEach(d.excluded, EXCLUDED_ITEM, "excluded");

    expect(await cli(debtCommand(), ["--json", "--exclude", "*"])).toBe(0);
    d = doc() as Record<string, unknown>;
    expectShape(d, DEBT);
    expect(d.totalPackages).toBe(0);
    expect(d.excluded).toHaveLength(3);
  });

  it("failure: exactly one {error:{code,message}} document and exit 1", async () => {
    project({ outdated: "fail" });
    expect(await cli(debtCommand(), ["--json"])).toBe(1);
    const e = errorDoc();
    expectShape(e, ERROR_DOC);
    expectShape(e.error, ERROR_BODY, "error");
    expect(e.error.code).toBe("OUTDATED_FAILED");
  });
});

describe("plan --json schema", () => {
  it("normal: packageManager, mode and numbered steps", async () => {
    project();
    expect(await cli(planCommand(), ["--json"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, PLAN);
    expect(d).toMatchObject({ packageManager: "npm", mode: "all" });
    expect(d).not.toHaveProperty("auditStatus");
    expectEach(d.steps, PLAN_STEP, "steps");
    const steps = d.steps as Array<{ order: number; upgradeType: string; risk: string }>;
    expect(steps.map((s) => s.order)).toEqual(steps.map((_, i) => i + 1));
    for (const s of steps) {
      expect(["major", "minor", "patch"]).toContain(s.upgradeType);
      expect(["low", "medium", "high"]).toContain(s.risk);
    }
  });

  it("audit unknown: adds auditStatus and auditError, and no step claims to be safe", async () => {
    project({ audit: "none" });
    expect(await cli(planCommand(), ["--json"])).toBe(0);
    const d = doc() as { steps: Array<{ reason: string }>; auditStatus: string; auditError: unknown };
    expectShape(d, PLAN);
    expect(d.auditStatus).toBe("unknown");
    expectShape(d.auditError, AUDIT_ERROR, "auditError");
    expect(d.steps.map((s) => s.reason)).not.toContain("Safe to upgrade");
  });

  it("--mode is echoed and filters steps without changing the shape", async () => {
    project();
    expect(await cli(planCommand(), ["--json", "--mode", "minor"])).toBe(0);
    const d = doc() as { mode: string; steps: Array<{ upgradeType: string }> };
    expectShape(d, PLAN);
    expect(d.mode).toBe("minor");
    expect(d.steps.every((s) => s.upgradeType !== "major")).toBe(true);
  });

  it("excluded: adds `excluded` only when something was excluded", async () => {
    project();
    expect(await cli(planCommand(), ["--json", "--exclude", "react"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, PLAN);
    expectEach(d.excluded, EXCLUDED_ITEM, "excluded");
  });

  it("empty (pinned as-is): { steps: [], message } plus `excluded` when everything was excluded", async () => {
    project({ outdated: {} });
    expect(await cli(planCommand(), ["--json"])).toBe(0);
    expectShape(doc(), PLAN_EMPTY);
    expect(doc()).not.toHaveProperty("excluded");

    project();
    expect(await cli(planCommand(), ["--json", "--exclude", "*"])).toBe(0);
    const d = doc() as Record<string, unknown>;
    expectShape(d, PLAN_EMPTY);
    expectEach(d.excluded, EXCLUDED_ITEM, "excluded");
  });

  it("failure (pinned as-is): exit 1 with nothing on stdout", async () => {
    project({ outdated: "fail" });
    expect(await cli(planCommand(), ["--json"])).toBe(1);
    expect(out).toBe("");
  });
});
