import { describe, it, expect } from "vitest";
import os from "os";
import { activeChildCount, killActiveChildren, resolveSpawnInvocation, runCommand } from "./exec.js";

describe("runCommand", () => {
  it("resolves stdout/stderr/exitCode and honours allowed exit codes", async () => {
    const r = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write('out');process.stderr.write('err');process.exit(1)"],
      os.tmpdir(),
      [0, 1]
    );
    expect(r).toEqual({ stdout: "out", stderr: "err", exitCode: 1 });
    expect(activeChildCount()).toBe(0);
  });

  it("rejects with stdout/stderr attached on a disallowed exit code", async () => {
    const err = (await runCommand(
      process.execPath,
      ["-e", "process.stderr.write('npm ERR! code ERESOLVE');process.exit(1)"],
      os.tmpdir()
    ).catch((e) => e)) as Error & { stderr: string; exitCode: number };
    expect(err.message).toMatch(/\(exit 1\)$/);
    expect(err.stderr).toBe("npm ERR! code ERESOLVE");
    expect(err.exitCode).toBe(1);
  });

  it("explains a missing executable instead of surfacing a bare ENOENT", async () => {
    const err = (await runCommand("upshift-definitely-not-installed", ["--version"], os.tmpdir()).catch(
      (e) => e
    )) as Error & { code: string };
    expect(err.code).toBe("ENOENT");
    expect(err.message).toMatch(/upshift-definitely-not-installed is not installed or not on PATH/);
    expect(activeChildCount()).toBe(0);
  });

  it("killActiveChildren stops in-flight children and reports the signal", async () => {
    const p = runCommand(process.execPath, ["-e", "setInterval(()=>{},1000)"], os.tmpdir()).catch((e) => e);
    expect(activeChildCount()).toBe(1);
    expect(killActiveChildren("SIGTERM")).toBe(1);
    const err = (await p) as Error;
    expect(err.message).toMatch(/killed by (SIGTERM|null)|exit 1/);
    expect(activeChildCount()).toBe(0);
  });
});

describe("runCommand timeoutMs", () => {
  const hang = ["-e", "process.stdout.write('partial');setInterval(()=>{},1000)"];

  it("rejects with ETIMEDOUT, keeps the output so far and stops the child", async () => {
    const started = Date.now();
    const err = await runCommand(process.execPath, hang, os.tmpdir(), [0], { timeoutMs: 1000 }).catch((e) => e);
    expect(err).toMatchObject({ code: "ETIMEDOUT", stdout: "partial" });
    expect(err.message).toMatch(/timed out after 1000 ms/);
    expect(Date.now() - started).toBeLessThan(4000);
    await expect.poll(() => activeChildCount(), { timeout: 4000 }).toBe(0);
  });

  it("does not affect a command that finishes in time", async () => {
    const ok = runCommand(process.execPath, ["-e", "console.log(1)"], os.tmpdir(), [0], { timeoutMs: 20_000 });
    await expect(ok).resolves.toMatchObject({ stdout: "1\n", exitCode: 0 });
  });
});

describe("resolveSpawnInvocation (Windows .cmd/.bat CVE-2024-27980-safe spawning)", () => {
  const winEnv: NodeJS.ProcessEnv = {
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    PATH: "C:\\Program Files\\nodejs;C:\\Tools",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
  };

  it("leaves non-win32 invocations untouched", () => {
    expect(resolveSpawnInvocation("npm", ["install", "react@19.0.0"], { platform: "linux", env: winEnv })).toEqual({
      file: "npm",
      args: ["install", "react@19.0.0"],
      options: {},
    });
  });

  it("wraps Windows .cmd shims (npm, pnpm, yarn) in ComSpec /d /s /c with windowsVerbatimArguments", () => {
    const inv = resolveSpawnInvocation("npm", ["install", "@types/node@^20.0.0", "--ignore-scripts"], {
      platform: "win32",
      env: winEnv,
      cwd: "C:\\Proj",
      fileExists: (p) => p.endsWith("nodejs\\npm.CMD") || p.endsWith("nodejs/npm.CMD"),
    });

    expect(inv.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(inv.options).toEqual({ windowsVerbatimArguments: true });
    expect(inv.args[3]).toMatch(/^".*npm\.CMD.*\^"@types\/node@\^\^20\.0\.0\^".*"$/);
  });

  it("double-escapes meta-characters for node_modules/.bin/*.cmd shims and escapes & | % !", () => {
    const existing = new Set(["C:\\Proj\\node_modules\\.bin\\vitest", "C:\\Proj\\node_modules\\.bin\\vitest.CMD"]);
    const inv = resolveSpawnInvocation("vitest", ["run", "a^b&c|d%PATH%!X!"], {
      platform: "win32",
      env: { ...winEnv, PATH: `C:\\Proj\\node_modules\\.bin;${winEnv.PATH}` },
      cwd: "C:\\Proj",
      fileExists: (p) => existing.has(p),
    });
    expect(inv.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(inv.options.windowsVerbatimArguments).toBe(true);
    // Must pick vitest.CMD over the extensionless POSIX #!/bin/sh shim and apply doubleEscape (^^^^ for ^)
    expect(inv.args[3]).toContain("vitest.CMD");
    expect(inv.args[3]).toContain("^^^^");
    expect(inv.args[3]).toContain("^^&");
    expect(inv.args[3]).toContain("^^|");
    expect(inv.args[3]).toContain("^^%");
  });

  it("ignores Trojan .cmd files in untrusted cwd (CWE-426) and skips extensionless POSIX shims on PATH", () => {
    const existing = new Set([
      "C:\\UntrustedRepo\\npm.CMD",
      "C:\\UntrustedRepo\\npm.EXE",
      "C:\\Program Files\\nodejs\\npm",
      "C:\\Program Files\\nodejs\\npm.CMD",
    ]);
    const inv = resolveSpawnInvocation("npm", ["outdated", "--json"], {
      platform: "win32",
      env: winEnv,
      cwd: "C:\\UntrustedRepo",
      fileExists: (p) => existing.has(p),
    });
    expect(inv.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(inv.args[3]).toContain("Program^ Files\\nodejs\\npm.CMD");
    expect(inv.args[3]).not.toContain("UntrustedRepo");
  });

  it("spawns native .exe binaries directly without cmd.exe and leaves missing commands unwrapped for ENOENT", () => {
    const exeInv = resolveSpawnInvocation("git", ["--version"], {
      platform: "win32",
      env: winEnv,
      cwd: "C:\\Proj",
      fileExists: (p) => p.toLowerCase().endsWith("git.exe"),
    });
    expect(exeInv.options).toEqual({});
    expect(exeInv.file.toLowerCase()).toContain("git.exe");

    const missingInv = resolveSpawnInvocation("no-such-tool", ["--version"], {
      platform: "win32",
      env: winEnv,
      cwd: "C:\\Proj",
      fileExists: () => false,
    });
    expect(missingInv).toEqual({ file: "no-such-tool", args: ["--version"], options: {} });
  });

  it("rejects newline and NUL control characters in Windows .cmd invocations", () => {
    expect(() =>
      resolveSpawnInvocation("npm.cmd", ["install", "foo\r\ncalc.exe"], {
        platform: "win32",
        env: winEnv,
      })
    ).toThrow(/newline or NUL control characters/);
    expect(() =>
      resolveSpawnInvocation("npm.cmd", ["install", "foo\0bar"], {
        platform: "win32",
        env: winEnv,
      })
    ).toThrow(/newline or NUL control characters/);
  });
});
