/**
 * Strict opt-in telemetry policy and bounded sender.
 *
 * Telemetry is OFF by default (`false`). Upshift makes zero telemetry or remote
 * confidence requests unless ALL of the following hold:
 *  1. The user explicitly opts in via `UPSHIFT_TELEMETRY=1` / `"true"` OR
 *     `"telemetry": true` in `.upshiftrc.json` / `.upshiftrc` / `upshift.config.json`.
 *  2. `UPSHIFT_API_URL` is explicitly configured to a valid http(s) URL.
 *  3. `DO_NOT_TRACK`, `UPSHIFT_NO_TELEMETRY`, and `CI` are NOT set.
 *  4. The project's `package.json` does NOT have `"private": true`.
 *  5. The package is NOT a scoped package (`@scope/*`) in a project configured
 *     with a custom registry.
 *
 * Guarantees enforced here:
 *  - Default-off: without explicit opt-in + `UPSHIFT_API_URL`, zero calls leave the machine.
 *  - Bounded: every telemetry request is aborted after TELEMETRY_TIMEOUT_MS.
 *  - Non-fatal: telemetry never throws or rejects.
 */
import { existsSync, readFileSync } from "fs";
import path from "path";

/** Hard ceiling on how long a telemetry request may take. */
export const TELEMETRY_TIMEOUT_MS = 1500;

/** Path of the upgrade-outcome endpoint on a self-hosted Upshift API. */
export const TELEMETRY_PATH = "/api/confidence/signal";

/** Same file names (and order) as src/lib/config.ts. */
const CONFIG_FILES = [".upshiftrc.json", ".upshiftrc", "upshift.config.json"];

const PUBLIC_REGISTRY_HOSTS = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);

type Env = Record<string, string | undefined>;

/** DO_NOT_TRACK / CI convention: any non-empty value except 0/false/no/off is truthy. */
function isTruthyFlag(raw: string | undefined): boolean {
  if (raw == null) return false;
  const v = raw.trim().toLowerCase();
  if (v === "") return false;
  return !["0", "false", "no", "off"].includes(v);
}

function isExplicitOptIn(raw: string | undefined): boolean {
  if (raw == null) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true";
}

function isExplicitOptOut(raw: string | undefined): boolean {
  if (raw == null) return false;
  return ["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

function readConfigTelemetry(cwd: string): boolean | undefined {
  for (const filename of CONFIG_FILES) {
    const file = path.join(cwd, filename);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as {
        telemetry?: unknown;
      };
      if (typeof parsed?.telemetry === "boolean") return parsed.telemetry;
    } catch {
      // Unreadable/invalid config: fall through to the next candidate.
    }
  }
  return undefined;
}

function isValidHttpUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isCustomRegistryUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw.trim());
    return !PUBLIC_REGISTRY_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isPrivateProject(cwd: string): boolean {
  const pkgPath = path.join(cwd, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, "")) as {
      private?: unknown;
    };
    return parsed?.private === true;
  } catch {
    return false;
  }
}

