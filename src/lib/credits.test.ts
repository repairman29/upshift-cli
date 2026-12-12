import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, unlinkSync, mkdtempSync } from "fs";
import path from "path";
import os from "os";

// These tests read AND DELETE the credits file at os.homedir()/.upshift/.
// Unredirected, `npm test` would destroy the real credit state of whoever
// runs it. Redirect HOME to a throwaway dir BEFORE anything resolves
// homedir — credits.js reads os.homedir() lazily on each call, and every
// test imports it dynamically after this line runs.
process.env.HOME = mkdtempSync(path.join(os.tmpdir(), "upshift-credits-test-"));

const creditsFile = path.join(os.homedir(), ".upshift", "credits.json");

function cleanCreditsFile() {
  if (existsSync(creditsFile)) {
    try {
      unlinkSync(creditsFile);
    } catch {
      /* ignore */
    }
  }
}

const AI_AND_CREDIT_ENV_VARS = [
  "UPSHIFT_CREDITS_ENDPOINT",
  "UPSHIFT_API_TOKEN",
  "UPSHIFT_ORG",
  "UPSHIFT_CREDITS",
  "UPSHIFT_AI_URL",
  "UPSHIFT_SKIP_CREDITS_FOR_LOCAL_LLM",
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
] as const;

function clearEnv() {
  for (const key of AI_AND_CREDIT_ENV_VARS) {
    delete process.env[key];
  }
}

describe("credits module (local file)", () => {
  beforeEach(() => {
    // Remove cached module state between tests
    vi.resetModules();
    cleanCreditsFile();
    clearEnv();
  });

  afterEach(() => {
    cleanCreditsFile();
    clearEnv();
  });

  it("starts with 10 free credits", async () => {
    const { getCreditBalance } = await import("./credits.js");
    expect(getCreditBalance()).toBe(10);
  });

  it("addCredits increases balance", async () => {
    const { getCreditBalance, addCredits } = await import("./credits.js");
    addCredits(5);
    expect(getCreditBalance()).toBe(15);
  });

  it("resetCredits sets exact balance", async () => {
    const { getCreditBalance, resetCredits } = await import("./credits.js");
    resetCredits(100);
    expect(getCreditBalance()).toBe(100);
  });

  it("consumeCredit reduces balance by 1", async () => {
    const { getCreditBalance, consumeCredit } = await import("./credits.js");
    await consumeCredit("explain_ai");
    expect(getCreditBalance()).toBe(9);
  });

  it("consumeCredit reduces balance by custom count", async () => {
    const { getCreditBalance, consumeCredit } = await import("./credits.js");
    await consumeCredit("fix", 3);
    expect(getCreditBalance()).toBe(7);
  });

  it("consumeCredit calls process.exit(2) when balance insufficient", async () => {
    const { resetCredits, consumeCredit } = await import("./credits.js");
    resetCredits(0);

    const originalExit = process.exit;
    let exitCode: number | undefined;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await consumeCredit("fix", 3);
    } catch {
      // expected
    } finally {
      process.exit = originalExit;
    }

    expect(exitCode).toBe(2);
  });

  it("UPSHIFT_CREDITS env sets initial balance", async () => {
    process.env.UPSHIFT_CREDITS = "50";
    const { getCreditBalance } = await import("./credits.js");
    expect(getCreditBalance()).toBe(50);
    delete process.env.UPSHIFT_CREDITS;
  });
});

describe("credits module (org remote path)", () => {
  beforeEach(() => {
    vi.resetModules();
    cleanCreditsFile();
    clearEnv();
  });

  afterEach(() => {
    cleanCreditsFile();
    clearEnv();
    vi.restoreAllMocks();
  });

  it("calls /credits/consume-org when UPSHIFT_ORG is set", async () => {
    process.env.UPSHIFT_CREDITS_ENDPOINT = "http://localhost:9999";
    process.env.UPSHIFT_API_TOKEN = "test-token";
    process.env.UPSHIFT_ORG = "550e8400-e29b-41d4-a716-446655440000";

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ balance: 99 }), { status: 200 }));

    const { consumeCredit } = await import("./credits.js");
    await consumeCredit("fix", 3);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const callUrl = fetchSpy.mock.calls[0][0] as string;
    expect(callUrl).toContain("/credits/consume-org");

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.org_id).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(body.count).toBe(3);
    expect(body.action).toBe("fix");
  });

  it("falls back to per-user consume when org endpoint returns non-ok", async () => {
    process.env.UPSHIFT_CREDITS_ENDPOINT = "http://localhost:9999";
    process.env.UPSHIFT_API_TOKEN = "test-token";
    process.env.UPSHIFT_ORG = "550e8400-e29b-41d4-a716-446655440000";

    let callCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      callCount++;
      if (String(url).includes("/credits/consume-org")) {
        return new Response(JSON.stringify({ error: "supabase_not_configured" }), { status: 503 });
      }
      return new Response(JSON.stringify({ balance: 9 }), { status: 200 });
    });

    const { consumeCredit } = await import("./credits.js");
    await consumeCredit("explain_ai");

    // Should have tried org endpoint first, then per-user endpoint
    expect(callCount).toBe(2);
  });
});

describe("credits module (Option U2: free & unmetered BYOK / local models)", () => {
  beforeEach(() => {
    vi.resetModules();
    cleanCreditsFile();
    clearEnv();
  });

  afterEach(() => {
    cleanCreditsFile();
    clearEnv();
    vi.restoreAllMocks();
  });

  it.each([
    ["OpenAI BYOK", { OPENAI_API_KEY: "sk-test-byok-key" }],
    ["Anthropic BYOK", { ANTHROPIC_API_KEY: "sk-ant-test-byok-key" }],
    ["Gemini BYOK", { GEMINI_API_KEY: "AIza-test-byok-key" }],
    ["Local OPENAI_BASE_URL (Ollama/LM Studio)", { OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" }],
    ["Local OLLAMA_HOST", { OLLAMA_HOST: "http://127.0.0.1:11434" }],
  ])(
    "%s runs >10 calls with 0 credit deductions, never hits paywall, and makes 0 billing calls",
    async (_label, env) => {
      Object.assign(process.env, env);
      // Even if hosted billing env vars are also present, BYOK/local stays free & unmetered.
      process.env.UPSHIFT_CREDITS_ENDPOINT = "http://localhost:9999";
      process.env.UPSHIFT_API_TOKEN = "test-token";

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`unexpected exit ${code}`);
      }) as never);

      const { getCreditBalance, resetCredits, consumeCredit } = await import("./credits.js");
      // Start with 0 balance to prove paywall is never triggered for BYOK/local.
      resetCredits(0);

      for (let i = 0; i < 15; i++) {
        await consumeCredit("explain", 1);
        await consumeCredit("fix", 3);
        await consumeCredit("audit", 2);
      }

      expect(getCreditBalance()).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    }
  );
});
