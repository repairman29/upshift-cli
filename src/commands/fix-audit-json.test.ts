/**
 * `--json` contract for `upshift fix`, `upshift audit`, `upshift support`, and hidden billing tombstones:
 * stdout carries exactly one JSON document, with the same schema when there is nothing to report, and
 * `{ error: { code, message } }` plus exit 1 on failure.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import OpenAI from "openai";

import { fixCommand } from "./fix.js";
import { auditCommand } from "./audit.js";
import { supportCommand, tombstoneBillingCommand, TOMBSTONE_BILLING_MESSAGE } from "./support.js";
import { completeAI } from "../lib/ai.js";
import { runCommand } from "../lib/exec.js";

vi.mock("../lib/exec.js", () => ({
  runCommand: vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 }),
}));
vi.mock("../lib/audit-log.js", () => ({ emitAuditEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/ai.js", async (orig) => ({
  ...(await orig<typeof import("../lib/ai.js")>()),
  completeAI: vi.fn(),
}));

const AI_ENV = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OLLAMA_HOST",
  "UPSHIFT_AI_PROVIDER",
  "UPSHIFT_LOCAL_MODEL",
];

const ai = vi.mocked(completeAI);
const run = vi.mocked(runCommand);
let dir: string;
let out: string;
let err: string;

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

async function runCli(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, args: string[]): Promise<number> {
  try {
    await cmd.parseAsync(["node", "upshift", ...args]);
    return 0;
  } catch (e) {
    if (e instanceof ExitError) return e.code ?? 0;
    throw e;
  }
}

/** stdout parsed as exactly one JSON document. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions inspect arbitrary report shapes
function json(): any {
  expect(out.trim().length).toBeGreaterThan(0);
  return JSON.parse(out);
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of AI_ENV) vi.stubEnv(k, "");
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-fixjson-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { lodash: "4.17.0" } }));
  writeFileSync(path.join(dir, "index.js"), "const _ = require('lodash');\n_.pluck(xs, 'id');\n");
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    err += String(c);
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out += a.join(" ") + "\n";
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    err += a.join(" ") + "\n";
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code);
  }) as never);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("not found", { status: 404 }))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const FIX_ARGS = ["lodash", "--from", "4.17.0", "--to", "5.0.0", "--json"];

describe("upshift fix --json", () => {
  it("no AI provider: JSON error AI_NOT_CONFIGURED, exit 1, and no AI call", async () => {
    expect(await runCli(fixCommand(), FIX_ARGS)).toBe(1);
    const body = json();
    expect(body.error.code).toBe("AI_NOT_CONFIGURED");
    expect(body.error.message).toContain("GEMINI_API_KEY");
    expect(ai).not.toHaveBeenCalled();
  });

  it("AI says nothing changes ([]): a FixResult with fixes: [] (not human text)", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    ai.mockResolvedValueOnce("[]");
    expect(await runCli(fixCommand(), FIX_ARGS)).toBe(0);
    expect(json()).toEqual({
      package: "lodash",
      fromVersion: "4.17.0",
      toVersion: "5.0.0",
      fixes: [],
      applied: false,
      astFixCount: 0,
      regexFixCount: 0,
    });
  });

  it("patterns that match nothing in the codebase: a FixResult with fixes: []", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    ai.mockResolvedValueOnce(JSON.stringify([{ pattern: "_.neverUsed(", replacement: "x(", description: "d" }]));
    expect(await runCli(fixCommand(), FIX_ARGS)).toBe(0);
    expect(json()).toMatchObject({ package: "lodash", fixes: [], applied: false });
  });

  it("matching patterns: a FixResult listing the fixes", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    ai.mockResolvedValueOnce(
      "```json\n" +
        JSON.stringify([{ pattern: "_.pluck(", replacement: "_.map(", description: "pluck removed" }]) +
        "\n```"
    );
    expect(await runCli(fixCommand(), FIX_ARGS)).toBe(0);
    const body = json();
    expect(body.fixes).toHaveLength(1);
    expect(body.fixes[0]).toMatchObject({ line: 2, replacement: "_.map(xs, 'id');", mode: "literal" });
  });

  it.each([
    ["prose instead of JSON", "Sure! Here are the changes you need..."],
    ["an empty reply", ""],
    ["a JSON object instead of an array", '{"pattern":"a"}'],
    ["entries without pattern/replacement", '[{"description":"x"}]'],
  ])("unusable AI reply (%s): AI_BAD_RESPONSE, exit 1 - never a false 'no changes'", async (_why, reply) => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    ai.mockResolvedValueOnce(reply);
    expect(await runCli(fixCommand(), FIX_ARGS)).toBe(1);
    const body = json();
    expect(body.error.code).toBe("AI_BAD_RESPONSE");
    expect(body.error.message).toMatch(/OpenAI \(BYOK\) returned/);
  });

  it("provider failure: AI_PROVIDER_ERROR with the friendly, redacted BYOK message", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test-SECRET1234567890abcdef");
    ai.mockRejectedValueOnce(
      OpenAI.APIError.generate(
        429,
        {
          error: {
            message: "You exceeded your current quota (sk-test-SECRET1234567890abcdef)",
            code: "insufficient_quota",
          },
        },
        undefined,
        new Headers()
      )
    );
    expect(await runCli(fixCommand(), FIX_ARGS)).toBe(1);
    const body = json();
    expect(body.error.code).toBe("AI_PROVIDER_ERROR");
    expect(body.error.message).toMatch(/quota exceeded/);
    expect(out + err).not.toContain("SECRET1234567890");
  });

  it("without --json, failures stay human-readable on stderr", async () => {
    expect(await runCli(fixCommand(), FIX_ARGS.slice(0, -1))).toBe(1);
    expect(out).toBe("");
    expect(err).toMatch(/Error: AI fixes unavailable/);
  });
});

describe("upshift audit --json", () => {
  function auditFixture(lock: string) {
    writeFileSync(path.join(dir, lock), "");
  }

  it.each([
    ["pnpm-lock.yaml", /`pnpm audit`/],
    ["yarn.lock", /`yarn audit`/],
    ["bun.lock", /bun audit/],
  ])("non-npm project (%s): JSON error UNSUPPORTED_PACKAGE_MANAGER, exit 1", async (lock, hint) => {
    auditFixture(lock);
    expect(await runCli(auditCommand(), ["--json", "--cwd", dir])).toBe(1);
    const body = json();
    expect(body.error.code).toBe("UNSUPPORTED_PACKAGE_MANAGER");
    expect(body.error.message).toMatch(hint);
    expect(run).not.toHaveBeenCalled();
  });

  it("a workspace package under a pnpm root is detected as pnpm (not npm)", async () => {
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    auditFixture("pnpm-lock.yaml");
    const pkg = path.join(dir, "packages", "a");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "a" }));
    expect(await runCli(auditCommand(), ["--json", "--cwd", pkg])).toBe(1);
    expect(json().error.code).toBe("UNSUPPORTED_PACKAGE_MANAGER");
  });

  it("npm audit failure: JSON error, exit 1", async () => {
    auditFixture("package-lock.json");
    run.mockResolvedValueOnce({
      stdout: JSON.stringify({ error: { code: "ENOLOCK", summary: "This command requires an existing lockfile." } }),
      stderr: "",
      exitCode: 1,
    });
    expect(await runCli(auditCommand(), ["--json", "--cwd", dir])).toBe(1);
    expect(json().error.message).toMatch(/ENOLOCK/);
  });

  it("--ai provider failure: JSON error AI_PROVIDER_ERROR naming the key variable", async () => {
    auditFixture("package-lock.json");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    run.mockResolvedValueOnce({
      stdout: JSON.stringify({
        vulnerabilities: {
          lodash: {
            name: "lodash",
            severity: "high",
            isDirect: true,
            via: [{ title: "Prototype Pollution", url: "https://example.test/a", range: "<4.17.21" }],
            range: "<4.17.21",
            fixAvailable: true,
          },
        },
        metadata: { vulnerabilities: { high: 1, total: 1 } },
      }),
      stderr: "",
      exitCode: 1,
    });
    ai.mockRejectedValueOnce(new Error('Anthropic API error (401): {"error":{"type":"authentication_error"}}'));
    expect(await runCli(auditCommand(), ["--json", "--ai", "--cwd", dir])).toBe(1);
    const body = json();
    expect(body.error.code).toBe("AI_PROVIDER_ERROR");
    expect(body.error.message).toContain("ANTHROPIC_API_KEY");
  });
});

describe("upshift support & hidden SaaS billing tombstones", () => {
  it("upshift support prints a warm 4-line note and supports --json", async () => {
    expect(await runCli(supportCommand(), [])).toBe(0);
    expect(out.trim().split("\n")).toHaveLength(4);
    expect(out).toContain("Upshift is free and Apache-2.0. Paying unlocks nothing.");
    expect(out).toContain("https://github.com/repairman29/upshift-cli#support");

    out = "";
    expect(await runCli(supportCommand(), ["--json"])).toBe(0);
    expect(json()).toMatchObject({
      name: "upshift-cli",
      license: "Apache-2.0",
      free: true,
      supportUrl: "https://github.com/repairman29/upshift-cli#support",
    });
  });

  it.each(["credits", "buy-credits", "subscribe", "status"])(
    "tombstone command '%s' exits 0 with the exact removal notice even when legacy flags are passed",
    async (cmdName) => {
      out = "";
      expect(await runCli(tombstoneBillingCommand(cmdName), ["--pack", "small", "--json"])).toBe(0);
      expect(out.trim()).toBe(TOMBSTONE_BILLING_MESSAGE);
    }
  );
});
