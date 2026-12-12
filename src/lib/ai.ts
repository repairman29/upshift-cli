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
  /** Environment variable that holds the credential, named in error messages (never its value). */
  keyEnv?: string;
  /** Environment variable that selects the model, named in error messages. */
  modelEnv?: string;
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
      keyEnv: "OPENAI_API_KEY",
      modelEnv: "OPENAI_MODEL",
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
      keyEnv: "OPENAI_API_KEY",
      modelEnv: "OPENAI_MODEL",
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
      keyEnv: "ANTHROPIC_API_KEY",
      modelEnv: "ANTHROPIC_MODEL",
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
      keyEnv: "GEMINI_API_KEY",
      modelEnv: "GEMINI_MODEL",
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
      modelEnv: "OLLAMA_MODEL",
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
      keyEnv: "UPSHIFT_API_TOKEN",
      modelEnv: "OPENAI_MODEL",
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
    "  export GEMINI_API_KEY=...        # Google Gemini\n" +
    "  export OLLAMA_HOST=127.0.0.1:11434 OLLAMA_MODEL=qwen2.5-coder  # local Ollama\n" +
    "  export OPENAI_BASE_URL=http://127.0.0.1:1234/v1 OPENAI_MODEL=...  # LM Studio / vLLM / any OpenAI-compatible server\n" +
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

export type AIProviderErrorKind =
  | "quota"
  | "auth"
  | "forbidden"
  | "model"
  | "rate_limit"
  | "overloaded"
  | "unreachable"
  | "timeout"
  | "server"
  | "unknown";

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/** HTTP status from an openai SDK error (`.status`), or from "... (NNN)" / a leading "NNN " in the message. */
function errorStatus(error: unknown, message: string): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 100 && status < 600) return status;
  const m = /\((\d{3})\)/.exec(message) ?? /^(\d{3})\s/.exec(message);
  return m ? Number(m[1]) : null;
}

/** `code`/`type`/`name` values on the error and its `cause` chain (network errors hide the code there). */
function errorTokens(error: unknown): string[] {
  const tokens: string[] = [];
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === "object" && depth < 5; depth++) {
    const e = cur as { code?: unknown; type?: unknown; name?: unknown; errors?: unknown; cause?: unknown };
    for (const v of [e.code, e.type, e.name]) if (typeof v === "string") tokens.push(v);
    if (Array.isArray(e.errors)) {
      for (const inner of e.errors) {
        const code = (inner as { code?: unknown } | null)?.code;
        if (typeof code === "string") tokens.push(code);
      }
    }
    cur = e.cause;
  }
  return tokens;
}

/** Classify an AI provider failure so callers can explain it (and pick an exit code / colour). */
export function classifyAIProviderError(error: unknown): AIProviderErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  const status = errorStatus(error, message);
  const tokens = errorTokens(error);
  const has = (...names: string[]) => names.some((n) => tokens.includes(n) || message.includes(n));

  // OpenAI reports exhausted quota as HTTP 429, so this must be checked before rate limits.
  if (
    has("insufficient_quota") ||
    /exceeded your current quota|credit balance is too low|billing (?:hard )?limit/i.test(message)
  ) {
    return "quota";
  }
  if (status === 401 || has("invalid_api_key", "authentication_error")) return "auth";
  if (status === 403 || has("permission_error", "PERMISSION_DENIED")) return "forbidden";
  if (status === 404 || has("model_not_found", "not_found_error")) return "model";
  if (status === 429 || has("rate_limit_exceeded", "rate_limit_error")) return "rate_limit";
  if (status === 529 || has("overloaded_error")) return "overloaded";
  if (
    tokens.some(
      (t) => t === "TimeoutError" || t === "AbortError" || t === "APIConnectionTimeoutError" || t === "ETIMEDOUT"
    ) ||
    /timed out/i.test(message)
  ) {
    return "timeout";
  }
  if (tokens.some((t) => UNREACHABLE_CODES.has(t)) || /^(Connection error\.|fetch failed)$/.test(message.trim())) {
    return "unreachable";
  }
  if (status !== null && status >= 500) return "server";
  return "unknown";
}

function endpointHost(provider: AIProviderConfig): string {
  try {
    return new URL(provider.baseURL).host;
  } catch {
    return "its base URL";
  }
}

/**
 * Friendly, secret-redacted explanation of an AI provider failure that names the environment
 * variable to fix (key or model) instead of a generic "check your settings".
 */
export function formatAIProviderError(provider: AIProviderConfig, error: unknown): string {
  const message = redactError(error, [provider.apiKey]);
  const label = provider.label;
  const keyEnv = provider.keyEnv;
  const local = provider.kind === "local";
  const host = endpointHost(provider);

  switch (classifyAIProviderError(error)) {
    case "quota":
      return provider.kind === "hosted"
        ? `${label}: out of hosted credits or quota. Run \`upshift credits\` or use your own key (free & unmetered).`
        : `${label} quota exceeded: your provider account has no remaining credit or quota. Check billing with your provider (retrying will not help).`;
    case "auth":
      return local
        ? `${label} at ${host} rejected the request as unauthorized (401). If the server needs a key, set OPENAI_API_KEY.`
        : `Invalid API key for ${label} (401).${keyEnv ? ` Check ${keyEnv}.` : ""}`;
    case "forbidden":
      return `${label} refused access (403): the key${keyEnv ? ` in ${keyEnv}` : ""} is not allowed to use model "${provider.model}" or this endpoint.${provider.modelEnv ? ` Check the key's permissions, or set ${provider.modelEnv} to a model it can use.` : ""}`;
    case "model":
      return (
        `Model "${provider.model}" was not found at ${label} (${host}).` +
        (provider.modelEnv ? ` Set ${provider.modelEnv} to a model your provider offers` : " Check the model name") +
        (local ? ` (for Ollama: \`ollama pull ${provider.model}\`)` : "") +
        ", or check the base URL."
      );
    case "rate_limit":
      return `${label} rate limit hit (429). Wait a moment and try again.`;
    case "overloaded":
      return `${label} is overloaded right now. Try again in a few minutes.`;
    case "timeout":
      return `${label} did not respond in time (${host}). Try again${local ? ", or use a smaller/faster local model" : ""}.`;
    case "unreachable":
      return local
        ? `Could not reach ${label} at ${host}. Is the server running (e.g. \`ollama serve\`, or LM Studio's local server)?`
        : `Could not reach ${label} (${host}). Check your network/proxy and the base URL.`;
    case "server":
      return `${label} returned a server error. Try again later. (${message})`;
    default:
      return `AI request failed (${label}): ${message}`;
  }
}
