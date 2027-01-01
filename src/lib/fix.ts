import chalk from "chalk";
import ora from "ora";
import { existsSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import semver from "semver";
import { glob } from "glob";
import { createTwoFilesPatch } from "diff";
import { filterFilesInsideRoot } from "./safe-path.js";
import {
  type AIProviderConfig,
  completeAI,
  formatAIProviderError,
  formatMissingAIMessage,
  resolveAIProvider,
} from "./ai.js";
import { emitAuditEvent } from "./audit-log.js";
import { type ASTTransform, canHandleWithAST, applyASTTransformToBuffers } from "./codemod.js";
import { findUncommittedGitFiles } from "./backup.js";
import { loadConfig, parseTestCommand } from "./config.js";
import { fetchWithTimeout } from "./http.js";
import { getTestScript, runTests } from "./package-manager.js";
import { redactText } from "./redact.js";

export type FixOptions = {
  cwd: string;
  packageName: string;
  fromVersion?: string;
  toVersion?: string;
  dryRun?: boolean;
  yes?: boolean;
  force?: boolean;
  json?: boolean;
  /** ast = AST-only, regex = regex/literal-only, auto = AST first, regex fallback */
  mode?: "ast" | "regex" | "auto";
  /** AI provider override: openai | anthropic | gemini | ollama | custom */
  provider?: string;
  /** AI model override */
  model?: string;
  /** Include redacted local import/call-site snippets in the AI prompt (auto-enabled for local models; off by default for cloud BYOK). */
  sendCode?: boolean;
  /** Path to compiler/typecheck/test error output to include (redacted) in the AI prompt. */
  errorFile?: string;
  /** Run tests before asking AI to capture real compiler/test failure output, and verify tests after applying. */
  verify?: boolean;
  /** Snapshot touched files and restore them byte-for-byte (exiting 1) if tests fail after applying fixes. */
  rollbackOnFail?: boolean;
};

export type CodeFix = {
  file: string;
  line: number;
  original: string;
  replacement: string;
  description: string;
  /** How this fix was produced */
  mode: "ast" | "regex" | "literal";
};

/**
 * high      = AST transform + tests passed
 * medium    = AST transform, tests not run (or regex + tests passed)
 * heuristic = regex/literal replacement, review recommended
 */
export type FixConfidence = "high" | "medium" | "heuristic";

export type FixResult = {
  package: string;
  fromVersion: string | null;
  toVersion: string;
  fixes: CodeFix[];
  applied: boolean;
  rolledBack?: boolean;
  confidence?: FixConfidence;
  astFixCount?: number;
  regexFixCount?: number;
};

export type FixErrorCode =
  | "AI_NOT_CONFIGURED"
  | "AI_PROVIDER_ERROR"
  | "AI_BAD_RESPONSE"
  | "DIRTY_WORKTREE"
  | "ERROR_FILE_UNREADABLE"
  | "TESTS_FAILED"
  | "TESTS_FAILED_ROLLED_BACK";

/** An error carrying a stable `code` for the `--json` error document (`{ error: { code, message } }`). */
export class FixError extends Error {
  constructor(
    readonly code: FixErrorCode,
    message: string
  ) {
    super(message);
    this.name = "FixError";
  }
}

export type FixPromptEvidence = {
  changelog?: string | null;
  codeSnippets?: string | null;
  errorOutput?: string | null;
};

const MAX_CHANGELOG_CHARS = 6000;
const MAX_CODE_SNIPPET_CHARS = 4000;
const MAX_ERROR_OUTPUT_CHARS = 4000;

export async function runFix(options: FixOptions): Promise<void> {
  let provider: AIProviderConfig | null;
  try {
    provider = resolveAIProvider(process.env, { provider: options.provider, model: options.model });
  } catch (err) {
    throw new FixError("AI_NOT_CONFIGURED", err instanceof Error ? err.message : String(err));
  }
  if (!provider) {
    throw new FixError("AI_NOT_CONFIGURED", formatMissingAIMessage("fixes"));
  }

  // Validate --error-file upfront before making network or AI calls.
  let errorFileContent: string | null = null;
  if (options.errorFile) {
    const resolvedErrPath = path.resolve(options.cwd, options.errorFile);
    if (!existsSync(resolvedErrPath)) {
      throw new FixError("ERROR_FILE_UNREADABLE", `Error file not found: ${resolvedErrPath}`);
    }
    try {
      errorFileContent = readFileSync(resolvedErrPath, "utf8");
    } catch (err) {
      throw new FixError(
        "ERROR_FILE_UNREADABLE",
        `Could not read error file ${resolvedErrPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const mode = options.mode ?? "auto";
  const spinner = ora({ text: `Analyzing ${options.packageName} upgrade...`, isSilent: Boolean(options.json) }).start();

  try {
    const currentVersion = options.fromVersion ?? getCurrentVersion(options.cwd, options.packageName);
    const targetVersion = options.toVersion ?? (await getLatestVersion(options.cwd, options.packageName));

    const files = await findSourceFiles(options.cwd);
    const originalBuffers = new Map<string, string>();
    for (const file of files) {
      try {
        originalBuffers.set(file, readFileSync(file, "utf8"));
      } catch {
        // skip unreadable file
      }
    }

    spinner.text = "Gathering migration evidence...";
    const changelogEvidence = await fetchChangelogEvidence(
      options.cwd,
      options.packageName,
      currentVersion,
      targetVersion
    );

    // Privacy invariant: cloud BYOK never sends local source code unless --send-code is explicitly passed;
    // local AI providers (Ollama / localhost OPENAI_BASE_URL) stay on-machine so redacted snippets are safe.
    const includeCode = Boolean(options.sendCode) || provider.kind === "local";
    const codeSnippets = includeCode
      ? extractLocalCodeEvidence(options.cwd, options.packageName, originalBuffers)
      : null;

    const verifyErrorOutput = options.verify ? await captureFailingTestOutput(options.cwd) : null;
    const combinedErrors = [errorFileContent, verifyErrorOutput]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join("\n\n");
    const errorOutput = combinedErrors ? redactText(stripAnsi(combinedErrors)).slice(0, MAX_ERROR_OUTPUT_CHARS) : null;

    spinner.text = "Getting AI migration analysis...";
    const patterns = await getAIPatterns(options.packageName, currentVersion, targetVersion, provider, {
      changelog: changelogEvidence,
      codeSnippets,
      errorOutput,
    });

    const emptyResult = (): FixResult => ({
      package: options.packageName,
      fromVersion: currentVersion ?? null,
      toVersion: targetVersion,
      fixes: [],
      applied: false,
      astFixCount: 0,
      regexFixCount: 0,
    });

    if (patterns.length === 0) {
      spinner.succeed("No code changes needed for this upgrade");
      if (options.json) {
        process.stdout.write(JSON.stringify(emptyResult(), null, 2) + "\n");
        return;
      }
      process.stdout.write(
        chalk.green(`\n${options.packageName} ${currentVersion} -> ${targetVersion} requires no code modifications.\n`)
      );
      process.stdout.write(chalk.gray("Run `upshift upgrade " + options.packageName + "` to apply the upgrade.\n"));
      return;
    }

    spinner.text = `Scanning codebase for ${patterns.length} patterns...`;
    const { workingBuffers, fixes, astFixCount, regexFixCount } = await computeBufferFixes(
      originalBuffers,
      patterns,
      mode,
      options.cwd
    );

    spinner.succeed(
      `Found ${fixes.length} code change${fixes.length === 1 ? "" : "s"} needed` +
        (astFixCount > 0 && regexFixCount > 0
          ? ` (${astFixCount} AST, ${regexFixCount} regex)`
          : astFixCount > 0
            ? ` (AST-aware)`
            : ` (pattern-match)`)
    );

    if (fixes.length === 0) {
      if (options.json) {
        process.stdout.write(JSON.stringify(emptyResult(), null, 2) + "\n");
        return;
      }
      process.stdout.write(chalk.green("\nNo matching patterns found in your codebase.\n"));
      process.stdout.write(chalk.gray("Your code may already be compatible, or you're not using the affected APIs.\n"));
      return;
    }

    const changedFiles = [...workingBuffers.keys()].filter((f) => workingBuffers.get(f) !== originalBuffers.get(f));

    // JSON preview output (unless --yes was passed to apply in --json mode)
    if (options.json && !options.yes) {
      const result: FixResult = {
        package: options.packageName,
        fromVersion: currentVersion ?? null,
        toVersion: targetVersion,
        fixes,
        applied: false,
        confidence: astFixCount > 0 && regexFixCount === 0 ? "medium" : "heuristic",
        astFixCount,
        regexFixCount,
      };
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return;
    }

    const byFile = groupByFile(fixes);

    if (!options.json) {
      process.stdout.write(
        chalk.bold(`\nCode changes for ${options.packageName} ${currentVersion ?? "?"} -> ${targetVersion}:\n\n`)
      );

      for (const [file, fileFixes] of Object.entries(byFile)) {
        const relPath = path.relative(options.cwd, file);
        process.stdout.write(chalk.cyan(`${relPath}:\n`));

        for (const fix of fileFixes) {
          const modeTag = fix.mode === "ast" ? chalk.blue(" [AST]") : chalk.gray(" [regex]");
          process.stdout.write(
            chalk.gray(`  Line ${fix.line}:`) + modeTag + " " + chalk.yellow(fix.description) + "\n"
          );
          if (fix.original) {
            process.stdout.write(chalk.red(`    - ${fix.original.trim()}\n`));
          }
          if (fix.replacement) {
            process.stdout.write(chalk.green(`    + ${fix.replacement.trim()}\n`));
          }
        }
        process.stdout.write("\n");
      }
    }

    // Dry run mode: print unified diff computed directly between original disk content and final virtual buffer
    if (options.dryRun) {
      const diffText = buildUnifiedDiffFromBuffers(originalBuffers, workingBuffers, options.cwd);
      if (diffText) {
        process.stdout.write(chalk.bold("\n--- Unified diff (for PR review) ---\n"));
        process.stdout.write(chalk.gray(diffText));
        process.stdout.write(chalk.bold("---\n\n"));
      }

      const confidence: FixConfidence = astFixCount > 0 && regexFixCount === 0 ? "medium" : "heuristic";
      process.stdout.write(chalk.gray("Dry run - no changes applied.\n"));
      if (confidence === "medium") {
        process.stdout.write(chalk.blue("Confidence: medium (AST-aware transforms; run tests after applying).\n"));
      } else {
        process.stdout.write(chalk.yellow("Confidence: heuristic (pattern-match; review recommended).\n"));
      }
      process.stdout.write(chalk.gray("Remove --dry-run to apply these changes.\n"));
      return;
    }

    // Dirty-worktree safety: protect uncommitted git changes in target source files unless --yes / --force
    if (!options.yes && !options.force) {
      const dirtyFiles = findUncommittedGitFiles(options.cwd, changedFiles);
      if (dirtyFiles.length > 0) {
        if (!process.stdin.isTTY) {
          throw new FixError(
            "DIRTY_WORKTREE",
            `Refusing to overwrite uncommitted git changes in ${dirtyFiles.join(", ")}. Commit or stash your changes first, or pass --yes / --force.`
          );
        }
        process.stdout.write(
          chalk.yellow(`Warning: uncommitted git changes will be overwritten in: ${dirtyFiles.join(", ")}\n`)
        );
      }
    }

    // Apply fixes
    if (options.yes || (await confirmApply(fixes.length))) {
      const applySpinner = ora({ text: "Applying fixes...", isSilent: Boolean(options.json) }).start();

      // Snapshot touched files byte-for-byte before writing anything to disk
      const snapshots = new Map<string, Buffer>();
      for (const file of changedFiles) {
        if (existsSync(file)) {
          snapshots.set(file, readFileSync(file));
        }
      }

      try {
        try {
          for (const file of changedFiles) {
            writeFileSync(file, workingBuffers.get(file)!, "utf8");
          }
        } catch (writeErr) {
          for (const [file, originalBytes] of snapshots) {
            try {
              writeFileSync(file, originalBytes);
            } catch {
              // best-effort rollback of partial writes
            }
          }
          throw writeErr;
        }

        applySpinner.succeed(`Applied ${fixes.length} fix${fixes.length === 1 ? "" : "es"}`);

        let confidence: FixConfidence = astFixCount > 0 && regexFixCount === 0 ? "medium" : "heuristic";
        const hasTests = Boolean(parseTestCommand(loadConfig(options.cwd).testCommand) || getTestScript(options.cwd));
        let testsPassed: boolean | null = null;

        if (hasTests) {
          try {
            await runTests(options.cwd);
            testsPassed = true;
            confidence = astFixCount > 0 && regexFixCount === 0 ? "high" : "medium";
          } catch (testErr) {
            testsPassed = false;
            const reason = testErr instanceof Error ? testErr.message : String(testErr);
            if (options.rollbackOnFail) {
              for (const [file, originalBytes] of snapshots) {
                writeFileSync(file, originalBytes);
              }
              await emitAuditEvent("fix", "package", options.packageName, {
                applied: false,
                rolled_back: true,
                tests_passed: false,
                fix_count: fixes.length,
                ast_fix_count: astFixCount,
                regex_fix_count: regexFixCount,
                from_version: currentVersion ?? undefined,
                to_version: targetVersion,
              });
              throw new FixError(
                "TESTS_FAILED_ROLLED_BACK",
                `Tests failed after applying fixes (${reason}); restored ${snapshots.size} modified file(s).`
              );
            }
            await emitAuditEvent("fix", "package", options.packageName, {
              applied: true,
              rolled_back: false,
              tests_passed: false,
              fix_count: fixes.length,
              ast_fix_count: astFixCount,
              regex_fix_count: regexFixCount,
              from_version: currentVersion ?? undefined,
              to_version: targetVersion,
            });
            throw new FixError(
              "TESTS_FAILED",
              `Applied ${fixes.length} fix${fixes.length === 1 ? "" : "es"} to disk (--rollback-on-fail was not set), but project tests failed (${reason}).`
            );
          }
        }

        await emitAuditEvent("fix", "package", options.packageName, {
          applied: true,
          rolled_back: false,
          tests_passed: testsPassed,
          fix_count: fixes.length,
          ast_fix_count: astFixCount,
          regex_fix_count: regexFixCount,
          from_version: currentVersion ?? undefined,
          to_version: targetVersion,
        });

        if (options.json) {
          const result: FixResult = {
            package: options.packageName,
            fromVersion: currentVersion ?? null,
            toVersion: targetVersion,
            fixes,
            applied: true,
            confidence,
            astFixCount,
            regexFixCount,
          };
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
          return;
        }

        if (confidence === "high") {
          process.stdout.write(chalk.green("\n✔ Code updated successfully! Confidence: high (AST + tests passed).\n"));
        } else if (confidence === "medium" && testsPassed) {
          process.stdout.write(
            chalk.green("\n✔ Code updated successfully! Confidence: medium (pattern-match + tests passed).\n")
          );
        } else if (confidence === "medium") {
          process.stdout.write(chalk.green("\n✔ Code updated successfully!\n"));
          process.stdout.write(
            chalk.blue("Confidence: medium (AST-aware transforms applied; run your tests to verify).\n")
          );
        } else {
          process.stdout.write(chalk.green("\n✔ Code updated successfully!\n"));
          process.stdout.write(
            chalk.yellow("Confidence: heuristic (pattern-match; review and run tests recommended).\n")
          );
        }
        process.stdout.write(
          chalk.gray("Next: run `upshift upgrade " + options.packageName + "` to complete the version bump.\n")
        );
      } catch (err) {
        if (!(err instanceof FixError && (err.code === "TESTS_FAILED_ROLLED_BACK" || err.code === "TESTS_FAILED"))) {
          applySpinner.fail("Failed to apply some fixes");
        }
        throw err;
      }
    } else {
      process.stdout.write(chalk.gray("\nNo changes applied.\n"));
    }
  } catch (error) {
    spinner.fail("Fix analysis failed");
    throw error;
  }
}

// ─── Virtual-buffer transformation pipeline ───────────────────────────────────

export type MigrationPattern = {
  pattern: string;
  replacement: string;
  description: string;
  regex?: boolean;
  /** Optional AST transform; if present and valid, used instead of regex/literal */
  astTransform?: ASTTransform;
};

/**
 * Run AST transforms first to produce updated file contents in memory (`workingBuffers`),
 * then run regex/literal replacements sequentially against `workingBuffers` so line insertions
 * from AST imports never shift regex replacement targets and multiple fixes on the same line
 * compose cleanly without clobbering one another.
 */
export async function computeBufferFixes(
  originalBuffers: Map<string, string>,
  patterns: MigrationPattern[],
  mode: "ast" | "regex" | "auto",
  cwd: string
): Promise<{
  workingBuffers: Map<string, string>;
  fixes: CodeFix[];
  astFixCount: number;
  regexFixCount: number;
}> {
  const workingBuffers = new Map<string, string>(originalBuffers);
  const fixes: CodeFix[] = [];
  let astFixCount = 0;
  let regexFixCount = 0;
  const handledByAST = new Set<number>();

  // Pass 1: AST transforms update workingBuffers in memory first
  if (mode !== "regex") {
    for (let idx = 0; idx < patterns.length; idx++) {
      const pattern = patterns[idx];
      if (!pattern.astTransform || !canHandleWithAST(pattern.astTransform)) continue;
      try {
        const astResults = await applyASTTransformToBuffers(workingBuffers, pattern.astTransform, cwd);
        // AST engine evaluated the pattern without error: mark handled even when 0 call sites matched
        // so a broad fallback string (e.g. "ReactDOM.render") never corrupts "ReactDOM.renderToString".
        handledByAST.add(idx);
        const astFixes: CodeFix[] = astResults
          .filter((r) => r.changed)
          .flatMap((r) =>
            r.fixes.map((f) => ({
              file: f.file,
              line: f.line,
              original: f.original,
              replacement: f.replacement,
              description: f.description,
              mode: "ast" as const,
            }))
          );
        if (astFixes.length > 0) {
          fixes.push(...astFixes);
          astFixCount += astFixes.length;
        }
      } catch {
        // AST transform engine threw - fall back to regex in Pass 2
      }
    }
  }

  // Pass 2: Regex / literal patterns operate sequentially on the already-AST-transformed workingBuffers
  if (mode !== "ast") {
    for (let idx = 0; idx < patterns.length; idx++) {
      if (handledByAST.has(idx)) continue;
      const pattern = patterns[idx];
      const patternFixes = applyPatternToWorkingBuffers(workingBuffers, pattern);
      fixes.push(...patternFixes);
      regexFixCount += patternFixes.length;
    }
  }

  return { workingBuffers, fixes, astFixCount, regexFixCount };
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function applyPatternToWorkingBuffers(workingBuffers: Map<string, string>, pattern: MigrationPattern): CodeFix[] {
  const fixes: CodeFix[] = [];

  for (const [file, content] of workingBuffers.entries()) {
    try {
      // Multi-line search/replace operates on the whole virtual buffer directly
      if (pattern.pattern.includes("\n")) {
        if (pattern.regex) {
          const regex = new RegExp(pattern.pattern, "gm");
          const firstMatch = regex.exec(content);
          if (firstMatch) {
            regex.lastIndex = 0;
            const nextContent = content.replace(regex, pattern.replacement);
            if (nextContent !== content) {
              fixes.push({
                file,
                line: lineNumberAtOffset(content, firstMatch.index),
                original: firstMatch[0],
                replacement: firstMatch[0].replace(new RegExp(pattern.pattern, "m"), pattern.replacement),
                description: pattern.description,
                mode: "regex",
              });
              workingBuffers.set(file, nextContent);
            }
          }
        } else {
          const pos = content.indexOf(pattern.pattern);
          if (pos !== -1) {
            const nextContent = content.split(pattern.pattern).join(pattern.replacement);
            if (nextContent !== content) {
              fixes.push({
                file,
                line: lineNumberAtOffset(content, pos),
                original: pattern.pattern,
                replacement: pattern.replacement,
                description: pattern.description,
                mode: "literal",
              });
              workingBuffers.set(file, nextContent);
            }
          }
        }
        continue;
      }

      // Single-line pattern: preserve CRLF vs LF so `$`-anchored regexes work on Windows CRLF files,
      // and mutate lines in place so multiple patterns on the same line compose sequentially.
      const eol = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.split(eol);
      let fileChanged = false;

      if (pattern.regex) {
        const regex = new RegExp(pattern.pattern, "g");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          regex.lastIndex = 0;
          if (regex.test(line)) {
            regex.lastIndex = 0;
            const replacement = line.replace(regex, pattern.replacement);
            if (replacement !== line) {
              fixes.push({
                file,
                line: i + 1,
                original: line,
                replacement,
                description: pattern.description,
                mode: "regex",
              });
              lines[i] = replacement;
              fileChanged = true;
            }
          }
        }
      } else {
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.includes(pattern.pattern)) {
            const replacement = line.split(pattern.pattern).join(pattern.replacement);
            if (replacement !== line) {
              fixes.push({
                file,
                line: i + 1,
                original: line,
                replacement,
                description: pattern.description,
                mode: "literal",
              });
              lines[i] = replacement;
              fileChanged = true;
            }
          }
        }
      }

      if (fileChanged) {
        workingBuffers.set(file, lines.join(eol));
      }
    } catch {
      // Skip invalid regex or unreadable buffer
    }
  }

  return fixes;
}

export function buildUnifiedDiffFromBuffers(
  originalBuffers: Map<string, string>,
  workingBuffers: Map<string, string>,
  cwd: string
): string {
  const chunks: string[] = [];
  for (const [file, newContent] of workingBuffers.entries()) {
    const oldContent = originalBuffers.get(file);
    if (oldContent === undefined || oldContent === newContent) continue;
    const relPath = path.relative(cwd, file);
    const patch = createTwoFilesPatch(relPath, relPath, oldContent, newContent, "before", "after", { context: 3 });
    chunks.push(patch);
  }
  return chunks.join("");
}

// ─── Evidence gathering (changelog, optional code snippets, test errors) ──────

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractGithubOwnerRepo(repoUrl: string | undefined): { owner: string; repo: string } | null {
  if (!repoUrl) return null;
  const match = repoUrl.match(/github\.com[/:]([^/]+)\/([^/.#?]+)/);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

function isReleaseInWindow(tagName: string, fromVersion: string | undefined, toVersion: string): boolean {
  const v = semver.coerce(tagName);
  const to = semver.coerce(toVersion);
  if (!v || !to) return true;
  if (semver.gt(v, to)) return false;
  if (fromVersion) {
    const from = semver.coerce(fromVersion);
    if (from && semver.lte(v, from)) return false;
  }
  return true;
}

/**
 * Best-effort public changelog / GitHub release notes excerpt between `fromVersion` and `toVersion`,
 * redacted and capped to ~6,000 characters. Never throws; returns null when offline.
 */
export async function fetchChangelogEvidence(
  cwd: string,
  packageName: string,
  fromVersion: string | undefined,
  toVersion: string
): Promise<string | null> {
  let repoUrl: string | undefined;

  // 1. Check installed node_modules/<pkg>/package.json first (instant, offline)
  try {
    const localPkgPath = path.join(cwd, "node_modules", packageName, "package.json");
    if (existsSync(localPkgPath)) {
      const localMeta = JSON.parse(readFileSync(localPkgPath, "utf8")) as {
        repository?: string | { url?: string };
        homepage?: string;
      };
      repoUrl =
        (typeof localMeta.repository === "string" ? localMeta.repository : localMeta.repository?.url) ??
        localMeta.homepage;
    }
  } catch {
    // ignore
  }

  // 2. Otherwise query public npm registry metadata
  if (!extractGithubOwnerRepo(repoUrl)) {
    try {
      const encoded = packageName.startsWith("@")
        ? `@${encodeURIComponent(packageName.slice(1))}`
        : encodeURIComponent(packageName);
      const res = await fetchWithTimeout(`https://registry.npmjs.org/${encoded}/latest`, {}, 5_000);
      if (res.ok) {
        const meta = (await res.json()) as {
          repository?: string | { url?: string };
          homepage?: string;
          bugs?: string | { url?: string };
        };
        repoUrl =
          (typeof meta.repository === "string" ? meta.repository : meta.repository?.url) ??
          (meta.homepage?.includes("github.com") ? meta.homepage : undefined) ??
          (typeof meta.bugs === "string" ? meta.bugs : meta.bugs?.url);
      }
    } catch {
      // offline
    }
  }

  const gh = extractGithubOwnerRepo(repoUrl);
  if (!gh) return null;

  const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers["Authorization"] = `Bearer ${process.env.GITHUB_TOKEN}`;

  // 3. Try GitHub Releases API (prefer releases in (fromVersion, toVersion])
  try {
    const res = await fetchWithTimeout(
      `https://api.github.com/repos/${gh.owner}/${gh.repo}/releases?per_page=15`,
      { headers },
      5_000
    );
    if (res.ok) {
      const releases = (await res.json()) as Array<{
        tag_name?: string;
        name?: string;
        body?: string;
        prerelease?: boolean;
      }>;
      if (Array.isArray(releases) && releases.length > 0) {
        const inWindow = releases.filter(
          (r) => !r.prerelease && r.tag_name && isReleaseInWindow(r.tag_name, fromVersion, toVersion)
        );
        const chosen = (inWindow.length > 0 ? inWindow : releases.filter((r) => !r.prerelease)).slice(0, 8);
        const text = chosen
          .map((r) => {
            const title = r.name || r.tag_name || "Release";
            const body = (r.body ?? "").trim();
            return `## ${title}\n${body}`;
          })
          .join("\n\n")
          .trim();
        if (text) {
          return redactText(text).slice(0, MAX_CHANGELOG_CHARS);
        }
      }
    }
  } catch {
    // fall through to raw CHANGELOG.md
  }

  // 4. Fallback: raw CHANGELOG.md from default branch
  try {
    const res = await fetchWithTimeout(
      `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/HEAD/CHANGELOG.md`,
      {},
      5_000
    );
    if (res.ok) {
      const text = (await res.text()).trim();
      if (text) {
        return redactText(text).slice(0, MAX_CHANGELOG_CHARS);
      }
    }
  } catch {
    // offline
  }

  return null;
}

/**
 * Extract redacted +/- 3 line snippets around imports and call sites of `packageName`.
 * Called ONLY when `--send-code` is explicitly passed or `provider.kind === "local"`.
 */
export function extractLocalCodeEvidence(
  cwd: string,
  packageName: string,
  buffers: Map<string, string>
): string | null {
  const escapedPkg = escapeRegExp(packageName);
  const pkgImportRe = new RegExp(`(?:from\\s+|require\\s*\\(\\s*|import\\s*\\(\\s*)["']${escapedPkg}(?:/[^"']*)?["']`);
  const snippets: string[] = [];
  let totalChars = 0;

  for (const [file, content] of buffers.entries()) {
    if (!pkgImportRe.test(content)) continue;
    const lines = content.split("\n");
    const hitLines = new Set<number>();
    const identifiers = new Set<string>();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (pkgImportRe.test(line)) {
        hitLines.add(i);
        // Extract imported identifiers (`import Foo, { a, b as c } from ...` / `const x = require(...)`)
        const defaultMatch = /import\s+([A-Za-z_$][\w$]*)\s*(?:,|from)/.exec(line);
        if (defaultMatch) identifiers.add(defaultMatch[1]);
        const nsMatch = /import\s+\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(line);
        if (nsMatch) identifiers.add(nsMatch[1]);
        const namedMatch = /import\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]+)\}/.exec(line);
        if (namedMatch) {
          for (const part of namedMatch[1].split(",")) {
            const alias = part
              .trim()
              .split(/\s+as\s+/)
              .pop()
              ?.trim();
            if (alias && /^[A-Za-z_$][\w$]*$/.test(alias)) identifiers.add(alias);
          }
        }
        const reqMatch = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(/.exec(line);
        if (reqMatch) identifiers.add(reqMatch[1]);
      }
    }

    if (identifiers.size > 0) {
      const idRe = new RegExp(`\\b(?:${[...identifiers].map(escapeRegExp).join("|")})\\b`);
      for (let i = 0; i < lines.length; i++) {
        if (idRe.test(lines[i])) hitLines.add(i);
      }
    }

    // Expand +/- 3 lines and merge overlapping windows
    const included = new Set<number>();
    for (const h of hitLines) {
      for (let k = Math.max(0, h - 3); k <= Math.min(lines.length - 1, h + 3); k++) {
        included.add(k);
      }
    }
    const sorted = [...included].sort((a, b) => a - b);
    if (sorted.length === 0) continue;

    const relPath = path.relative(cwd, file);
    const blockLines: string[] = [`// ${relPath}`];
    let prev = -2;
    for (const idx of sorted) {
      if (prev >= 0 && idx > prev + 1) blockLines.push("  ...");
      blockLines.push(`${idx + 1}: ${lines[idx]}`);
      prev = idx;
    }
    const snippet = redactText(blockLines.join("\n"));
    if (totalChars + snippet.length > MAX_CODE_SNIPPET_CHARS) {
      const remaining = MAX_CODE_SNIPPET_CHARS - totalChars;
      if (remaining > 80) snippets.push(snippet.slice(0, remaining));
      break;
    }
    snippets.push(snippet);
    totalChars += snippet.length + 2;
  }

  return snippets.length > 0 ? snippets.join("\n\n") : null;
}

