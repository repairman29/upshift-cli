import { fetchWithTimeout } from "./http.js";
import { redactError } from "./redact.js";

export type AIProviderKind = "byok" | "local" | "hosted";
export type AIProviderProtocol = "openai" | "anthropic";

export type AIProviderConfig = {
  kind: AIProviderKind;
  protocol: AIProviderProtocol;
  /** True ONLY when using Upshift's optional hosted AI backend (metered by hosted credits). */
  metered: boolean;
  /** Human-readable provider label for diagnostics and error messages. */
  label: string;
  apiKey: string;
  baseURL: string;
  model: string;
};

export type AICompletionRequest = {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  temperature: number;
};

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-5";
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const DEFAULT_OLLAMA_MODEL = "llama3.2";

function parseHostname(urlString: string): string | null {
  try {
    return new URL(urlString).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isLocalHost(urlString: string): boolean {
  const host = parseHostname(urlString);
  if (!host) return false;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".local")
  );
}

function isOpenAIDefaultHost(urlString: string): boolean {
  const host = parseHostname(urlString);
  if (host) return host === "api.openai.com";
  return urlString.toLowerCase().includes("api.openai.com");
}

function isUpshiftHostedUrl(urlString: string, env: NodeJS.ProcessEnv): boolean {
  const host = parseHostname(urlString);
  if (host && (host === "upshiftai.dev" || host.endsWith(".upshiftai.dev"))) {
    return true;
  }
  const upshiftAiUrl = env.UPSHIFT_AI_URL?.trim();
  if (upshiftAiUrl && urlString.replace(/\/+$/, "") === upshiftAiUrl.replace(/\/+$/, "")) {
    return true;
  }
  return false;
}

export function normalizeOllamaBaseUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  if (!trimmed.endsWith("/v1")) {
    trimmed = `${trimmed}/v1`;
  }
  return trimmed;
}

/**
 * Resolve the active AI provider from environment variables.
 *
 * Precedence (Option U2 — Free & Unmetered BYOK / Local first):
 * 1. Custom/local OpenAI-compatible `OPENAI_BASE_URL` (LM Studio, Ollama, vLLM, OpenRouter, etc.) — free & unmetered
 * 2. `OPENAI_API_KEY` (OpenAI BYOK) — free & unmetered
 * 3. `ANTHROPIC_API_KEY` (Anthropic BYOK) — free & unmetered
 * 4. `GEMINI_API_KEY` (Gemini BYOK via OpenAI-compatible endpoint) — free & unmetered
 * 5. `OLLAMA_HOST` (local Ollama) — free & unmetered
 * 6. Optional Upshift Hosted AI (`UPSHIFT_API_TOKEN` + `UPSHIFT_AI_URL`) — metered via hosted credits
 *
 * Returns `null` when no AI provider is configured (callers must NOT deduct credits).
 */
export function resolveAIProvider(env: NodeJS.ProcessEnv = process.env): AIProviderConfig | null {
  const openaiKey = env.OPENAI_API_KEY?.trim();
  const openaiBase = env.OPENAI_BASE_URL?.trim();
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const ollamaHost = env.OLLAMA_HOST?.trim();
  const upshiftToken = env.UPSHIFT_API_TOKEN?.trim();
  const upshiftAiUrl = env.UPSHIFT_AI_URL?.trim();

  // 1. Custom / local OpenAI-compatible endpoint (non-OpenAI, non-Upshift)
  if (openaiBase && !isOpenAIDefaultHost(openaiBase) && !isUpshiftHostedUrl(openaiBase, env)) {
    const local = isLocalHost(openaiBase);
    return {
      kind: local ? "local" : "byok",
      protocol: "openai",
      metered: false,
      label: local ? "Local model" : "OpenAI-compatible (BYOK)",
      apiKey: openaiKey || "local",
      baseURL: openaiBase,
      model: env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL,
    };
  }

  // 2. OpenAI BYOK
  if (openaiKey) {
    return {
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "OpenAI (BYOK)",
      apiKey: openaiKey,
      baseURL: openaiBase || DEFAULT_OPENAI_BASE_URL,
      model: env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL,
    };
  }

  // 3. Anthropic BYOK
  if (anthropicKey) {
    return {
      kind: "byok",
      protocol: "anthropic",
      metered: false,
      label: "Anthropic (BYOK)",
      apiKey: anthropicKey,
      baseURL: env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_ANTHROPIC_BASE_URL,
      model: env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL,
    };
  }

  // 4. Gemini BYOK
  if (geminiKey) {
    return {
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "Gemini (BYOK)",
      apiKey: geminiKey,
      baseURL: env.GEMINI_BASE_URL?.trim() || DEFAULT_GEMINI_BASE_URL,
      model: env.GEMINI_MODEL?.trim() || env.OPENAI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
    };
  }

  // 5. Local Ollama
  if (ollamaHost) {
    return {
      kind: "local",
      protocol: "openai",
      metered: false,
      label: "Ollama (local)",
      apiKey: "ollama",
      baseURL: normalizeOllamaBaseUrl(ollamaHost),
      model: env.OLLAMA_MODEL?.trim() || env.OPENAI_MODEL?.trim() || DEFAULT_OLLAMA_MODEL,
    };
  }

  // 6. Optional Upshift Hosted AI (only path subject to hosted credit metering)
  const hostedBase = upshiftAiUrl || (openaiBase && isUpshiftHostedUrl(openaiBase, env) ? openaiBase : "");
  if (upshiftToken && hostedBase) {
    return {
      kind: "hosted",
      protocol: "openai",
      metered: true,
      label: "Upshift Hosted AI",
      apiKey: upshiftToken,
      baseURL: hostedBase,
      model: env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL,
    };
  }

  return null;
}

