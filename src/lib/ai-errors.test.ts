/**
 * BYOK / local-model error messages: each failure must say what is wrong and which environment
 * variable to change, never echo the key, and never tell a user with no quota to "try again".
 */
import { describe, it, expect } from "vitest";
import OpenAI from "openai";
import {
  classifyAIProviderError,
  formatAIProviderError,
  formatMissingAIMessage,
  resolveAIProvider,
  type AIProviderConfig,
} from "./ai.js";

const openai = resolveAIProvider({ OPENAI_API_KEY: "sk-test-SECRET1234567890abcdef" })!;
const anthropic = resolveAIProvider({ ANTHROPIC_API_KEY: "sk-ant-SECRET1234567890abcdef" })!;
const gemini = resolveAIProvider({ GEMINI_API_KEY: "AIzaSECRET1234567890abcdef", GEMINI_MODEL: "gemini-x" })!;
const ollama = resolveAIProvider({ OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_MODEL: "qwen2.5-coder" })!;
const lmstudio = resolveAIProvider({ OPENAI_BASE_URL: "http://localhost:1234/v1", OPENAI_MODEL: "phi" })!;
const hosted = resolveAIProvider({
  UPSHIFT_API_TOKEN: "tok-SECRET1234567890",
  UPSHIFT_AI_URL: "https://ai.upshiftai.dev",
})!;

/** Errors exactly as the openai SDK raises them (status + parsed body). */
function sdkError(status: number, body: Record<string, unknown>) {
  return OpenAI.APIError.generate(status, { error: body }, undefined, new Headers());
}

/** The Anthropic path in completeAI throws `Anthropic API error (STATUS): <body>`. */
function anthropicError(status: number, type: string, message: string): Error {
  return new Error(`Anthropic API error (${status}): ${JSON.stringify({ type: "error", error: { type, message } })}`);
}

describe("resolveAIProvider names the env vars behind each provider", () => {
  it.each([
    [openai, "OPENAI_API_KEY", "OPENAI_MODEL"],
    [anthropic, "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"],
    [gemini, "GEMINI_API_KEY", "GEMINI_MODEL"],
    [ollama, undefined, "OLLAMA_MODEL"],
    [lmstudio, "OPENAI_API_KEY", "OPENAI_MODEL"],
    [hosted, "UPSHIFT_API_TOKEN", "OPENAI_MODEL"],
  ] as Array<[AIProviderConfig, string | undefined, string]>)("%#", (p, keyEnv, modelEnv) => {
    expect(p.keyEnv).toBe(keyEnv);
    expect(p.modelEnv).toBe(modelEnv);
  });
});

describe("classifyAIProviderError", () => {
  it("treats OpenAI's 429 insufficient_quota as quota, not a rate limit", () => {
    const err = sdkError(429, {
      message: "You exceeded your current quota, please check your plan and billing details.",
      type: "insufficient_quota",
      code: "insufficient_quota",
    });
    expect(err.status).toBe(429);
    expect(classifyAIProviderError(err)).toBe("quota");
  });

  it("treats Anthropic's low credit balance (400) as quota", () => {
    const err = anthropicError(
      400,
      "invalid_request_error",
      "Your credit balance is too low to access the Anthropic API."
    );
    expect(classifyAIProviderError(err)).toBe("quota");
  });

  it.each([
    ["openai 401", sdkError(401, { message: "Incorrect API key provided", code: "invalid_api_key" }), "auth"],
    ["anthropic 401", anthropicError(401, "authentication_error", "invalid x-api-key"), "auth"],
    ["openai 403", sdkError(403, { message: "Project does not have access to model" }), "forbidden"],
    ["anthropic 403", anthropicError(403, "permission_error", "no access"), "forbidden"],
    ["openai 404", sdkError(404, { message: "The model `gpt-x` does not exist", code: "model_not_found" }), "model"],
    ["anthropic 404", anthropicError(404, "not_found_error", "model: claude-x"), "model"],
    ["openai 429", sdkError(429, { message: "Rate limit reached", code: "rate_limit_exceeded" }), "rate_limit"],
    ["anthropic 429", anthropicError(429, "rate_limit_error", "slow down"), "rate_limit"],
    ["anthropic 529", anthropicError(529, "overloaded_error", "Overloaded"), "overloaded"],
    ["openai 500", sdkError(500, { message: "The server had an error" }), "server"],
    ["unknown", new Error("something odd"), "unknown"],
  ] as const)("%s -> %s", (_name, err, kind) => {
    expect(classifyAIProviderError(err)).toBe(kind);
  });

  it("does not mistake a number inside a message for an HTTP status", () => {
    expect(classifyAIProviderError(new Error("parsed 4011 tokens"))).toBe("unknown");
    expect(classifyAIProviderError(new Error("retry after 429ms budget"))).toBe("unknown");
  });

  it("finds connection-refused codes on the cause chain (openai SDK and fetch)", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" });
    expect(classifyAIProviderError(new OpenAI.APIConnectionError({ cause: refused }))).toBe("unreachable");
    expect(classifyAIProviderError(new TypeError("fetch failed", { cause: refused }))).toBe("unreachable");
    const dns = Object.assign(new Error("getaddrinfo ENOTFOUND api.example"), { code: "ENOTFOUND" });
    expect(classifyAIProviderError(new TypeError("fetch failed", { cause: dns }))).toBe("unreachable");
  });

  it("recognises timeouts from the SDK and from fetchWithTimeout's AbortSignal", () => {
    expect(classifyAIProviderError(new OpenAI.APIConnectionTimeoutError())).toBe("timeout");
    const abort = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(classifyAIProviderError(abort)).toBe("timeout");
  });
});

