import { spawn, type ChildProcess, type SpawnOptions } from "child_process";
import { statSync } from "fs";
import path from "path";

type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type SpawnInvocation = {
  file: string;
  args: string[];
  options: Pick<SpawnOptions, "windowsVerbatimArguments">;
};

const WIN_EXECUTABLE_RE = /\.(?:exe|com)$/i;
const WIN_BATCH_RE = /\.(?:cmd|bat)$/i;
const WIN_CMD_SHIM_RE = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;
const WIN_META_CHARS_RE = /([()\][%!^"`<>&|;, *?])/g;
const CONTROL_CHARS_RE = /[\0\r\n]/;

function escapeWinCommand(cmd: string): string {
  return cmd.replace(WIN_META_CHARS_RE, "^$1");
}

function escapeWinArgument(arg: string, doubleEscapeMetaChars: boolean): string {
  let out = String(arg);
  // MS C runtime CommandLineToArgvW escaping (backtracking-free form from cross-spawn)
  out = out.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  out = out.replace(/(?=(\\+?)?)\1$/, "$1$1");
  out = `"${out}"`;
  out = out.replace(WIN_META_CHARS_RE, "^$1");
  if (doubleEscapeMetaChars) {
    out = out.replace(WIN_META_CHARS_RE, "^$1");
  }
  return out;
}

/** Locate `command` on Windows `PATH` (or relative to `cwd` only when `command` has a path separator) using `PATHEXT`. */
export function findWindowsExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  fileExists: (candidate: string) => boolean = (candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  }
): string | null {
  if (!command) return null;
  const hasPathSep = command.includes("/") || command.includes("\\") || /^[A-Za-z]:/.test(command);
  const rawExts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const hasKnownExt = rawExts.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()));
  // Bare commands without a PATHEXT suffix must match an actual Windows executable/batch extension
  // so extensionless POSIX `#!/bin/sh` shims (e.g. `nodejs\npm`, `node_modules\.bin\vitest`) are skipped.
  const exts = hasKnownExt ? ["", ...rawExts] : rawExts;

  // CWE-426 defense: never include untrusted `cwd` when resolving bare commands (`!hasPathSep`).
  const searchDirs = hasPathSep
    ? [path.win32.isAbsolute(command) || path.isAbsolute(command) ? "" : cwd]
    : (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = dir ? path.win32.join(dir, command + ext) : command + ext;
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve how `spawn` must invoke `command` across platforms.
 *
 * On Windows (Node >=20.12.2, post-CVE-2024-27980), `.cmd`/`.bat` shims (`npm`, `npx`, `pnpm`,
 * `yarn`, `poetry`, `bundle`) throw `EINVAL` or `ENOENT` when spawned directly with `shell: false`.
 * When `command` resolves to `.cmd`/`.bat`, invoke `ComSpec` (`cmd.exe /d /s /c "..."`) with
 * `windowsVerbatimArguments: true`, strict meta-character escaping, and rejection of `\0`/`\r`/`\n`.
 * Native `.exe`/`.com` binaries and unfound commands are spawned directly so missing tools still
 * emit genuine `ENOENT`.
 */
export function resolveSpawnInvocation(
  command: string,
  args: string[],
  ctx: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    fileExists?: (candidate: string) => boolean;
  } = {}
): SpawnInvocation {
  const platform = ctx.platform ?? process.platform;
  if (platform !== "win32") {
    return { file: command, args, options: {} };
  }

  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();

  if (WIN_EXECUTABLE_RE.test(command)) {
    return { file: command, args, options: {} };
  }

  const resolved = WIN_BATCH_RE.test(command) ? command : findWindowsExecutable(command, env, cwd, ctx.fileExists);

  // Not found on PATH: pass straight to spawn so Node raises ENOENT with the original command name.
  if (!resolved) {
    return { file: command, args, options: {} };
  }

  // Only wrap `.cmd`/`.bat` batch shims in ComSpec; spawn native `.exe`/`.com` directly without cmd.exe.
  if (!WIN_BATCH_RE.test(resolved)) {
    return { file: resolved, args, options: {} };
  }

  // Batch shim (.cmd / .bat): reject control chars and wrap safely for cmd.exe /d /s /c.
  if (CONTROL_CHARS_RE.test(resolved) || args.some((a) => CONTROL_CHARS_RE.test(String(a)))) {
    throw new Error(
      `Refusing to spawn Windows batch command "${command}" with newline or NUL control characters in arguments.`
    );
  }

  const doubleEscape = WIN_CMD_SHIM_RE.test(resolved);
  const normalizedCmd = resolved.replace(/\//g, "\\");
  const escapedCmd = escapeWinCommand(normalizedCmd);
  const escapedArgs = args.map((a) => escapeWinArgument(a, doubleEscape));
  const shellCommand = [escapedCmd, ...escapedArgs].join(" ");
  const comspec = env.ComSpec || env.comspec || "cmd.exe";

  return {
    file: comspec,
    args: ["/d", "/s", "/c", `"${shellCommand}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/** Children started by runCommand that have not exited yet (so an interrupt can stop them). */
const activeChildren = new Set<ChildProcess>();

/** Send `signal` to every child process still running. Returns how many were signalled. */
export function killActiveChildren(signal: NodeJS.Signals = "SIGTERM"): number {
  let n = 0;
  for (const child of activeChildren) {
    try {
      if (child.exitCode === null && child.kill(signal)) n++;
    } catch {
      // already gone
    }
  }
  return n;
}

export function activeChildCount(): number {
  return activeChildren.size;
}

/** How long a timed-out child gets to react to SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/**
 * Run a command and collect its output. Rejects on an exit code outside `allowedExitCodes`, and, with
 * `timeoutMs`, when the command is still running at that point (`code: "ETIMEDOUT"`; the child is stopped).
 */
export function runCommand(
  command: string,
  args: string[],
  cwd: string,
  allowedExitCodes: number[] = [0],
  opts: { timeoutMs?: number } = {}
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let invocation: SpawnInvocation;
    try {
      invocation = resolveSpawnInvocation(command, args, { cwd });
    } catch (err) {
      reject(err);
      return;
    }

    const child = spawn(invocation.file, invocation.args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      ...invocation.options,
    });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";

    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, KILL_GRACE_MS).unref();
        // Settle now instead of on "close": a grandchild can keep the pipes open after the child is gone.
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        const error = new Error(`Command timed out after ${opts.timeoutMs} ms: ${command} ${args.join(" ")}`);
        reject(Object.assign(error, { code: "ETIMEDOUT", stdout, stderr }));
      }, opts.timeoutMs);
    }

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (error.code === "ENOENT") {
        const friendly = new Error(
          `${command} is not installed or not on PATH (spawn ${command} ENOENT). Install it, or run from a shell where \`${command} --version\` works.`
        );
        Object.assign(friendly, { code: "ENOENT", stdout, stderr, cause: error });
        reject(friendly);
        return;
      }
      reject(error);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      const exitCode = code ?? 1;
      if (!allowedExitCodes.includes(exitCode)) {
        const how = signal ? `killed by ${signal}` : `exit ${exitCode}`;
        const error = new Error(`Command failed: ${command} ${args.join(" ")} (${how})`);
        Object.assign(error, { stdout, stderr, exitCode, signal: signal ?? undefined });
        reject(error);
        return;
      }
      resolve({ stdout, stderr, exitCode });
    });
  });
}
