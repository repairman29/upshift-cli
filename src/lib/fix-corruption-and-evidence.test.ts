import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

type ExecResponder = (
  cmd: string,
  args: string[],
  cwd: string
) => { stdout?: string; stderr?: string; exitCode?: number } | Error;
let execRespond: ExecResponder = () => ({ stdout: "" });

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(async (cmd: string, args: string[], cwd: string) => {
    const res = execRespond(cmd, args, cwd);
    if (res instanceof Error) throw res;
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exitCode: res.exitCode ?? 0 };
  }),
}));

const aiPrompts: Array<{ systemPrompt: string; userPrompt: string }> = [];
let aiResponseText = "[]";

vi.mock("./ai.js", async (orig) => {
  const actual = await orig<typeof import("./ai.js")>();
  return {
    ...actual,
    completeAI: vi.fn(async (_provider, req) => {
      aiPrompts.push({ systemPrompt: req.systemPrompt, userPrompt: req.userPrompt });
      return aiResponseText;
    }),
  };
});

const { runFix, FixError } = await import("./fix.js");
const { clearConfigCache } = await import("./config.js");

let dir: string;
let stdout: string;

beforeEach(() => {
  clearConfigCache();
  aiPrompts.length = 0;
  aiResponseText = "[]";
  execRespond = () => ({ stdout: "" });
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-fix-evidence-"));
  stdout = "";
  vi.stubEnv("OPENAI_API_KEY", "sk-test-cloud-byok-key-1234567890");
  vi.stubEnv("OPENAI_BASE_URL", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("OLLAMA_HOST", "");
  vi.stubEnv("UPSHIFT_AI_PROVIDER", "");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("not found", { status: 404 }))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("upshift fix: virtual-buffer AST + regex composition (zero line-shift corruption)", () => {
  it("merges an AST import insertion at line 1 with a regex/literal replacement lower in the same file cleanly", async () => {
    const initialSource = [
      "import React from 'react';",
      "import ReactDOM from 'react-dom';",
      "",
      "const label = LegacyApi.formatTitle('Hello');",
      "ReactDOM.render(<App title={label} />, document.getElementById('root'));",
      "",
    ].join("\n");

    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { "react-dom": "18.3.1" } })
    );
    const appFile = path.join(dir, "App.tsx");
    writeFileSync(appFile, initialSource, "utf8");

    // Pattern 1: AST transform that replaces ReactDOM.render AND injects `import { createRoot } from "react-dom/client"`
    // near the top of the file (shifting subsequent line numbers down by 1).
    // Pattern 2: Literal/regex replacement targeting `LegacyApi.formatTitle` on what WAS line 4 before the import insertion!
    aiResponseText = JSON.stringify([
      {
        pattern: "ReactDOM.render",
        replacement: "createRoot",
        description: "Migrate ReactDOM.render to createRoot",
        astTransform: {
          type: "replace-member-call",
          description: "Migrate ReactDOM.render to createRoot",
          objectName: "ReactDOM",
          propertyName: "render",
          newExpression: "createRoot({arg1}).render({arg0})",
          addImport: { name: "createRoot", from: "react-dom/client" },
        },
      },
      {
        pattern: "LegacyApi.formatTitle(",
        replacement: "ModernApi.renderHeading(",
        description: "Replace deprecated LegacyApi.formatTitle",
        regex: false,
      },
    ]);

    // 1. Verify --dry-run produces an exact unified diff without mutating disk
    await runFix({
      cwd: dir,
      packageName: "react-dom",
      fromVersion: "18.3.1",
      toVersion: "19.0.0",
      dryRun: true,
    });

    expect(readFileSync(appFile, "utf8")).toBe(initialSource);
    expect(stdout).toContain('+import { createRoot } from "react-dom/client";');
    expect(stdout).toContain("+const label = ModernApi.renderHeading('Hello');");
    expect(stdout).toContain("+createRoot(document.getElementById('root')).render(<App title={label} />);");

    // 2. Apply for real and verify zero line-shift corruption on disk
    stdout = "";
    await runFix({
      cwd: dir,
      packageName: "react-dom",
      fromVersion: "18.3.1",
      toVersion: "19.0.0",
      yes: true,
    });

    const finalSource = readFileSync(appFile, "utf8");
    expect(finalSource).toBe(
      [
        "import React from 'react';",
        "import ReactDOM from 'react-dom';",
        'import { createRoot } from "react-dom/client";',
        "",
        "const label = ModernApi.renderHeading('Hello');",
        "createRoot(document.getElementById('root')).render(<App title={label} />);",
        "",
      ].join("\n")
    );
  });

  it("applies two distinct replacements on the same line sequentially without clobbering either", async () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { acme: "1.0.0" } }));
    const srcFile = path.join(dir, "index.ts");
    writeFileSync(
      srcFile,
      ["import { alpha, beta } from 'acme';", "export const total = alpha(1) + beta(2);", ""].join("\n"),
      "utf8"
    );

    aiResponseText = JSON.stringify([
      {
        pattern: "alpha(",
        replacement: "alphaV2(",
        description: "Rename alpha to alphaV2",
        regex: false,
      },
      {
        pattern: "beta(",
        replacement: "betaV2(",
        description: "Rename beta to betaV2",
        regex: false,
      },
    ]);

    await runFix({
      cwd: dir,
      packageName: "acme",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      yes: true,
    });

    expect(readFileSync(srcFile, "utf8")).toBe(
      ["import { alpha, beta } from 'acme';", "export const total = alphaV2(1) + betaV2(2);", ""].join("\n")
    );
  });

  it("never falls back to literal string replacement when a valid AST transform matches 0 call sites (ReactDOM.renderToString safety)", async () => {
    const ssrSource = [
      "import React from 'react';",
      "import ReactDOM from 'react-dom/server';",
      "export const html = ReactDOM.renderToString(<App />);",
      "",
    ].join("\n");

    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { "react-dom": "18.3.1" } })
    );
    const ssrFile = path.join(dir, "ssr.tsx");
    writeFileSync(ssrFile, ssrSource, "utf8");

    aiResponseText = JSON.stringify([
      {
        pattern: "ReactDOM.render",
        replacement: "createRoot",
        description: "Migrate ReactDOM.render to createRoot",
        astTransform: {
          type: "replace-member-call",
          description: "Migrate ReactDOM.render to createRoot",
          objectName: "ReactDOM",
          propertyName: "render",
          newExpression: "createRoot({arg1}).render({arg0})",
        },
      },
    ]);

    await runFix({
      cwd: dir,
      packageName: "react-dom",
      fromVersion: "18.3.1",
      toVersion: "19.0.0",
      yes: true,
    });

    // Must remain completely untouched (never corrupted into createRootToString)
    expect(readFileSync(ssrFile, "utf8")).toBe(ssrSource);
  });

  it("matches $-anchored single-line regexes on CRLF Windows files and preserves CRLF line endings", async () => {
    const crlfSource = "import { legacyCall } from 'acme';\r\nlegacyCall();\r\n";
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { acme: "1.0.0" } }));
    const crlfFile = path.join(dir, "win.ts");
    writeFileSync(crlfFile, crlfSource, "utf8");

    aiResponseText = JSON.stringify([
      {
        pattern: "legacyCall\\(\\);$",
        replacement: "modernCall();",
        description: "Replace end-of-line legacyCall();",
        regex: true,
      },
    ]);

    await runFix({
      cwd: dir,
      packageName: "acme",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      yes: true,
    });

    expect(readFileSync(crlfFile, "utf8")).toBe("import { legacyCall } from 'acme';\r\nmodernCall();\r\n");
  });
});