describe("formatAIProviderError", () => {
  it("quota: points at billing and does not suggest retrying", () => {
    const msg = formatAIProviderError(
      openai,
      sdkError(429, { message: "You exceeded your current quota", code: "insufficient_quota" })
    );
    expect(msg).toMatch(/OpenAI \(BYOK\) quota exceeded/);
    expect(msg).toMatch(/billing/);
    expect(msg).not.toMatch(/rate limit/i);
  });

  it("quota on Hosted AI points at `upshift credits`", () => {
    const msg = formatAIProviderError(hosted, sdkError(402, { message: "insufficient_quota" }));
    expect(msg).toMatch(/upshift credits/);
  });

  it.each([
    [openai, "OPENAI_API_KEY"],
    [anthropic, "ANTHROPIC_API_KEY"],
    [gemini, "GEMINI_API_KEY"],
    [hosted, "UPSHIFT_API_TOKEN"],
  ])("auth: names the key variable (%#)", (provider, env) => {
    const msg = formatAIProviderError(provider, sdkError(401, { message: "bad key", code: "invalid_api_key" }));
    expect(msg).toContain(`Invalid API key for ${provider.label}`);
    expect(msg).toContain(env);
  });

  it("auth on a local server explains it may need OPENAI_API_KEY", () => {
    const msg = formatAIProviderError(lmstudio, sdkError(401, { message: "unauthorized" }));
    expect(msg).toMatch(/localhost:1234/);
    expect(msg).toMatch(/OPENAI_API_KEY/);
  });

  it("forbidden: names the model and the model variable", () => {
    const msg = formatAIProviderError(anthropic, anthropicError(403, "permission_error", "nope"));
    expect(msg).toContain(`"${anthropic.model}"`);
    expect(msg).toContain("ANTHROPIC_API_KEY");
    expect(msg).toContain("ANTHROPIC_MODEL");
  });

  it.each([
    [gemini, "GEMINI_MODEL", "gemini-x"],
    [anthropic, "ANTHROPIC_MODEL", anthropic.model],
    [lmstudio, "OPENAI_MODEL", "phi"],
  ])("model not found: names the model and %s (%#)", (provider, _env, model) => {
    const msg = formatAIProviderError(provider, sdkError(404, { message: "not found", code: "model_not_found" }));
    expect(msg).toContain(`Model "${model}" was not found`);
    expect(msg).toContain(provider.modelEnv!);
  });

  it("model not found on Ollama suggests `ollama pull`", () => {
    const msg = formatAIProviderError(ollama, sdkError(404, { message: "model 'qwen2.5-coder' not found" }));
    expect(msg).toContain("OLLAMA_MODEL");
    expect(msg).toContain("ollama pull qwen2.5-coder");
  });

  it("unreachable local server asks whether it is running", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const msg = formatAIProviderError(ollama, new OpenAI.APIConnectionError({ cause: refused }));
    expect(msg).toBe(
      "Could not reach Ollama (local) at 127.0.0.1:11434. Is the server running (e.g. `ollama serve`, or LM Studio's local server)?"
    );
  });

  it("unreachable hosted provider mentions network/proxy and the host", () => {
    const dns = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    const msg = formatAIProviderError(anthropic, new TypeError("fetch failed", { cause: dns }));
    expect(msg).toMatch(/Could not reach Anthropic \(BYOK\) \(api\.anthropic\.com\)/);
  });

  it("rate limit and overload say to try again", () => {
    expect(formatAIProviderError(openai, sdkError(429, { message: "Rate limit reached" }))).toMatch(/try again/i);
    expect(formatAIProviderError(anthropic, anthropicError(529, "overloaded_error", "Overloaded"))).toMatch(
      /overloaded/
    );
  });

  it("timeout", () => {
    expect(formatAIProviderError(ollama, new OpenAI.APIConnectionTimeoutError())).toMatch(
      /did not respond in time .*smaller\/faster local model/
    );
  });

  it("never includes the API key, even when the provider echoes it", () => {
    for (const p of [openai, anthropic, gemini, hosted]) {
      const echo = new Error(`weird failure for key ${p.apiKey}`);
      const msg = formatAIProviderError(p, echo);
      expect(msg).not.toContain(p.apiKey);
      expect(msg).toMatch(/^AI request failed/);
    }
  });
});

describe("formatMissingAIMessage", () => {
  it("lists every supported BYOK / local option", () => {
    const msg = formatMissingAIMessage("fixes");
    for (const env of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OLLAMA_HOST", "OPENAI_BASE_URL"]) {
      expect(msg).toContain(env);
    }
    expect(msg).toContain("UPSHIFT_API_TOKEN");
  });
});
