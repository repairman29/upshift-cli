import chalk from "chalk";
import ora from "ora";
import { runCommand } from "./exec.js";
import {
  type AIProviderConfig,
  completeAI,
  formatAIProviderError,
  formatMissingAIMessage,
  resolveAIProvider,
} from "./ai.js";
import { BUN_AUDIT_UNSUPPORTED, resolvePackageManager, type PackageManager } from "./package-manager.js";

export type AuditOptions = {
  cwd: string;
  json?: boolean;
  ai?: boolean;
  fix?: boolean;
  provider?: string;
  model?: string;
};

export type Vulnerability = {
  name: string;
  severity: "info" | "low" | "moderate" | "high" | "critical";
  title: string;
  url?: string;
  range: string;
  fixAvailable: boolean;
  fixVersion?: string;
  isDirect: boolean;
};

export type AuditResult = {
  vulnerabilities: Vulnerability[];
  summary: {
    total: number;
    critical: number;
    high: number;
    moderate: number;
    low: number;
    info: number;
  };
  aiRemediation?: string;
};

export async function runAudit(options: AuditOptions): Promise<void> {
  const spinner = ora("Running security audit...").start();

  try {
    const packageManager = resolvePackageManager(options.cwd).pm;

    if (packageManager !== "npm") {
      throw Object.assign(new Error(unsupportedAuditMessage(packageManager)), {
        code: "UNSUPPORTED_PACKAGE_MANAGER",
      });
    }

    const result = await runCommand("npm", ["audit", "--json"], options.cwd, [0, 1, 2]);
    const auditData = parseNpmAudit(result.stdout);

    if (auditData.vulnerabilities.length === 0) {
      spinner.succeed("No vulnerabilities found!");
      // Keep the --json contract: always emit a JSON document, even when the result is empty.
      if (options.json) {
        process.stdout.write(JSON.stringify(auditData, null, 2) + "\n");
      }
      return;
    }

    spinner.succeed(`Found ${auditData.vulnerabilities.length} vulnerabilities`);

    // Get AI remediation if requested (only check AFTER audit finds vulnerabilities)
    if (options.ai) {
      let provider: AIProviderConfig | null;
      try {
        provider = resolveAIProvider(process.env, { provider: options.provider, model: options.model });
      } catch (err) {
        throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), {
          code: "AI_NOT_CONFIGURED",
        });
      }
      if (!provider) {
        auditData.aiRemediation = formatMissingAIMessage("remediation");
      } else {
        const aiSpinner = ora("Generating AI remediation plan...").start();
        try {
          auditData.aiRemediation = await getAIRemediation(auditData, provider);
          aiSpinner.succeed("AI analysis complete");
        } catch (err) {
          aiSpinner.fail("AI analysis failed");
          throw Object.assign(new Error(formatAIProviderError(provider, err)), { code: "AI_PROVIDER_ERROR" });
        }
      }
    }

    // JSON output
    if (options.json) {
      process.stdout.write(JSON.stringify(auditData, null, 2) + "\n");
      return;
    }

    // Human-readable output
    renderAuditResults(auditData);

    // Auto-fix if requested
    if (options.fix) {
      await runAutoFix(options.cwd, auditData);
    }
  } catch (error) {
    spinner.fail("Audit failed");
    throw error;
  }
}

/** Why `upshift audit` cannot run for a non-npm project, and what to run instead. */
export function unsupportedAuditMessage(pm: PackageManager): string {
  if (pm === "bun") return BUN_AUDIT_UNSUPPORTED;
  return `\`upshift audit\` supports npm projects only (detected ${pm}). Run \`${pm} audit\` directly, or \`upshift scan\`, which includes ${pm} audit results.`;
}

const SEVERITIES: ReadonlyArray<Vulnerability["severity"]> = ["info", "low", "moderate", "high", "critical"];

