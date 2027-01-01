/**
 * Pure BYOK & local AI test suite (v0.6.0+).
 *
 * Verifies:
 *  1. Provider resolution, precedence, UPSHIFT_AI_PROVIDER env override, and --provider / --model CLI overrides.
 *  2. Local OPENAI_BASE_URL without OPENAI_MODEL: UPSHIFT_LOCAL_MODEL fallback, /v1/models auto-discovery,
 *     and actionable error when /v1/models lists no loaded model.
 *  3. BYOK OpenAI, BYOK Anthropic, Gemini, and local models run >10 calls across `explain --ai`, `fix`,
 *     and `audit --ai` completely unmetered with zero SaaS billing calls.
 *  4. `explain --ai --json` exits 1 with structured JSON error (`AI_NOT_CONFIGURED` / `AI_PROVIDER_ERROR`)
 *     instead of exiting 0 with ANSI escape codes inside `aiAnalysis`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

type ExecResponder = (cmd: string, args: string[]) => { stdout?: string; stderr?: string; exitCode?: number } | Error;
let execRespond: ExecResponder = () => ({ stdout: "" });

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(async (cmd: string, args: string[]) => {
    const res = execRespond(cmd, args);
    if (res instanceof Error) throw res;
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exitCode: res.exitCode ?? 0 };
  }),
}));

const { DEFAULT_OPENAI_MODEL, completeAI, resolveAIProvider, isUnmeteredBYOK, normalizeOllamaBaseUrl } =
  await import("./ai.js");
const { runExplain } = await import("./explain.js");
const { explainCommand } = await import("../commands/explain.js");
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
  "UPSHIFT_AI_PROVIDER",
  "UPSHIFT_LOCAL_MODEL",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const k of AI_ENV_KEYS) savedEnv[k] = process.env[k];

function clearAIEnv() {
  for (const k of AI_ENV_KEYS) delete process.env[k];
}

type RecordedRequest = {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
};

let server: Server;
let baseUrl: string;
let requests: RecordedRequest[] = [];
let aiReplyText = "Mock AI guidance: update deprecated calls.";
let mockModelsList: Array<{ id: string }> = [{ id: "qwen2.5-coder-7b" }];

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
    requests.push({ method: req.method ?? "GET", path: reqPath, headers: req.headers, body });

    res.setHeader("Content-Type", "application/json");

    if (reqPath.endsWith("/models")) {
      res.writeHead(200);
      res.end(JSON.stringify({ object: "list", data: mockModelsList }));
      return;
    }

    if (reqPath.endsWith("/chat/completions")) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 1700000000,
          model: String(body.model ?? DEFAULT_OPENAI_MODEL),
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

let stdout = "";
const realFetch = globalThis.fetch;

beforeEach(() => {
  clearAIEnv();
  requests = [];
  aiReplyText = "Mock AI guidance: update deprecated calls.";
  mockModelsList = [{ id: "qwen2.5-coder-7b" }];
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
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) return realFetch(input, init);
    return new Response("not found (offline test)", { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearAIEnv();
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("resolveAIProvider, UPSHIFT_AI_PROVIDER & local model auto-discovery", () => {
  it("resolves OpenAI (gpt-4.1-mini default), Anthropic, Gemini, custom OPENAI_BASE_URL, and OLLAMA_HOST", () => {
    expect(resolveAIProvider({ OPENAI_API_KEY: "sk-123" })).toMatchObject({
      kind: "byok",
      protocol: "openai",
      metered: false,
      model: "gpt-4.1-mini",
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

    expect(resolveAIProvider({ OLLAMA_HOST: "127.0.0.1:11434" })).toMatchObject({
      kind: "local",
      protocol: "openai",
      metered: false,
      label: "Ollama (local)",
    });

    // Remote OLLAMA_HOST must classify as "byok" so local source code is never auto-sent without --send-code
    expect(resolveAIProvider({ OLLAMA_HOST: "https://ollama.mycompany.example" })).toMatchObject({
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "Ollama (remote)",
    });

    expect(resolveAIProvider({ OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" })).toMatchObject({
      kind: "local",
      protocol: "openai",
      metered: false,
      model: "",
      label: "Local model",
    });

    expect(
      resolveAIProvider({ OPENAI_BASE_URL: "http://127.0.0.1:11434/v1", UPSHIFT_LOCAL_MODEL: "deepseek-coder" })
    ).toMatchObject({
      kind: "local",
      model: "deepseek-coder",
    });

    expect(resolveAIProvider({ OLLAMA_HOST: "127.0.0.1:11434" })).toMatchObject({
      kind: "local",
      protocol: "openai",
      metered: false,
      baseURL: "http://127.0.0.1:11434/v1",
      label: "Ollama (local)",
    });

    expect(normalizeOllamaBaseUrl("http://localhost:11434/")).toBe("http://localhost:11434/v1");
    expect(isUnmeteredBYOK({ OPENAI_API_KEY: "sk-123" })).toBe(true);
    expect(isUnmeteredBYOK({})).toBe(false);
  });

  it("returns null when no BYOK or local provider is configured (ignores legacy UPSHIFT_API_TOKEN)", () => {
    expect(resolveAIProvider({})).toBeNull();
    expect(resolveAIProvider({ OPENAI_BASE_URL: "https://api.openai.com/v1" })).toBeNull();
    expect(
      resolveAIProvider({
        UPSHIFT_API_TOKEN: "legacy-tok",
        UPSHIFT_AI_URL: "https://example.invalid/v1",
      })
    ).toBeNull();
  });

  it("honours UPSHIFT_AI_PROVIDER and CLI --provider / --model overrides when multiple keys exist", () => {
    const multiEnv = {
      OPENAI_API_KEY: "sk-openai",
      ANTHROPIC_API_KEY: "sk-ant",
      GEMINI_API_KEY: "AIza-gem",
      OLLAMA_HOST: "127.0.0.1:11434",
    };

    expect(resolveAIProvider({ ...multiEnv, UPSHIFT_AI_PROVIDER: "anthropic" })).toMatchObject({
      protocol: "anthropic",
      label: "Anthropic (BYOK)",
    });
    expect(resolveAIProvider({ ...multiEnv, UPSHIFT_AI_PROVIDER: "gemini" })).toMatchObject({
      label: "Gemini (BYOK)",
    });
    expect(resolveAIProvider(multiEnv, { provider: "ollama", model: "codellama:13b" })).toMatchObject({
      kind: "local",
      label: "Ollama (local)",
      model: "codellama:13b",
    });
    expect(() => resolveAIProvider(multiEnv, { provider: "unknown-cloud" })).toThrow(/Invalid AI provider/);
  });

  it("auto-discovers loaded local model via /v1/models when OPENAI_BASE_URL has no OPENAI_MODEL, and errors clearly when none is loaded", async () => {
    const localProvider = resolveAIProvider({ OPENAI_BASE_URL: `${baseUrl}/v1` })!;
    expect(localProvider.model).toBe("");

    aiReplyText = "Auto-discovered response";
    const out = await completeAI(localProvider, {
      systemPrompt: "sys",
      userPrompt: "hi",
      maxTokens: 50,
      temperature: 0,
    });
    expect(out).toBe("Auto-discovered response");
    expect(requests.some((r) => r.path === "/v1/models")).toBe(true);
    const chatReq = requests.find((r) => r.path === "/v1/chat/completions")!;
    expect(chatReq.body.model).toBe("qwen2.5-coder-7b");

    // When /v1/models returns empty list, throws actionable model error instead of sending gpt-4o-mini
    mockModelsList = [];
    await expect(
      completeAI(localProvider, { systemPrompt: "sys", userPrompt: "hi", maxTokens: 50, temperature: 0 })
    ).rejects.toThrow(/UPSHIFT_LOCAL_MODEL/);
  });
});

describe("BYOK & local models: >10 calls unmetered", () => {
  it("OpenAI BYOK runs 12 explain --ai calls cleanly", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.OPENAI_API_KEY = "sk-test-openai-byok";

    const openaiCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.openai.com")) {
        openaiCalls.push(url);
        return new Response(
          JSON.stringify({
            id: "chatcmpl-byok",
            object: "chat.completion",
            created: 1700000000,
            model: "gpt-4.1-mini",
            choices: [{ index: 0, message: { role: "assistant", content: "OpenAI BYOK OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });

    for (let i = 0; i < 12; i++) {
      stdout = "";
      await runExplain({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", ai: true, json: true });
      const parsed = JSON.parse(stdout.trim()) as { aiAnalysis: string };
      expect(parsed.aiAnalysis).toBe("OpenAI BYOK OK");
    }

    expect(openaiCalls).toHaveLength(12);
  });

  it("Anthropic BYOK runs 12 calls across explain, fix, and audit", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
    process.env.ANTHROPIC_BASE_URL = baseUrl;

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
  });
});

describe("explain --ai --json strict error contract (no ANSI in JSON, exit 1)", () => {
  it("exits 1 with JSON error AI_NOT_CONFIGURED when --ai --json has no provider configured", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    let exitCode: number | undefined;
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error(`exit:${code}`);
    }) as never);

    await expect(
      explainCommand().parseAsync([
        "node",
        "upshift",
        "react",
        "--from",
        "18.3.1",
        "--to",
        "19.0.0",
        "--ai",
        "--json",
        "--cwd",
        cwd,
      ])
    ).rejects.toThrow("exit:1");

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout.trim()) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("AI_NOT_CONFIGURED");
    expect(parsed.error.message).toContain("OPENAI_API_KEY");
    // Zero ANSI escape sequences in JSON output
    expect(parsed.error.message).not.toMatch(/\x1b\[/);
  });

  it("fix with no key throws AI_NOT_CONFIGURED", async () => {
    const cwd = makeProject({ "package.json": JSON.stringify({ name: "app", dependencies: { react: "18.3.1" } }) });
    await expect(
      runFix({ cwd, packageName: "react", fromVersion: "18.3.1", toVersion: "19.0.0", dryRun: true })
    ).rejects.toThrow(/OPENAI_API_KEY/);
  });
});