/** True when a user-supplied BYOK key or local model is active (free & unmetered). */
export function isUnmeteredBYOK(env: NodeJS.ProcessEnv = process.env): boolean {
  const provider = resolveAIProvider(env);
  return provider !== null && !provider.metered;
}

/** Helpful, Option U2-aligned message when no AI provider is configured. */
export function formatMissingAIMessage(feature: string): string {
  return (
    `AI ${feature} unavailable (no AI provider configured).\n` +
    "Bring your own API key or local model — free & unmetered (no Upshift credits required):\n" +
    "  export OPENAI_API_KEY=...        # OpenAI\n" +
    "  export ANTHROPIC_API_KEY=...     # Anthropic\n" +
    "  export OPENAI_BASE_URL=http://127.0.0.1:11434/v1 OPENAI_MODEL=qwen2.5-coder  # Ollama / LM Studio\n" +
    "Or use optional Upshift Hosted AI: set UPSHIFT_API_TOKEN and UPSHIFT_AI_URL."
  );
}

/** Execute a chat completion against the resolved AI provider. */
export async function completeAI(provider: AIProviderConfig, request: AICompletionRequest): Promise<string> {
  if (provider.protocol === "anthropic") {
    const endpoint = `${provider.baseURL.replace(/\/+$/, "")}/v1/messages`;
    const response = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": provider.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: provider.model,
          max_tokens: request.maxTokens,
          temperature: request.temperature,
          system: request.systemPrompt,
          messages: [{ role: "user", content: request.userPrompt }],
        }),
      },
      60_000
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`Anthropic API error (${response.status}): ${errText || response.statusText}`);
    }

    const data = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    return (data.content ?? [])
      .filter(
        (block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string"
      )
      .map((block) => block.text)
      .join("")
      .trim();
  }

  const { default: OpenAI } = await import("openai");
  const openai = new OpenAI({ apiKey: provider.apiKey, baseURL: provider.baseURL });
  const response = await openai.chat.completions.create({
    model: provider.model,
    messages: [
      { role: "system", content: request.systemPrompt },
      { role: "user", content: request.userPrompt },
    ],
    max_tokens: request.maxTokens,
    temperature: request.temperature,
  });

  return response.choices[0]?.message?.content?.trim() ?? "";
}

/** Friendly, secret-redacted error summary for AI provider failures. */
export function formatAIProviderError(provider: AIProviderConfig, error: unknown): string {
  const message = redactError(error, [provider.apiKey]);
  if (message.includes("401") || message.includes("invalid_api_key") || message.includes("authentication_error")) {
    return `Invalid API key for ${provider.label}. Check your API key environment variable.`;
  }
  if (message.includes("429") || message.includes("rate_limit")) {
    return `${provider.label} rate limit hit. Try again in a moment.`;
  }
  if (message.includes("insufficient_quota")) {
    return `${provider.label} quota exceeded. Check billing with your provider.`;
  }
  return `AI analysis failed (${provider.label}): ${message}`;
}
