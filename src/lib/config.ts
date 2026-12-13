import { existsSync, readFileSync } from "fs";
import path from "path";

export type UpshiftConfig = {
  // Packages to skip in `upgrade --all*`, `plan` and `scan` (exact names or globs like "@types/*").
  // `exclude` and `ignore` are aliases; both are honoured.
  exclude?: string[];
  ignore?: string[];

  // Default upgrade mode: "all" | "minor" | "patch"
  defaultMode?: "all" | "minor" | "patch";

  // Auto-run tests after upgrade
  autoTest?: boolean;

  // Skip confirmation prompts
  autoConfirm?: boolean;

  // AI settings
  ai?: {
    // Auto-enable AI for explains
    autoEnable?: boolean;
    // Max credits to use per session
    maxCredits?: number;
  };

  // Scan settings
  scan?: {
    // Exclude these packages from scan results
    exclude?: string[];
    // Only show packages above this severity
    minSeverity?: "low" | "moderate" | "high" | "critical";
  };

  // Approval / HITL: require confirmation for risky upgrades (e.g. major)
  approval?: {
    mode?: "prompt" | "none" | "webhook";
    requireFor?: ("major" | "all")[];
    webhookUrl?: string; // POST proposed upgrade; 200 = approve, non-200 = reject
  };

  // Upgrade policy: block upgrades above a risk level (e.g. block high-risk unless approved)
  upgradePolicy?: {
    blockRisk?: ("high" | "medium")[]; // e.g. ["high"] = block high-risk upgrades
  };

  // Registry settings
  registry?: {
    // Custom npm registry URL
    url?: string;
    // Auth token (use env var reference like $NPM_TOKEN)
    token?: string;
  };

  // Test command: run after upgrade; rollback if non-zero. e.g. "pytest", ["poetry", "run", "pytest"], or "npm run build".
  // Works for every ecosystem; Node falls back to the package.json "test" script when unset.
  testCommand?: string | string[];
};

/** Config filenames in precedence order: the first one that exists wins. */
export const CONFIG_FILES = [".upshiftrc.json", ".upshiftrc", "upshift.config.json"] as const;

const DEFAULT_CONFIG: UpshiftConfig = {
  ignore: [],
  defaultMode: "minor",
  autoTest: true,
  autoConfirm: false,
  ai: {
    autoEnable: false,
    maxCredits: 50,
  },
  scan: {
    exclude: [],
    minSeverity: "low",
  },
  approval: {
    mode: "prompt",
    requireFor: ["major"],
    webhookUrl: undefined,
  },
  upgradePolicy: undefined,
};

const configCache = new Map<string, UpshiftConfig>();

export function loadConfig(cwd: string = process.cwd()): UpshiftConfig {
  const resolvedCwd = path.resolve(cwd);
  const cached = configCache.get(resolvedCwd);
  if (cached) return cached;

  for (const filename of CONFIG_FILES) {
    const configPath = path.join(resolvedCwd, filename);
    if (existsSync(configPath)) {
      let parsed: unknown;
      try {
        // Strip a UTF-8 BOM (common from Windows editors) so it doesn't make JSON.parse fail.
        const raw = readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
        parsed = JSON.parse(raw);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`Warning: Failed to parse ${filename}: ${reason} (ignoring this file)`);
        continue;
      }
      if (!isPlainObject(parsed)) {
        console.warn(
          `Warning: Failed to parse ${filename}: expected a JSON object at the top level, got ${describeType(parsed)} (ignoring this file)`
        );
        continue;
      }
      const { config: userConfig, problems } = sanitizeUserConfig(parsed);
      for (const problem of problems) {
        console.warn(`Warning: ${filename}: ${problem} (ignoring this setting)`);
      }
      const merged = mergeConfig(DEFAULT_CONFIG, userConfig);
      configCache.set(resolvedCwd, merged);
      return merged;
    }
  }

  configCache.set(resolvedCwd, DEFAULT_CONFIG);
  return DEFAULT_CONFIG;
}