/** True when the project or environment configures a non-public npm/Yarn registry. */
export function hasCustomRegistry(cwd: string, env: Env = process.env): boolean {
  if (isCustomRegistryUrl(env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY)) return true;

  // Check .upshiftrc.json registry.url
  for (const filename of CONFIG_FILES) {
    const file = path.join(cwd, filename);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as {
        registry?: { url?: unknown };
      };
      if (typeof parsed?.registry?.url === "string" && isCustomRegistryUrl(parsed.registry.url)) {
        return true;
      }
    } catch {
      // ignore
    }
  }

  // Check package.json publishConfig.registry
  const pkgPath = path.join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, "")) as {
        publishConfig?: { registry?: unknown };
      };
      if (typeof parsed?.publishConfig?.registry === "string" && isCustomRegistryUrl(parsed.publishConfig.registry)) {
        return true;
      }
    } catch {
      // ignore
    }
  }

  // Check .npmrc (registry=... or @scope:registry=...)
  const npmrcPath = path.join(cwd, ".npmrc");
  if (existsSync(npmrcPath)) {
    try {
      const text = readFileSync(npmrcPath, "utf8");
      for (const m of text.matchAll(/^\s*(?:@[\w.-]+:)?registry\s*=\s*["']?(https?:\/\/[^"'\s#;]+)/gim)) {
        if (isCustomRegistryUrl(m[1])) return true;
      }
    } catch {
      // ignore
    }
  }

  // Check .yarnrc.yml (npmRegistryServer:)
  const yarnrcPath = path.join(cwd, ".yarnrc.yml");
  if (existsSync(yarnrcPath)) {
    try {
      const text = readFileSync(yarnrcPath, "utf8");
      for (const m of text.matchAll(/npmRegistryServer:\s*["']?(https?:\/\/[^"'\s#]+)/gim)) {
        if (isCustomRegistryUrl(m[1])) return true;
      }
    } catch {
      // ignore
    }
  }

  return false;
}

/**
 * Returns why telemetry is disabled, or null if it is enabled.
 * Telemetry is OFF by default (`"default_off"`).
 */
export function telemetryDisabledReason(
  env: Env = process.env,
  cwd: string = process.cwd(),
  packageName?: string
): string | null {
  if (isTruthyFlag(env.DO_NOT_TRACK)) return "DO_NOT_TRACK";
  if (isTruthyFlag(env.UPSHIFT_NO_TELEMETRY)) return "UPSHIFT_NO_TELEMETRY";
  if (isTruthyFlag(env.CI)) return "CI";
  if (isExplicitOptOut(env.UPSHIFT_TELEMETRY)) return "UPSHIFT_TELEMETRY";

  let configTelemetry: boolean | undefined;
  try {
    configTelemetry = readConfigTelemetry(cwd);
  } catch {
    configTelemetry = undefined;
  }
  if (configTelemetry === false) return "config";

  const optedIn = isExplicitOptIn(env.UPSHIFT_TELEMETRY) || configTelemetry === true;
  if (!optedIn) return "default_off";

  if (!isValidHttpUrl(env.UPSHIFT_API_URL)) return "missing_api_url";

  try {
    if (isPrivateProject(cwd)) return "private_package";
    if (packageName?.startsWith("@") && hasCustomRegistry(cwd, env)) {
      return "scoped_custom_registry";
    }
  } catch {
    // Never let file probing break a run.
  }

  return null;
}

export function isTelemetryEnabled(env: Env = process.env, cwd: string = process.cwd(), packageName?: string): boolean {
  return telemetryDisabledReason(env, cwd, packageName) === null;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** True for a POST to the upgrade-outcome telemetry endpoint. */
export function isTelemetryRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  let pathname: string;
  try {
    pathname = new URL(requestUrl(input)).pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
  if (!pathname.endsWith(TELEMETRY_PATH)) return false;
  const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")) || "GET";
  return method.toUpperCase() === "POST";
}

/** Response handed back when telemetry is skipped or fails; callers ignore it. */
function noopResponse(status: number): Response {
  return new Response(null, { status });
}

export type TelemetryRequestContext = {
  env?: Env;
  cwd?: string;
  packageName?: string;
};

/**
 * Send a telemetry request with opt-in, timeout and error handling applied.
 * Resolves (never rejects) once the request finishes, fails, or times out.
 */
export async function sendTelemetryRequest(
  input: RequestInfo | URL,
  init: RequestInit = {},
  ctx: TelemetryRequestContext = {}
): Promise<Response> {
  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();
  if (!isTelemetryEnabled(env, cwd, ctx.packageName)) return noopResponse(204);
  try {
    const timeout = AbortSignal.timeout(TELEMETRY_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return await globalThis.fetch(input, { ...init, signal });
  } catch {
    // Offline, DNS failure, timeout, abort: telemetry must never fail a run.
    return noopResponse(503);
  }
}

/** Convenience wrapper: POST a JSON payload to `${apiBase}/api/confidence/signal` when opted in. */
export async function sendTelemetry(
  apiBase: string,
  payload: unknown,
  ctxOrToken?: TelemetryRequestContext | string
): Promise<void> {
  const ctx: TelemetryRequestContext = typeof ctxOrToken === "string" || ctxOrToken === undefined ? {} : ctxOrToken;
  const pkgName =
    ctx.packageName ??
    (payload && typeof payload === "object" && typeof (payload as { package?: unknown }).package === "string"
      ? (payload as { package: string }).package
      : undefined);

  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();
  if (!apiBase || !isTelemetryEnabled(env, cwd, pkgName)) return;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (typeof ctxOrToken === "string" && ctxOrToken) {
    headers["Authorization"] = `Bearer ${ctxOrToken}`;
  }
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch {
    return;
  }
  await sendTelemetryRequest(
    `${apiBase.replace(/\/+$/, "")}${TELEMETRY_PATH}`,
    {
      method: "POST",
      headers,
      body,
    },
    { env, cwd, packageName: pkgName }
  );
}
