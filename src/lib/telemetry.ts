/**
 * Anonymous upgrade-outcome telemetry: opt-out policy and a safe sender.
 *
 * The only telemetry Upshift sends is the "confidence signal" posted after
 * `upshift upgrade`: package name, from/to version, outcome, and whether tests
 * passed. See docs/PRIVACY_AND_TELEMETRY.md.
 *
 * Guarantees enforced here:
 *  - Opt-out: DO_NOT_TRACK, UPSHIFT_NO_TELEMETRY, UPSHIFT_TELEMETRY=0, or
 *    `"telemetry": false` in the project's Upshift config file means no request
 *    is made at all.
 *  - Bounded: every telemetry request is aborted after TELEMETRY_TIMEOUT_MS.
 *  - Non-fatal: telemetry never throws or rejects.
 *
 * NOTE: this module must call `globalThis.fetch`, never the bare `fetch`
 * identifier. The production bundle (tsup.config.ts) injects `guardedFetch` in
 * place of the bare `fetch` global, so a bare call here would recurse.
 */
import { existsSync, readFileSync } from "fs";
import path from "path";

/** Hard ceiling on how long a telemetry request may take. */
export const TELEMETRY_TIMEOUT_MS = 1500;

/** Path of the upgrade-outcome endpoint on the Upshift API. */
export const TELEMETRY_PATH = "/api/confidence/signal";

/** Same file names (and order) as src/lib/config.ts. */
const CONFIG_FILES = [".upshiftrc.json", ".upshiftrc", "upshift.config.json"];

type Env = Record<string, string | undefined>;

/** DO_NOT_TRACK convention: any non-empty value except 0/false/no/off opts out. */
function isOptOutValue(raw: string | undefined): boolean {
  if (raw == null) return false;
  const v = raw.trim().toLowerCase();
  if (v === "") return false;
  return !["0", "false", "no", "off"].includes(v);
}

function isFalseValue(raw: string | undefined): boolean {
  if (raw == null) return false;
  return ["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

function configDisablesTelemetry(cwd: string): boolean {
  for (const filename of CONFIG_FILES) {
    const file = path.join(cwd, filename);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { telemetry?: unknown };
      return parsed?.telemetry === false;
    } catch {
      // Unreadable/invalid config: fall through to the next candidate.
    }
  }
  return false;
}

/**
 * Returns why telemetry is disabled, or null if it is enabled.
 * Checked on every send, so changes to the environment take effect immediately.
 */
export function telemetryDisabledReason(env: Env = process.env, cwd: string = process.cwd()): string | null {
  if (isOptOutValue(env.DO_NOT_TRACK)) return "DO_NOT_TRACK";
  if (isOptOutValue(env.UPSHIFT_NO_TELEMETRY)) return "UPSHIFT_NO_TELEMETRY";
  if (isFalseValue(env.UPSHIFT_TELEMETRY)) return "UPSHIFT_TELEMETRY";
  try {
    if (configDisablesTelemetry(cwd)) return "config";
  } catch {
    // Never let config probing break a run.
  }
  return null;
}

export function isTelemetryEnabled(env: Env = process.env, cwd: string = process.cwd()): boolean {
  return telemetryDisabledReason(env, cwd) === null;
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

/**
 * Send a telemetry request with opt-out, timeout and error handling applied.
 * Resolves (never rejects) once the request finishes, fails, or times out.
 */
export async function sendTelemetryRequest(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  if (!isTelemetryEnabled()) return noopResponse(204);
  try {
    const timeout = AbortSignal.timeout(TELEMETRY_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return await globalThis.fetch(input, { ...init, signal });
  } catch {
    // Offline, DNS failure, timeout, abort: telemetry must never fail a run.
    return noopResponse(503);
  }
}

/** Convenience wrapper: POST a JSON payload to `${apiBase}/api/confidence/signal`. */
export async function sendTelemetry(apiBase: string, payload: unknown, token?: string): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch {
    return;
  }
  await sendTelemetryRequest(`${apiBase.replace(/\/+$/, "")}${TELEMETRY_PATH}`, {
    method: "POST",
    headers,
    body,
  });
}

/**
 * Drop-in replacement for `fetch`. Telemetry requests go through
 * `sendTelemetryRequest`; every other request is passed to the real fetch
 * untouched. Injected for the bare `fetch` global by tsup.config.ts.
 */
export function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (isTelemetryRequest(input, init)) return sendTelemetryRequest(input, init);
  return globalThis.fetch(input, init);
}