function normalizeSeverity(value: unknown): Vulnerability["severity"] {
  return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value)
    ? (value as Vulnerability["severity"])
    : "info";
}

/**
 * Parse `npm audit --json` (v7+ format) output.
 * - Empty output → empty result.
 * - Non-JSON output or npm's `{ "error": { ... } }` payload (e.g. missing lockfile, registry offline)
 *   → a clear Error instead of a raw SyntaxError or a silent "no vulnerabilities".
 * - Missing/odd fields (`via`, `name`, `severity`, `range`) are tolerated.
 * - Summary counts fall back to counting the parsed vulnerabilities when `metadata` is absent.
 */
export function parseNpmAudit(stdout: string): AuditResult {
  const empty: AuditResult = {
    vulnerabilities: [],
    summary: { total: 0, critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
  };
  if (!stdout.trim()) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("Could not parse `npm audit --json` output (is a package-lock.json present?).");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;

  const data = parsed as {
    error?: { code?: unknown; summary?: unknown };
    vulnerabilities?: Record<
      string,
      {
        name?: string;
        severity?: string;
        via?: Array<string | { title?: string; url?: string }>;
        range?: string;
        fixAvailable?: boolean | { name: string; version: string };
        isDirect?: boolean;
      }
    >;
    metadata?: {
      vulnerabilities?: Record<string, number>;
    };
  };

  if (data.error && typeof data.error === "object") {
    const code = typeof data.error.code === "string" ? `${data.error.code}: ` : "";
    const summary = typeof data.error.summary === "string" && data.error.summary ? data.error.summary : "unknown error";
    throw new Error(`npm audit failed: ${code}${summary}`);
  }

  const vulnerabilities: Vulnerability[] = Object.entries(data.vulnerabilities ?? {})
    .filter(([, v]) => v && typeof v === "object")
    .map(([key, v]) => {
      const via = Array.isArray(v.via) ? v.via : [];
      const fix = v.fixAvailable;
      return {
        name: typeof v.name === "string" && v.name ? v.name : key,
        severity: normalizeSeverity(v.severity),
        title: extractTitle(via),
        url: extractUrl(via),
        range: typeof v.range === "string" ? v.range : "*",
        fixAvailable: Boolean(fix),
        fixVersion: fix && typeof fix === "object" && typeof fix.version === "string" ? fix.version : undefined,
        isDirect: v.isDirect ?? false,
      };
    });

  const counted = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  for (const v of vulnerabilities) counted[v.severity]++;
  const meta = data.metadata?.vulnerabilities;
  const pick = (k: keyof typeof counted) => (meta && typeof meta[k] === "number" ? meta[k] : counted[k]);

  return {
    vulnerabilities,
    summary: {
      total: vulnerabilities.length,
      critical: pick("critical"),
      high: pick("high"),
      moderate: pick("moderate"),
      low: pick("low"),
      info: pick("info"),
    },
  };
}

function extractTitle(via: Array<string | { title?: string }>): string {
  for (const v of via) {
    if (typeof v === "object" && v.title) return v.title;
    if (typeof v === "string") return v;
  }
  return "Unknown vulnerability";
}

function extractUrl(via: Array<string | { url?: string }>): string | undefined {
  for (const v of via) {
    if (typeof v === "object" && v.url) return v.url;
  }
  return undefined;
}

async function getAIRemediation(auditData: AuditResult, provider: AIProviderConfig): Promise<string> {
  const vulnSummary = auditData.vulnerabilities
    .slice(0, 10) // Limit to 10 for token efficiency
    .map(
      (v) =>
        `- ${v.name} (${v.severity}): ${v.title}${v.fixAvailable ? ` [fix: ${v.fixVersion ?? "available"}]` : " [no fix]"}`
    )
    .join("\n");

  const systemPrompt = `You are a security engineer helping developers remediate npm vulnerabilities.
Provide a prioritized remediation plan with specific commands to run.
Focus on:
1. Critical/high vulnerabilities first
2. Direct dependencies over transitive
3. Breaking changes to watch for
4. Alternative packages if no fix exists

Be concise and actionable. Format with clear sections.`;

  const userPrompt = `Analyze these vulnerabilities and provide a remediation plan:

Summary: ${auditData.summary.critical} critical, ${auditData.summary.high} high, ${auditData.summary.moderate} moderate

Vulnerabilities:
${vulnSummary}

Provide:
1. Priority order for fixing
2. Specific npm commands to run
3. Any breaking changes to watch for
4. Alternatives for packages without fixes`;

  const content = await completeAI(provider, {
    systemPrompt,
    userPrompt,
    maxTokens: 1000,
    temperature: 0.3,
  });

  return content || "Unable to generate remediation plan.";
}

function renderAuditResults(auditData: AuditResult): void {
  const { summary, vulnerabilities } = auditData;

  // Summary
  process.stdout.write(chalk.bold("\nVulnerability Summary:\n"));

  if (summary.critical > 0) {
    process.stdout.write(chalk.red(`  Critical: ${summary.critical}\n`));
  }
  if (summary.high > 0) {
    process.stdout.write(chalk.red(`  High:     ${summary.high}\n`));
  }
  if (summary.moderate > 0) {
    process.stdout.write(chalk.yellow(`  Moderate: ${summary.moderate}\n`));
  }
  if (summary.low > 0) {
    process.stdout.write(chalk.gray(`  Low:      ${summary.low}\n`));
  }

  // Detailed list (critical and high only for brevity)
  const important = vulnerabilities.filter((v) => v.severity === "critical" || v.severity === "high");

  if (important.length > 0) {
    process.stdout.write(chalk.bold("\nCritical & High Severity:\n"));

    for (const vuln of important) {
      const severityColor = vuln.severity === "critical" ? chalk.bgRed.white : chalk.red;
      const fixStatus = vuln.fixAvailable
        ? chalk.green(`✔ fix: ${vuln.fixVersion ?? "npm audit fix"}`)
        : chalk.yellow("✖ no fix available");

      process.stdout.write(`\n  ${severityColor(` ${vuln.severity.toUpperCase()} `)} ${chalk.bold(vuln.name)}\n`);
      process.stdout.write(chalk.gray(`    ${vuln.title}\n`));
      process.stdout.write(`    ${fixStatus}\n`);
      if (vuln.url) {
        process.stdout.write(chalk.gray(`    ${vuln.url}\n`));
      }
    }
  }

  // AI Remediation
  if (auditData.aiRemediation) {
    process.stdout.write(chalk.bold.cyan("\n🤖 AI Remediation Plan:\n\n"));
    process.stdout.write(auditData.aiRemediation + "\n");
  }

  // Quick actions
  process.stdout.write(chalk.bold("\nQuick Actions:\n"));
  process.stdout.write(chalk.cyan("  npm audit fix") + "           - Auto-fix compatible updates\n");
  process.stdout.write(chalk.cyan("  npm audit fix --force") + "   - Fix all (may include breaking changes)\n");
  process.stdout.write(
    chalk.cyan("  upshift audit --ai") + "      - Get AI remediation plan (free with your own key/local model)\n"
  );
}

async function runAutoFix(cwd: string, auditData: AuditResult): Promise<void> {
  const fixable = auditData.vulnerabilities.filter((v) => v.fixAvailable);

  if (fixable.length === 0) {
    process.stdout.write(chalk.yellow("\nNo auto-fixable vulnerabilities found.\n"));
    return;
  }

  const spinner = ora(`Fixing ${fixable.length} vulnerabilities...`).start();

  try {
    await runCommand("npm", ["audit", "fix"], cwd);
    spinner.succeed(`Fixed ${fixable.length} vulnerabilities`);
  } catch {
    spinner.fail("Some fixes failed - run `npm audit fix --force` for breaking changes");
  }
}