async function captureFailingTestOutput(cwd: string): Promise<string | null> {
  const hasTests = Boolean(parseTestCommand(loadConfig(cwd).testCommand) || getTestScript(cwd));
  if (!hasTests) return null;
  try {
    await runTests(cwd);
    return null;
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string };
    return [e.stderr, e.stdout, e.message].filter(Boolean).join("\n").trim() || null;
  }
}

// ─── Version helpers ──────────────────────────────────────────────────────────

function getCurrentVersion(cwd: string, packageName: string): string | undefined {
  const packageJsonPath = path.join(cwd, "package.json");
  if (!existsSync(packageJsonPath)) return undefined;

  const raw = readFileSync(packageJsonPath, "utf8");
  const pkg = JSON.parse(raw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  const version = pkg.dependencies?.[packageName] ?? pkg.devDependencies?.[packageName];
  return version?.replace(/^[\^~]/, "");
}

async function getLatestVersion(cwd: string, packageName: string): Promise<string> {
  const { runCommand } = await import("./exec.js");
  const result = await runCommand("npm", ["view", packageName, "version"], cwd);
  return result.stdout.trim();
}

// ─── AI pattern generation ────────────────────────────────────────────────────

async function getAIPatterns(
  packageName: string,
  fromVersion: string | undefined,
  toVersion: string,
  provider: AIProviderConfig,
  evidence: FixPromptEvidence = {}
): Promise<MigrationPattern[]> {
  const systemPrompt = `You are an expert at npm package migrations. Given a package upgrade and real release/error evidence, identify specific code patterns that need to change.

Return a JSON array of migration patterns. Each pattern must have:
- pattern: the old code pattern to find (simple regex or literal string)
- replacement: the new code to replace it with (use $1, $2 for regex capture groups)
- description: brief explanation of the change
- regex: true if pattern is a regex, false for literal string match

Additionally, if the change can be expressed as a structured AST transform, include an optional "astTransform" field:
{
  "type": one of: "rename-import-source" | "add-named-import" | "remove-named-import" |
                  "rename-named-import" | "rename-member-access" | "replace-member-call",
  "description": "...",
  // rename-import-source:
  "fromModule": "old-module",
  "toModule": "new-module",
  // add-named-import / remove-named-import / rename-named-import:
  "importModule": "from-module",
  "importName": "OriginalName",
  "importAlias": "NewName",   // for rename-named-import only
  // rename-member-access / replace-member-call:
  "objectName": "ObjName",
  "propertyName": "oldMethod",
  "newObjectName": "NewObj",       // optional; defaults to objectName
  "newPropertyName": "newMethod",  // for rename-member-access
  "newExpression": "createRoot({arg1}).render({arg0})", // for replace-member-call; {arg0},{arg1}=original args
  "addImport": { "name": "createRoot", "from": "react-dom/client" }  // optional injection
}

Ground your migration patterns strictly in documented breaking changes (and compiler/test errors when provided). Return 3-10 patterns max, or [] if no code changes are required.
IMPORTANT: Return ONLY the JSON array, no markdown or explanation.`;

  const promptSections: string[] = [
    `Package: ${packageName}`,
    `From version: ${fromVersion ?? "unknown"}`,
    `To version: ${toVersion}`,
  ];

  if (evidence.changelog) {
    promptSections.push(`\nRelease notes / changelog excerpt:\n${evidence.changelog}`);
  }
  if (evidence.errorOutput) {
    promptSections.push(`\nCompiler / test failure output:\n${evidence.errorOutput}`);
  }
  if (evidence.codeSnippets) {
    promptSections.push(`\nLocal import and call-site snippets:\n${evidence.codeSnippets}`);
  }

  promptSections.push("\nWhat code patterns need to change for this upgrade? Include astTransform where applicable.");
  const userPrompt = promptSections.join("\n");

  let content: string;
  try {
    content = await completeAI(provider, {
      systemPrompt,
      userPrompt,
      maxTokens: 2000,
      temperature: 0.2,
    });
  } catch (err) {
    throw new FixError("AI_PROVIDER_ERROR", formatAIProviderError(provider, err));
  }
  return parseAIPatterns(content, provider.label);
}

/**
 * Parse the model's migration patterns. An empty, non-JSON or wrongly shaped reply is an error,
 * never "no code changes needed": that would report success for a fix that was never analysed.
 * A valid empty array `[]` does mean no changes. Entries missing `pattern`/`replacement` are dropped.
 */
export function parseAIPatterns(content: string, label = "AI provider"): MigrationPattern[] {
  const fail = (why: string) =>
    new FixError(
      "AI_BAD_RESPONSE",
      `${label} returned ${why}, so no fixes could be computed. Try again, or use a stronger model.`
    );
  const cleaned = (content ?? "").replace(/```(?:json)?\n?|\n?```/g, "").trim();
  if (!cleaned) throw fail("an empty response");

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw fail(`a response that is not JSON (starts with: ${JSON.stringify(cleaned.slice(0, 80))})`);
  }
  if (!Array.isArray(parsed)) throw fail("JSON that is not an array of patterns");

  const valid = parsed.filter(
    (p): p is MigrationPattern =>
      !!p &&
      typeof p === "object" &&
      typeof (p as MigrationPattern).pattern === "string" &&
      (p as MigrationPattern).pattern !== "" &&
      typeof (p as MigrationPattern).replacement === "string"
  );
  if (parsed.length > 0 && valid.length === 0) throw fail("patterns without `pattern`/`replacement` fields");
  return valid.map((p) => ({ ...p, description: typeof p.description === "string" ? p.description : "" }));
}