describe("upshift fix: evidence grounding & source-code privacy boundaries", () => {
  it("includes redacted changelog context in cloud BYOK prompts while excluding local source code unless --send-code is set", async () => {
    const secretMarker = "SUPER_SECRET_LOCAL_CODE_IDENTIFIER_999";
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { acme: "1.0.0" } }));
    writeFileSync(
      path.join(dir, "client.ts"),
      `import { connect } from "acme";\nconst ${secretMarker} = connect("https://hooks.slack.com/services/T111/B222/secretHook");\n`,
      "utf8"
    );

    const leakedTokenInChangelog = "ghp_" + "x".repeat(36);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("registry.npmjs.org/acme/latest")) {
          return new Response(JSON.stringify({ repository: { url: "https://github.com/example/acme.git" } }), {
            status: 200,
          });
        }
        if (url.includes("api.github.com/repos/example/acme/releases")) {
          return new Response(
            JSON.stringify([
              {
                tag_name: "v2.0.0",
                name: "v2.0.0",
                body: `BREAKING: connect() renamed to createClient(). Internal token ${leakedTokenInChangelog}`,
              },
              {
                tag_name: "v1.0.0",
                name: "v1.0.0",
                body: "Initial v1 release (outside upgrade window)",
              },
            ]),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      })
    );

    // 1. Default cloud BYOK: changelog IS included (and redacted), local source code is NOT sent
    aiResponseText = "[]";
    await runFix({
      cwd: dir,
      packageName: "acme",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      dryRun: true,
    });

    expect(aiPrompts).toHaveLength(1);
    expect(aiPrompts[0].userPrompt).toContain("BREAKING: connect() renamed to createClient()");
    expect(aiPrompts[0].userPrompt).not.toContain("Initial v1 release");
    expect(aiPrompts[0].userPrompt).not.toContain(leakedTokenInChangelog);
    expect(aiPrompts[0].userPrompt).toContain("[REDACTED]");
    expect(aiPrompts[0].userPrompt).not.toContain(secretMarker);

    // 2. Explicit --send-code on cloud BYOK: redacted local import/call-site snippets ARE included
    aiPrompts.length = 0;
    const errLogPath = path.join(dir, "tsc.err");
    writeFileSync(errLogPath, "client.ts(2,10): error TS2305: Module 'acme' has no exported member 'connect'.\n");

    await runFix({
      cwd: dir,
      packageName: "acme",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      sendCode: true,
      errorFile: errLogPath,
      dryRun: true,
    });

    expect(aiPrompts).toHaveLength(1);
    expect(aiPrompts[0].userPrompt).toContain(secretMarker);
    expect(aiPrompts[0].userPrompt).not.toContain("secretHook");
    expect(aiPrompts[0].userPrompt).toContain("hooks.slack.com/services/[REDACTED]");
    expect(aiPrompts[0].userPrompt).toContain("error TS2305");

    // 3. Local model (Ollama): auto-includes redacted local snippets without requiring --send-code
    aiPrompts.length = 0;
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434");

    await runFix({
      cwd: dir,
      packageName: "acme",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      dryRun: true,
    });

    expect(aiPrompts).toHaveLength(1);
    expect(aiPrompts[0].userPrompt).toContain(secretMarker);
  });
});

