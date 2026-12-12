import { restoreBackupFiles, type RestoreResult } from "./backup.js";
import { activeChildCount, killActiveChildren } from "./exec.js";

const SIGNAL_EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

export type InterruptGuardOptions = {
  cwd: string;
  backupDir: string;
  /** Hint printed after restoring, e.g. "npm install". */
  reinstallHint?: string;
  /** Max time to wait for child installs to exit before restoring files. */
  childExitTimeoutMs?: number;
  /** Injection points for tests. */
  exit?: (code: number) => void;
  write?: (msg: string) => void;
  signals?: NodeJS.Signals[];
};

export type InterruptGuard = {
  /** Remove the signal handlers (call when the guarded section finishes, success or failure). */
  dispose: () => void;
  /** Run the interrupt path directly (used by the handlers; exposed for tests). */
  handle: (signal: NodeJS.Signals) => Promise<RestoreResult | null>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * While an upgrade is mutating package.json / the lockfile, make Ctrl+C (SIGINT), SIGTERM and SIGHUP
 * restore the backup taken for *this* run before exiting, instead of leaving a half-upgraded tree.
 *
 * A second signal while the first is being handled skips the wait for child processes and
 * restores immediately.
 */
export function installInterruptRollback(options: InterruptGuardOptions): InterruptGuard {
  const write = options.write ?? ((m: string) => process.stderr.write(m));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const signals = options.signals ?? (["SIGINT", "SIGTERM", "SIGHUP"] as NodeJS.Signals[]);
  const timeout = options.childExitTimeoutMs ?? 3000;

  let handling = false;
  let restored = false;
  let forceNow = false;

  const restore = (): RestoreResult | null => {
    if (restored) return null;
    restored = true;
    const result = restoreBackupFiles(options.cwd, options.backupDir);
    const changed = [...result.restored, ...result.removed.map((p) => `${p} (removed)`)];
    write(`\nInterrupted: restored ${changed.length ? changed.join(", ") : "nothing (no changes)"} from backup.\n`);
    for (const s of result.skipped) write(`  could not restore ${s.path}: ${s.reason}\n`);
    if (options.reinstallHint) {
      write(`node_modules may be out of sync; run \`${options.reinstallHint}\` to resync.\n`);
    }
    write(`Backup kept at ${options.backupDir} (re-apply with \`upshift rollback --yes\`).\n`);
    return result;
  };

  const handle = async (signal: NodeJS.Signals): Promise<RestoreResult | null> => {
    if (handling) {
      // Second signal: stop waiting for children.
      forceNow = true;
      return null;
    }
    handling = true;
    killActiveChildren("SIGTERM");
    const deadline = Date.now() + timeout;
    while (!forceNow && activeChildCount() > 0 && Date.now() < deadline) {
      await sleep(50);
    }
    if (activeChildCount() > 0) killActiveChildren("SIGKILL");
    const result = restore();
    exit(SIGNAL_EXIT_CODES[signal] ?? 1);
    return result;
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const fn = () => {
      void handle(sig);
    };
    listeners.set(sig, fn);
    process.on(sig, fn);
  }

  return {
    dispose: () => {
      for (const [sig, fn] of listeners) process.removeListener(sig, fn);
      listeners.clear();
    },
    handle,
  };
}