// ─── File scanning & formatting ───────────────────────────────────────────────

/**
 * Source files eligible for automated fixes. Files whose real location (after
 * resolving symlinks) is outside `cwd` are excluded so a symlink in the project
 * cannot make `upshift fix` rewrite files elsewhere.
 */
export async function findSourceFiles(cwd: string): Promise<string[]> {
  const patterns = ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs"];
  const ignorePatterns = ["**/node_modules/**", "**/dist/**", "**/build/**", "**/.next/**", "**/coverage/**"];
  const files: string[] = [];

  for (const pattern of patterns) {
    const matches = await glob(pattern, { cwd, absolute: true, ignore: ignorePatterns });
    files.push(...matches);
  }

  return filterFilesInsideRoot(cwd, [...new Set(files)]);
}

function groupByFile(fixes: CodeFix[]): Record<string, CodeFix[]> {
  const groups: Record<string, CodeFix[]> = {};
  for (const fix of fixes) {
    if (!groups[fix.file]) groups[fix.file] = [];
    groups[fix.file].push(fix);
  }
  for (const file of Object.keys(groups)) {
    groups[file].sort((a, b) => a.line - b.line);
  }
  return groups;
}

async function confirmApply(count: number): Promise<boolean> {
  const readline = await import("readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(chalk.yellow(`\nApply ${count} fix${count === 1 ? "" : "es"}? [y/N] `), (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}