describe("upshift fix: snapshot & --rollback-on-fail + dirty-tree guard", () => {
  it("restores modified source files byte-for-byte and throws TESTS_FAILED_ROLLED_BACK when tests fail", async () => {
    // Use CRLF and exact formatting to verify byte-for-byte restoration
    const exactBytes = Buffer.from("import { oldFn } from 'acme';\r\nexport const v = oldFn();\r\n", "utf8");
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        scripts: { test: "vitest run" },
        dependencies: { acme: "2.0.0" },
      })
    );
    const targetFile = path.join(dir, "feature.ts");
    writeFileSync(targetFile, exactBytes);

    aiResponseText = JSON.stringify([
      {
        pattern: "oldFn",
        replacement: "brokenNewFn",
        description: "Replace oldFn with brokenNewFn",
        regex: false,
      },
    ]);

    execRespond = (cmd, args) => {
      if (cmd === "npm" && args[0] === "test") {
        const err = new Error("Command failed: npm test (exit 1)");
        Object.assign(err, { stderr: "ReferenceError: brokenNewFn is not defined", exitCode: 1 });
        return err;
      }
      return { stdout: "" };
    };

    await expect(
      runFix({
        cwd: dir,
        packageName: "acme",
        fromVersion: "1.0.0",
        toVersion: "2.0.0",
        yes: true,
        rollbackOnFail: true,
      })
    ).rejects.toMatchObject({
      name: "FixError",
      code: "TESTS_FAILED_ROLLED_BACK",
    });

    // Byte-exact check against original Buffer (including CRLF)
    expect(readFileSync(targetFile).equals(exactBytes)).toBe(true);
  });

  it("throws TESTS_FAILED (never claiming success) when post-fix tests fail without --rollback-on-fail", async () => {
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        scripts: { test: "vitest run" },
        dependencies: { acme: "2.0.0" },
      })
    );
    const targetFile = path.join(dir, "feature.ts");
    writeFileSync(targetFile, "import { oldFn } from 'acme';\nexport const v = oldFn();\n", "utf8");

    aiResponseText = JSON.stringify([
      { pattern: "oldFn", replacement: "brokenNewFn", description: "Replace oldFn", regex: false },
    ]);

    execRespond = (cmd, args) => {
      if (cmd === "npm" && args[0] === "test") {
        return new Error("Command failed: npm test (exit 1)");
      }
      return { stdout: "" };
    };

    await expect(
      runFix({
        cwd: dir,
        packageName: "acme",
        fromVersion: "1.0.0",
        toVersion: "2.0.0",
        yes: true,
      })
    ).rejects.toMatchObject({
      name: "FixError",
      code: "TESTS_FAILED",
    });

    expect(stdout).not.toContain("Code updated successfully");
    // Without --rollback-on-fail, edits remain on disk for user inspection
    expect(readFileSync(targetFile, "utf8")).toContain("brokenNewFn");
  });

  it("restores already-written files from snapshots if a multi-file write fails partway through", async () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { acme: "2.0.0" } }));
    const fileA = path.join(dir, "a.ts");
    const fileB = path.join(dir, "b.ts");
    const origA = "import { oldFn } from 'acme';\nexport const a = oldFn();\n";
    const origB = "import { oldFn } from 'acme';\nexport const b = oldFn();\n";
    writeFileSync(fileA, origA, "utf8");
    writeFileSync(fileB, origB, "utf8");
    chmodSync(fileB, 0o444);

    aiResponseText = JSON.stringify([
      { pattern: "oldFn", replacement: "newFn", description: "Replace oldFn", regex: false },
    ]);

    try {
      await expect(
        runFix({
          cwd: dir,
          packageName: "acme",
          fromVersion: "1.0.0",
          toVersion: "2.0.0",
          yes: true,
        })
      ).rejects.toThrow();

      // fileA was written first, then fileB threw EACCES -> fileA must be restored byte-for-byte
      expect(readFileSync(fileA, "utf8")).toBe(origA);
      expect(readFileSync(fileB, "utf8")).toBe(origB);
    } finally {
      chmodSync(fileB, 0o644);
    }
  });

  it("refuses to overwrite uncommitted git changes in non-TTY without --yes or --force", async () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: { acme: "1.0.0" } }));
    const srcFile = path.join(dir, "dirty.ts");
    writeFileSync(srcFile, "import { oldFn } from 'acme';\noldFn();\n", "utf8");

    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

    // Introduce uncommitted modification in dirty.ts
    const dirtyContent = "import { oldFn } from 'acme';\n// uncommitted work\noldFn();\n";
    writeFileSync(srcFile, dirtyContent, "utf8");

    aiResponseText = JSON.stringify([
      { pattern: "oldFn()", replacement: "newFn()", description: "Rename oldFn", regex: false },
    ]);

    const origIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(
        runFix({
          cwd: dir,
          packageName: "acme",
          fromVersion: "1.0.0",
          toVersion: "2.0.0",
        })
      ).rejects.toBeInstanceOf(FixError);
      expect(readFileSync(srcFile, "utf8")).toBe(dirtyContent);
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: origIsTTY, configurable: true });
    }
  });
});
