/**
 * Synchronous PATH lookup. Used where a tool probe must be synchronous (and
 * must never leave an un-awaited child process / unhandled rejection behind).
 */

import { accessSync, constants, statSync } from "fs";
import path from "path";

/** True when `command` resolves to an executable file on PATH (PATHEXT-aware on Windows). */
export function isOnPath(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!command) return false;
  const isWin = process.platform === "win32";
  const exts = isWin ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const candidates = command.includes("/") || (isWin && command.includes("\\")) ? [path.dirname(command)] : null;
  const dirs = candidates ?? (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const base = candidates ? path.basename(command) : command;

  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, base + ext);
      try {
        if (!statSync(full).isFile()) continue;
        if (!isWin) accessSync(full, constants.X_OK);
        return true;
      } catch {
        // not here
      }
    }
  }
  return false;
}
