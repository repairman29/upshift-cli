/**
 * Option U2 (Free & Unmetered BYOK / Local AI) test suite.
 *
 * Verifies:
 *  1. Provider resolution & precedence (BYOK/local always free & unmetered; Hosted AI metered).
 *  2. BYOK OpenAI, BYOK Anthropic, and local models (OPENAI_BASE_URL / OLLAMA_HOST) run >10 calls
 *     across `explain --ai`, `fix`, and `audit --ai` with ZERO credit deductions and NEVER hit paywall.
 *  3. Missing-key paths across `explain --ai` (Node/Python/Ruby/Go), `fix`, and `audit --ai`
 *     NEVER deduct credits and NEVER hit paywall.
 *  4. Hosted AI credit metering remains cleanly scoped ONLY to Upshift's hosted AI backend
 *     (and skips billing when audit finds 0 vulnerabilities).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

// Redirect HOME BEFORE importing credits.js so we never touch the user's real ~/.upshift/credits.json.
const testHome = mkdtempSync(path.join(os.tmpdir(), "upshift-byok-home-"));
process.env.HOME = testHome;
const creditsFile = path.join(os.homedir(), ".upshift", "credits.json");

type ExecResponder = (cmd: string, args: string[]) => { stdout?: string; stderr?: string; exitCode?: number } | Error;
let execRespond: ExecResponder = () => ({ stdout: "" });

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(async (cmd: string, args: string[]) => {
    const res = execRespond(cmd, args);
    if (res instanceof Error) throw res;
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exitCode: res.exitCode ?? 0 };
  }),
}));

const { resolveAIProvider, isUnmeteredBYOK, normalizeOllamaBaseUrl } = await import("./ai.js");
const { getCreditBalance, resetCredits } = await import("./credits.js");
const { runExplain } = await import("./explain.js");
const { runFix } = await import("./fix.js");
const { runAudit } = await import("./audit.js");

const AI_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "GEMINI_API_KEY",
  "GEMINI_BASE_URL",
  "GEMINI_MODEL",
  "OLLAMA_HOST",
  "OLLAMA_MODEL",
  "UPSHIFT_API_TOKEN",
  "UPSHIFT_AI_URL",
  "UPSHIFT_API_URL",
  "UPSHIFT_CREDITS_ENDPOINT",
  "UPSHIFT_ORG",
  "UPSHIFT_CREDITS",
  "UPSHIFT_SKIP_CREDITS_FOR_LOCAL_LLM",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const k of AI_ENV_KEYS) savedEnv[k] = process.env[k];

function clearAIEnv() {
  for (const k of AI_ENV_KEYS) delete process.env[k];
}

function cleanCreditsFile() {
  if (existsSync(creditsFile)) {
    try {
      unlinkSync(creditsFile);
    } catch {
      /* ignore */
    }
  }
}

type RecordedRequest = {
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
};

let server: Server;
let baseUrl: string;
let requests: RecordedRequest[] = [];
let aiReplyText = "Mock AI guidance: update deprecated calls.";

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
  });
}

beforeAll(async () => {
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqPath = req.url ?? "/";
    const body = await readJsonBody(req);
    requests.push({ path: reqPath, headers: req.headers, body });

    res.setHeader("Content-Type", "application/json");

    if (reqPath.endsWith("/chat/completions")) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 1700000000,
          model: String(body.model ?? "gpt-4o-mini"),
          choices: [{ index: 0, message: { role: "assistant", content: aiReplyText }, finish_reason: "stop" }],
        })
      );
      return;
    }

    if (reqPath.endsWith("/v1/messages")) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          id: "msg-test",
          type: "message",
          role: "assistant",
          model: String(body.model ?? "claude-sonnet-4-5"),
          content: [{ type: "text", text: aiReplyText }],
        })
      );
      return;
    }

    if (reqPath.endsWith("/credits/consume") || reqPath.endsWith("/credits/consume-org")) {
      res.writeHead(200);
      res.end(JSON.stringify({ balance: 9 }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind local stub server");
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const k of AI_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(testHome, { recursive: true, force: true });
});

const tmpDirs: string[] = [];
function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-byok-proj-"));
  tmpDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const SAMPLE_VULN_AUDIT = JSON.stringify({
  vulnerabilities: {
    lodash: {
      name: "lodash",
      severity: "high",
      via: [{ title: "Prototype Pollution", url: "https://example.com/advisory" }],
      range: "<4.17.21",
      fixAvailable: { name: "lodash", version: "4.17.21" },
      isDirect: true,
    },
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } },
});

