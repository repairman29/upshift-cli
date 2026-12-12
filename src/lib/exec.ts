import { spawn, type ChildProcess } from "child_process";

type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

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

export function runCommand(
  command: string,
  args: string[],
  cwd: string,
  allowedExitCodes: number[] = [0]
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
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
