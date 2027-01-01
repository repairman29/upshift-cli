import { fetchWithTimeout } from "./http.js";
import { redactError } from "./redact.js";

export type AIProviderKind = "byok" | "local";
export type AIProviderProtocol = "openai" | "anthropic";
export type AIProviderName = "openai" | "anthropic" | "gemini" | "ollama" | "custom";

export const AI_PROVIDER_NAMES: readonly AIProviderName[] = ["openai", "anthropic", "gemini", "ollama", "custom"];

export type AIProviderOverrides = {
  provider?: string;
  model?: string;
};

export type AIProviderConfig = {
  kind: AIProviderKind;
  protocol: AIProviderProtocol;
  /** Always false in v0.6.0+ (Upshift is 100% free and Apache-2.0; BYOK & local AI only). */
  metered: false;
  /** Human-readable provider label for diagnostics and error messages. */
  label: string;
  apiKey: string;
  baseURL: string;
  /** Model identifier; empty string means auto-discover from local `/v1/models` on completion. */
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
export const DEFAULT_OPENAI_MODEL = "gpt-4.1-mini";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-5";
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
export const DEFAULT_OLLAMA_MODEL = "llama3.2";
const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";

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

export function parseAIProviderName(raw: string): AIProviderName {
  const normalized = raw.trim().toLowerCase();
  if ((AI_PROVIDER_NAMES as readonly string[]).includes(normalized)) {
    return normalized as AIProviderName;
  }
  throw new Error(
    `Invalid AI provider "${raw}". Expected one of: ${AI_PROVIDER_NAMES.join(", ")} (via --provider or UPSHIFT_AI_PROVIDER).`
  );
}

/**
 * Resolve the active BYOK or local AI provider from environment variables and optional CLI flags.
 *
 * Precedence when no explicit `--provider` / `UPSHIFT_AI_PROVIDER` override is given:
 * 1. Custom/local OpenAI-compatible `OPENAI_BASE_URL` (LM Studio, Ollama, vLLM, OpenRouter, etc.)
 * 2. `OPENAI_API_KEY` (OpenAI BYOK)
 * 3. `ANTHROPIC_API_KEY` (Anthropic BYOK)
 * 4. `GEMINI_API_KEY` (Gemini BYOK via OpenAI-compatible endpoint)
 * 5. `OLLAMA_HOST` (local Ollama)
 *
 * Returns `null` when no AI provider is configured.
 */
export function resolveAIProvider(
  env: NodeJS.ProcessEnv = process.env,
  overrides: AIProviderOverrides = {}
): AIProviderConfig | null {
  const openaiKey = env.OPENAI_API_KEY?.trim();
  const openaiBase = env.OPENAI_BASE_URL?.trim();
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const ollamaHost = env.OLLAMA_HOST?.trim();
  const localModelEnv = env.UPSHIFT_LOCAL_MODEL?.trim();
  const modelOverride = overrides.model?.trim();

  const rawProvider = overrides.provider?.trim() || env.UPSHIFT_AI_PROVIDER?.trim();
  const explicitProvider = rawProvider ? parseAIProviderName(rawProvider) : undefined;

  const buildCustom = (base: string): AIProviderConfig => {
    const local = isLocalHost(base);
    return {
      kind: local ? "local" : "byok",
      protocol: "openai",
      metered: false,
      label: local ? "Local model" : "OpenAI-compatible (BYOK)",
      apiKey: openaiKey || "local",
      baseURL: base,
      // For local servers without an explicit model, leave empty so completeAI queries /v1/models
      // instead of sending a cloud model ID like gpt-4.1-mini that local servers reject.
      model: modelOverride || env.OPENAI_MODEL?.trim() || (local ? localModelEnv || "" : DEFAULT_OPENAI_MODEL),
      keyEnv: "OPENAI_API_KEY",
      modelEnv: "OPENAI_MODEL",
    };
  };

  const buildOpenAI = (): AIProviderConfig | null => {
    if (!openaiKey) return null;
    return {
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "OpenAI (BYOK)",
      apiKey: openaiKey,
      baseURL: openaiBase || DEFAULT_OPENAI_BASE_URL,
      model: modelOverride || env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL,
      keyEnv: "OPENAI_API_KEY",
      modelEnv: "OPENAI_MODEL",
    };
  };

  const buildAnthropic = (): AIProviderConfig | null => {
    if (!anthropicKey) return null;
    return {
      kind: "byok",
      protocol: "anthropic",
      metered: false,
      label: "Anthropic (BYOK)",
      apiKey: anthropicKey,
      baseURL: env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_ANTHROPIC_BASE_URL,
      model: modelOverride || env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL,
      keyEnv: "ANTHROPIC_API_KEY",
      modelEnv: "ANTHROPIC_MODEL",
    };
  };

  const buildGemini = (): AIProviderConfig | null => {
    if (!geminiKey) return null;
    return {
      kind: "byok",
      protocol: "openai",
      metered: false,
      label: "Gemini (BYOK)",
      apiKey: geminiKey,
      baseURL: env.GEMINI_BASE_URL?.trim() || DEFAULT_GEMINI_BASE_URL,
      model: modelOverride || env.GEMINI_MODEL?.trim() || env.OPENAI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
      keyEnv: "GEMINI_API_KEY",
      modelEnv: "GEMINI_MODEL",
    };
  };

  const buildOllama = (host: string): AIProviderConfig => {
    const baseURL = normalizeOllamaBaseUrl(host);
    const local = isLocalHost(baseURL);
    return {
      kind: local ? "local" : "byok",
      protocol: "openai",
      metered: false,
      label: local ? "Ollama (local)" : "Ollama (remote)",
      apiKey: "ollama",
      baseURL,
      model:
        modelOverride || env.OLLAMA_MODEL?.trim() || localModelEnv || env.OPENAI_MODEL?.trim() || DEFAULT_OLLAMA_MODEL,
      modelEnv: "OLLAMA_MODEL",
    };
  };

  if (explicitProvider) {
    switch (explicitProvider) {
      case "openai":
        return buildOpenAI();
      case "anthropic":
        return buildAnthropic();
      case "gemini":
        return buildGemini();
      case "ollama":
        return buildOllama(ollamaHost || DEFAULT_OLLAMA_HOST);
      case "custom":
        return openaiBase ? buildCustom(openaiBase) : null;
    }
  }

  // 1. Custom / local OpenAI-compatible endpoint (non-OpenAI)
  if (openaiBase && !isOpenAIDefaultHost(openaiBase)) {
    return buildCustom(openaiBase);
  }

  // 2. OpenAI BYOK
  if (openaiKey) return buildOpenAI();

  // 3. Anthropic BYOK
  if (anthropicKey) return buildAnthropic();

  // 4. Gemini BYOK
  if (geminiKey) return buildGemini();

  // 5. Local Ollama
  if (ollamaHost) return buildOllama(ollamaHost);

  return null;
}

/** True when a user-supplied BYOK key or local model is active. */
export function isUnmeteredBYOK(env: NodeJS.ProcessEnv = process.env, overrides: AIProviderOverrides = {}): boolean {
  return resolveAIProvider(env, overrides) !== null;
}

/** Helpful message when no AI provider is configured. */
export function formatMissingAIMessage(feature: string): string {
  return (
    `AI ${feature} unavailable (no AI provider configured).\n` +
    "Bring your own API key or local model (100% free and unmetered):\n" +
    "  export OPENAI_API_KEY=...        # OpenAI (default model: gpt-4.1-mini)\n" +
    "  export ANTHROPIC_API_KEY=...     # Anthropic (default model: claude-sonnet-4-5)\n" +
    "  export GEMINI_API_KEY=...        # Google Gemini (default model: gemini-2.5-flash)\n" +
    "  export OLLAMA_HOST=127.0.0.1:11434 OLLAMA_MODEL=qwen2.5-coder  # local Ollama\n" +
    "  export OPENAI_BASE_URL=http://127.0.0.1:1234/v1 OPENAI_MODEL=...  # LM Studio / vLLM / OpenAI-compatible\n" +
    "  export UPSHIFT_AI_PROVIDER=anthropic  # optional: pick openai | anthropic | gemini | ollama | custom"
  );
}

/** Auto-discover the first loaded model from a local OpenAI-compatible `/v1/models` endpoint. */
export async function discoverLocalModel(provider: AIProviderConfig): Promise<string> {
  const endpoint = `${provider.baseURL.replace(/\/+$/, "")}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider.apiKey) headers["Authorization"] = `Bearer ${provider.apiKey}`;

  const response = await fetchWithTimeout(endpoint, { method: "GET", headers }, 5_000);
  if (response.ok) {
    const data = (await response.json().catch(() => null)) as { data?: Array<{ id?: unknown }> } | null;
    const firstId = data?.data?.find((m) => typeof m?.id === "string" && m.id.trim().length > 0)?.id as
      string | undefined;
    if (firstId) return firstId.trim();
  }

  throw Object.assign(
    new Error(
      `No model configured for ${provider.label} (${provider.baseURL}), and ${endpoint} did not list an active model. ` +
        "Set OPENAI_MODEL or UPSHIFT_LOCAL_MODEL (or pass --model <id>), and make sure a model is loaded in your local server."
    ),
    { status: 404, code: "model_not_found" }
  );
}

/** Execute a chat completion against the resolved AI provider. */
export async function completeAI(provider: AIProviderConfig, request: AICompletionRequest): Promise<string> {
  const model =
    provider.model || (provider.kind === "local" ? await discoverLocalModel(provider) : DEFAULT_OPENAI_MODEL);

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
          model,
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
    model,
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
  const modelName = provider.model || "(unset)";

  switch (classifyAIProviderError(error)) {
    case "quota":
      return `${label} quota exceeded: your provider account has no remaining credit or quota. Check billing with your provider (retrying will not help).`;
    case "auth":
      return local
        ? `${label} at ${host} rejected the request as unauthorized (401). If the server needs a key, set OPENAI_API_KEY.`
        : `Invalid API key for ${label} (401).${keyEnv ? ` Check ${keyEnv}.` : ""}`;
    case "forbidden":
      return `${label} refused access (403): the key${keyEnv ? ` in ${keyEnv}` : ""} is not allowed to use model "${modelName}" or this endpoint.${provider.modelEnv ? ` Check the key's permissions, or set ${provider.modelEnv} to a model it can use.` : ""}`;
    case "model":
      if (!provider.model && local) {
        return message;
      }
      return (
        `Model "${modelName}" was not found at ${label} (${host}).` +
        (provider.modelEnv ? ` Set ${provider.modelEnv} to a model your provider offers` : " Check the model name") +
        (local ? ` (for Ollama: \`ollama pull ${modelName}\`)` : "") +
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