const EMPTY_AUDIT = JSON.stringify({
  vulnerabilities: {},
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
});

let stdout = "";

beforeEach(() => {
  clearAIEnv();
  cleanCreditsFile();
  requests = [];
  aiReplyText = "Mock AI guidance: update deprecated calls.";
  stdout = "";
  execRespond = (cmd, args) => {
    if (cmd === "npm" && args[0] === "view") {
      if (args[2] === "version") return { stdout: "2.0.0\n" };
      if (args[2] === "--json") return { stdout: JSON.stringify({ homepage: "https://example.com" }) };
    }
    if (cmd === "npm" && args[0] === "audit") {
      return { stdout: SAMPLE_VULN_AUDIT };
    }
    return { stdout: "" };
  };
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

// Offline by default: only the local mock AI server is reachable. Registry / GitHub lookups made by
// `explain` answer 404 (they degrade to "unknown"), so the suite never depends on the real network.
const realFetch = globalThis.fetch;
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) return realFetch(input, init);
    return new Response("not found (offline test)", { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearAIEnv();
  cleanCreditsFile();
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("resolveAIProvider & isUnmeteredBYOK", () => {
  it("resolves OpenAI, Anthropic, Gemini, custom OPENAI_BASE_URL, and OLLAMA_HOST as unmetered", () => {
    expect(resolveAIProvider({ OPENAI_API_KEY: "sk-123" })).toMatchObject({
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "OpenAI (BYOK)",
    });

    expect(resolveAIProvider({ ANTHROPIC_API_KEY: "sk-ant-123" })).toMatchObject({
      kind: "byok",
      protocol: "anthropic",
      metered: false,
      label: "Anthropic (BYOK)",
    });

    expect(resolveAIProvider({ GEMINI_API_KEY: "AIza123" })).toMatchObject({
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "Gemini (BYOK)",
    });

    expect(resolveAIProvider({ OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" })).toMatchObject({
      kind: "local",
      protocol: "openai",
      metered: false,
      label: "Local model",
    });

    expect(resolveAIProvider({ OLLAMA_HOST: "127.0.0.1:11434" })).toMatchObject({
      kind: "local",
      protocol: "openai",
      metered: false,
      baseURL: "http://127.0.0.1:11434/v1",
      label: "Ollama (local)",
    });

    expect(normalizeOllamaBaseUrl("http://localhost:11434/")).toBe("http://localhost:11434/v1");
    expect(normalizeOllamaBaseUrl("http://localhost:11434/v1")).toBe("http://localhost:11434/v1");
    expect(isUnmeteredBYOK({ OPENAI_API_KEY: "sk-123" })).toBe(true);
    expect(isUnmeteredBYOK({ ANTHROPIC_API_KEY: "sk-ant-123" })).toBe(true);
    expect(isUnmeteredBYOK({ OPENAI_BASE_URL: "http://127.0.0.1:1234/v1" })).toBe(true);
    expect(isUnmeteredBYOK({ OLLAMA_HOST: "http://127.0.0.1:11434" })).toBe(true);
  });

  it("returns null when no AI provider is configured (including bare default OpenAI URL or bare token)", () => {
    expect(resolveAIProvider({})).toBeNull();
    expect(resolveAIProvider({ OPENAI_BASE_URL: "https://api.openai.com/v1" })).toBeNull();
    expect(resolveAIProvider({ UPSHIFT_API_TOKEN: "tok-only" })).toBeNull();
    expect(isUnmeteredBYOK({})).toBe(false);
  });

  it("scopes metered Hosted AI strictly to UPSHIFT_API_TOKEN + UPSHIFT_AI_URL when no BYOK/local is set", () => {
    const hosted = resolveAIProvider({
      UPSHIFT_API_TOKEN: "tok-live",
      UPSHIFT_AI_URL: "https://upshiftai.dev/api/ai/v1",
    });
    expect(hosted).toMatchObject({ kind: "hosted", protocol: "openai", metered: true });
    expect(isUnmeteredBYOK({ UPSHIFT_API_TOKEN: "tok-live", UPSHIFT_AI_URL: "https://upshiftai.dev/api/ai/v1" })).toBe(
      false
    );

    // BYOK and local providers ALWAYS take priority over Hosted AI
    expect(
      resolveAIProvider({
        OPENAI_API_KEY: "sk-user",
        UPSHIFT_API_TOKEN: "tok-live",
        UPSHIFT_AI_URL: "https://upshiftai.dev/api/ai/v1",
      })
    ).toMatchObject({ kind: "byok", metered: false });

    expect(
      resolveAIProvider({
        ANTHROPIC_API_KEY: "sk-ant-user",
        UPSHIFT_API_TOKEN: "tok-live",
        UPSHIFT_AI_URL: "https://upshiftai.dev/api/ai/v1",
      })
    ).toMatchObject({ kind: "byok", metered: false });

    expect(
      resolveAIProvider({
        OPENAI_BASE_URL: "http://127.0.0.1:11434/v1",
        UPSHIFT_API_TOKEN: "tok-live",
        UPSHIFT_AI_URL: "https://upshiftai.dev/api/ai/v1",
      })
    ).toMatchObject({ kind: "local", metered: false });
  });
});

describe("BYOK & local models: >10 calls with 0 credit deductions and no paywall", () => {
  it("OpenAI BYOK (OPENAI_API_KEY) runs 12 explain --ai calls with 0 credit deductions even at 0 balance", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.OPENAI_API_KEY = "sk-test-openai-byok";
    process.env.UPSHIFT_CREDITS_ENDPOINT = baseUrl;
    process.env.UPSHIFT_API_TOKEN = "unused-hosted-token";

    resetCredits(0);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`unexpected exit ${code}`);
    }) as never);

    // Intercept default OpenAI endpoint so the exact OpenAI (BYOK) branch runs 12 times offline.
    const openaiCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.openai.com")) {
        openaiCalls.push(url);
        return new Response(
          JSON.stringify({
            id: "chatcmpl-byok",
            object: "chat.completion",
            created: 1700000000,
            model: "gpt-4o-mini",
            choices: [{ index: 0, message: { role: "assistant", content: "OpenAI BYOK OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      // Everything else (registry, GitHub) answers offline: tests never touch the real network.
      void init;
      return new Response("not found", { status: 404 });
    });

    for (let i = 0; i < 12; i++) {
      stdout = "";
      await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
      const parsed = JSON.parse(stdout.trim()) as { aiAnalysis: string };
      expect(parsed.aiAnalysis).toBe("OpenAI BYOK OK");
    }

    expect(openaiCalls).toHaveLength(12);
    expect(getCreditBalance()).toBe(0);
    expect(requests.filter((r) => r.path.includes("/credits/"))).toHaveLength(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("Anthropic BYOK (ANTHROPIC_API_KEY) runs >10 calls across explain, fix, and audit with 0 credit deductions", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
    process.env.ANTHROPIC_BASE_URL = baseUrl;
    process.env.UPSHIFT_CREDITS_ENDPOINT = baseUrl;
    process.env.UPSHIFT_API_TOKEN = "unused-hosted-token";

    resetCredits(0);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`unexpected exit ${code}`);
    }) as never);

    // 12 calls total: 6 explain --ai + 3 fix --dry-run + 3 audit --ai
    for (let i = 0; i < 6; i++) {
      aiReplyText = `Anthropic explain #${i}`;
      stdout = "";
      await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
      expect((JSON.parse(stdout.trim()) as { aiAnalysis: string }).aiAnalysis).toBe(`Anthropic explain #${i}`);
    }

    for (let i = 0; i < 3; i++) {
      aiReplyText = "[]";
      stdout = "";
      await runFix({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", dryRun: true });
    }

    for (let i = 0; i < 3; i++) {
      aiReplyText = `Anthropic audit #${i}`;
      stdout = "";
      await runAudit({ cwd, ai: true, json: true });
      expect((JSON.parse(stdout.trim()) as { aiRemediation: string }).aiRemediation).toBe(`Anthropic audit #${i}`);
    }

    const anthropicReqs = requests.filter((r) => r.path === "/v1/messages");
    expect(anthropicReqs).toHaveLength(12);
    expect(anthropicReqs[0].headers["x-api-key"]).toBe("sk-ant-test-key");
    expect(anthropicReqs[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(requests.filter((r) => r.path.includes("/credits/"))).toHaveLength(0);
    expect(getCreditBalance()).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("Local model (OPENAI_BASE_URL without UPSHIFT_SKIP_CREDITS_FOR_LOCAL_LLM) runs 12 calls with 0 credit deductions", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.OPENAI_BASE_URL = `${baseUrl}/v1`;
    process.env.OPENAI_MODEL = "qwen2.5-coder";
    // Explicitly do NOT set OPENAI_API_KEY or UPSHIFT_SKIP_CREDITS_FOR_LOCAL_LLM.

    resetCredits(0);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`unexpected exit ${code}`);
    }) as never);

    for (let i = 0; i < 6; i++) {
      aiReplyText = `Local explain #${i}`;
      stdout = "";
      await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
      expect((JSON.parse(stdout.trim()) as { aiAnalysis: string }).aiAnalysis).toBe(`Local explain #${i}`);
    }

    for (let i = 0; i < 3; i++) {
      aiReplyText = "[]";
      await runFix({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", dryRun: true });
    }

    for (let i = 0; i < 3; i++) {
      aiReplyText = `Local audit #${i}`;
      stdout = "";
      await runAudit({ cwd, ai: true, json: true });
      expect((JSON.parse(stdout.trim()) as { aiRemediation: string }).aiRemediation).toBe(`Local audit #${i}`);
    }

    const chatReqs = requests.filter((r) => r.path === "/v1/chat/completions");
    expect(chatReqs).toHaveLength(12);
    expect(chatReqs[0].body.model).toBe("qwen2.5-coder");
    expect(getCreditBalance()).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("Local Ollama (OLLAMA_HOST) runs unmetered with 0 credit deductions", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.OLLAMA_HOST = baseUrl;
    process.env.OLLAMA_MODEL = "llama3.2";

    resetCredits(0);
    aiReplyText = "Ollama local analysis";
    await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });

    expect((JSON.parse(stdout.trim()) as { aiAnalysis: string }).aiAnalysis).toBe("Ollama local analysis");
    expect(requests.filter((r) => r.path === "/v1/chat/completions")).toHaveLength(1);
    expect(getCreditBalance()).toBe(0);
  });
});

describe("Missing-key path NEVER deducts credits or hits paywall", () => {
  it("explain --ai with no key deducts 0 credits (and never exits 2 even at 0 balance)", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    resetCredits(10);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`unexpected exit ${code}`);
    }) as never);

    await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
    expect(getCreditBalance()).toBe(10);
    const out = JSON.parse(stdout.trim()) as { aiAnalysis: string };
    expect(out.aiAnalysis).toContain("OPENAI_API_KEY");
    expect(out.aiAnalysis).toContain("ANTHROPIC_API_KEY");

    // Also verify at 0 balance: still no exit(2) paywall!
    resetCredits(0);
    stdout = "";
    await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
    expect(getCreditBalance()).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("explain --ai on Python/Ruby/Go with no key deducts 0 credits", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    resetCredits(10);

    const pyDir = makeProject({ "requirements.txt": "requests==2.31.0\n" });
    await runExplain({
      cwd: pyDir,
      packageName: "requests",
      fromVersion: "2.31.0",
      toVersion: "3.0.0",
      ai: true,
      json: true,
    });
    expect(getCreditBalance()).toBe(10);

    const rbDir = makeProject({ Gemfile: 'gem "rails", "~> 7.0"\n' });
    await runExplain({
      cwd: rbDir,
      packageName: "rails",
      fromVersion: "7.0.0",
      toVersion: "8.0.0",
      ai: true,
      json: true,
    });
    expect(getCreditBalance()).toBe(10);

    const goDir = makeProject({ "go.mod": "module example.com/app\n\ngo 1.22\n" });
    await runExplain({
      cwd: goDir,
      packageName: "golang.org/x/sync",
      fromVersion: "v0.7.0",
      toVersion: "v0.8.0",
      ai: true,
      json: true,
    });
    expect(getCreditBalance()).toBe(10);
  });

  it("fix with no key throws a clear configuration error and deducts 0 credits", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    resetCredits(10);

    await expect(
      runFix({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", dryRun: true })
    ).rejects.toThrow(/OPENAI_API_KEY/);

    expect(getCreditBalance()).toBe(10);

    // Even at 0 balance, reports missing key instead of exit(2) paywall.
    resetCredits(0);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`unexpected exit ${code}`);
    }) as never);

    await expect(
      runFix({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", dryRun: true })
    ).rejects.toThrow(/free & unmetered/i);

    expect(getCreditBalance()).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("audit --ai with no key completes audit and deducts 0 credits", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app" }) });
    resetCredits(10);

    await runAudit({ cwd, ai: true, json: true });
    expect(getCreditBalance()).toBe(10);
    const out = JSON.parse(stdout.trim()) as { aiRemediation?: string };
    expect(out.aiRemediation).toContain("OPENAI_API_KEY");
    expect(out.aiRemediation).toContain("ANTHROPIC_API_KEY");
  });

  it("audit --ai with 0 vulnerabilities does NOT deduct hosted credits even when Hosted AI is configured", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app" }) });
    execRespond = () => ({ stdout: EMPTY_AUDIT });
    process.env.UPSHIFT_API_TOKEN = "tok-hosted";
    process.env.UPSHIFT_AI_URL = `${baseUrl}/v1`;
    process.env.UPSHIFT_CREDITS_ENDPOINT = baseUrl;

    await runAudit({ cwd, ai: true, json: true });
    expect(requests).toHaveLength(0);
  });
});