export function clearConfigCache(): void {
  configCache.clear();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isArrayOf<T extends string>(value: unknown, allowed: readonly T[]): value is T[] {
  return (
    Array.isArray(value) && value.every((v) => typeof v === "string" && (allowed as readonly string[]).includes(v))
  );
}

/**
 * Drop config values whose type would crash or silently misbehave downstream
 * (e.g. `blockRisk: "high"` instead of `["high"]`), reporting each one, while
 * keeping every valid setting. Unknown keys are passed through untouched.
 */
export function sanitizeUserConfig(input: Record<string, unknown>): {
  config: Partial<UpshiftConfig>;
  problems: string[];
} {
  const problems: string[] = [];
  const out: Record<string, unknown> = { ...input };

  const drop = (obj: Record<string, unknown>, key: string, label: string, expected: string) => {
    problems.push(`"${label}" must be ${expected}, got ${describeType(obj[key])}`);
    delete obj[key];
  };
  const check = (
    obj: Record<string, unknown>,
    key: string,
    label: string,
    ok: (v: unknown) => boolean,
    expected: string
  ) => {
    if (obj[key] !== undefined && !ok(obj[key])) drop(obj, key, label, expected);
  };

  check(out, "ignore", "ignore", isStringArray, "an array of strings");
  check(out, "exclude", "exclude", isStringArray, "an array of strings");
  check(out, "autoTest", "autoTest", (v) => typeof v === "boolean", "a boolean");
  check(out, "autoConfirm", "autoConfirm", (v) => typeof v === "boolean", "a boolean");
  check(
    out,
    "testCommand",
    "testCommand",
    (v) => typeof v === "string" || isStringArray(v),
    "a string or an array of strings"
  );

  for (const section of ["ai", "scan", "approval", "upgradePolicy", "registry"] as const) {
    if (out[section] === undefined) continue;
    if (!isPlainObject(out[section])) {
      drop(out, section, section, "an object");
      continue;
    }
    out[section] = { ...(out[section] as Record<string, unknown>) };
  }

  const ai = out.ai as Record<string, unknown> | undefined;
  if (ai) {
    check(ai, "autoEnable", "ai.autoEnable", (v) => typeof v === "boolean", "a boolean");
    check(
      ai,
      "maxCredits",
      "ai.maxCredits",
      (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
      "a non-negative number"
    );
  }

  const scan = out.scan as Record<string, unknown> | undefined;
  if (scan) {
    check(scan, "exclude", "scan.exclude", isStringArray, "an array of strings");
    check(
      scan,
      "minSeverity",
      "scan.minSeverity",
      (v) => typeof v === "string" && ["low", "moderate", "high", "critical"].includes(v),
      'one of "low", "moderate", "high", "critical"'
    );
  }

  const approval = out.approval as Record<string, unknown> | undefined;
  if (approval) {
    check(
      approval,
      "mode",
      "approval.mode",
      (v) => typeof v === "string" && ["prompt", "none", "webhook"].includes(v),
      'one of "prompt", "none", "webhook"'
    );
    check(
      approval,
      "requireFor",
      "approval.requireFor",
      (v) => isArrayOf(v, ["major", "all"] as const),
      'an array containing only "major" and/or "all"'
    );
    check(approval, "webhookUrl", "approval.webhookUrl", (v) => typeof v === "string", "a string");
  }

  const policy = out.upgradePolicy as Record<string, unknown> | undefined;
  if (policy) {
    check(
      policy,
      "blockRisk",
      "upgradePolicy.blockRisk",
      (v) => isArrayOf(v, ["high", "medium"] as const),
      'an array containing only "high" and/or "medium"'
    );
  }

  const registry = out.registry as Record<string, unknown> | undefined;
  if (registry) {
    check(registry, "url", "registry.url", (v) => typeof v === "string", "a string");
    check(registry, "token", "registry.token", (v) => typeof v === "string", "a string");
  }

  return { config: out as Partial<UpshiftConfig>, problems };
}

function mergeConfig(defaults: UpshiftConfig, user: Partial<UpshiftConfig>): UpshiftConfig {
  return {
    ...defaults,
    ...user,
    ai: { ...defaults.ai, ...user.ai },
    scan: { ...defaults.scan, ...user.scan },
    approval: user.approval
      ? {
          ...defaults.approval,
          ...user.approval,
          webhookUrl: user.approval.webhookUrl ?? defaults.approval?.webhookUrl,
        }
      : defaults.approval,
    upgradePolicy: user.upgradePolicy ? { ...defaults.upgradePolicy, ...user.upgradePolicy } : defaults.upgradePolicy,
    registry: user.registry ? { ...defaults.registry, ...user.registry } : defaults.registry,
  };
}

/** Parse a testCommand config value into [command, ...args], or null when unset/empty. */
export function parseTestCommand(tc: string | string[] | undefined): string[] | null {
  if (!tc) return null;
  if (Array.isArray(tc)) return tc.length > 0 ? tc : null;
  const parts = tc.trim().split(/\s+/).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

/**
 * The first pattern matching a package name, or null. A pattern is an exact name or a glob:
 * `*` matches any run of characters (including "/", so "@types/*" works) and `?` one character;
 * everything else is literal.
 */
export function matchPackagePattern(name: string, patterns: readonly string[]): string | null {
  for (const pattern of patterns) {
    if (pattern === name) return pattern;
    // A bare scope ("@types" or "@types/") can't be a package name: it means the whole scope.
    const glob = /^@[^/*?]+\/?$/.test(pattern) ? `${pattern.replace(/\/$/, "")}/*` : pattern;
    if (!glob.includes("*") && !glob.includes("?")) continue;
    let re = "";
    for (const ch of glob) {
      if (ch === "*") re += ".*";
      else if (ch === "?") re += ".";
      else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    if (new RegExp(`^${re}$`).test(name)) return pattern;
  }
  return null;
}

/** True when the config's `exclude` / `ignore` patterns cover `packageName`. */
export function shouldIgnorePackage(config: UpshiftConfig, packageName: string): boolean {
  return matchPackagePattern(packageName, [...(config.exclude ?? []), ...(config.ignore ?? [])]) !== null;
}

export function createConfigTemplate(): string {
  return JSON.stringify(
    {
      $schema: "https://upshiftai.dev/schema/config.json",
      ignore: ["@types/*"],
      defaultMode: "minor",
      autoTest: true,
      autoConfirm: false,
      ai: {
        autoEnable: false,
        maxCredits: 50,
      },
      scan: {
        exclude: [],
        minSeverity: "low",
      },
      approval: {
        mode: "prompt",
        requireFor: ["major"],
        webhookUrl: undefined, // optional: POST upgrade_proposed for HITL; 200 = approve
      },
      upgradePolicy: undefined, // optional: { blockRisk: ["high"] } to block high-risk upgrades
    },
    null,
    2
  );
}