describe("Optional Hosted AI remains cleanly metered", () => {
  it("consumes hosted credits ONLY for UPSHIFT_API_TOKEN + UPSHIFT_AI_URL when no BYOK/local key is active", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.UPSHIFT_API_TOKEN = "tok-hosted";
    process.env.UPSHIFT_AI_URL = `${baseUrl}/v1`;
    process.env.UPSHIFT_CREDITS_ENDPOINT = baseUrl;

    aiReplyText = "Hosted explain";
    await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
    expect((JSON.parse(stdout.trim()) as { aiAnalysis: string }).aiAnalysis).toBe("Hosted explain");

    aiReplyText = "[]";
    await runFix({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", dryRun: true });

    stdout = "";
    aiReplyText = "Hosted audit";
    await runAudit({ cwd, ai: true, json: true });
    expect((JSON.parse(stdout.trim()) as { aiRemediation: string }).aiRemediation).toBe("Hosted audit");

    const creditReqs = requests.filter((r) => r.path === "/credits/consume");
    expect(creditReqs.map((r) => ({ action: r.body.action, count: r.body.count }))).toEqual([
      { action: "explain", count: 1 },
      { action: "fix", count: 3 },
      { action: "audit", count: 2 },
    ]);

    // Adding a BYOK key immediately switches off hosted credit metering.
    requests = [];
    process.env.ANTHROPIC_API_KEY = "sk-ant-override";
    process.env.ANTHROPIC_BASE_URL = baseUrl;
    stdout = "";
    aiReplyText = "BYOK override";
    await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
    expect((JSON.parse(stdout.trim()) as { aiAnalysis: string }).aiAnalysis).toBe("BYOK override");
    expect(requests.filter((r) => r.path.includes("/credits/"))).toHaveLength(0);
  });
});
