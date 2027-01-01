import { spawnSync } from "child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import path from "path";

/**
 * Manifest-based backups for package.json + lockfile.
 *
 * Each backup directory under `.upshift/backups/<stamp>/` holds copies of the tracked files and a
 * `MANIFEST_NAME` file listing every tracked path, including those that did not exist when the
 * backup was taken. Restoring therefore puts the tree back exactly: files are restored atomically
 * (copy to a temp file, then rename) and files the upgrade created (e.g. a brand-new lockfile)
 * are removed.
 *
 * Paths in the manifest are relative to the project directory and may point at an ancestor
 * (`../../package-lock.json`) when the lockfile lives at a workspace root. Restores only touch
 * files whose basename is a known manifest/lockfile and that resolve to the project directory
 * or one of its ancestors, so a tampered manifest cannot write elsewhere.
 *
 * Backups written by older versions (no manifest) are still restored by copying every file in the
 * backup directory into the project directory, as before.
 */

export const MANIFEST_NAME = ".upshift-backup.json";

/** Every manifest/lockfile any Upshift upgrader backs up into `.upshift/backups`. */
export const RESTORABLE_BASENAMES = new Set([
  // Node
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  // Python
  "pyproject.toml",
  "poetry.lock",
  "requirements.txt",
  "requirements-dev.txt",
  // Ruby
  "Gemfile",
  "Gemfile.lock",
  // Go
  "go.mod",
  "go.sum",
]);

export type BackupEntry = {
  /** Path relative to the project directory, posix separators. */
  path: string;
  /** File name inside the backup dir, or null when the file did not exist at backup time. */
  stored: string | null;
};

/** The upgrade a backup was taken before (optional; absent in older backups). */
export type BackupUpgradeInfo = {
  package: string;
  from?: string;
  to?: string;
};

export type BackupManifest = {
  version: 1;
  createdAt: string;
  entries: BackupEntry[];
  upgrade?: BackupUpgradeInfo;
};

export type RestoreResult = {
  restored: string[];
  removed: string[];
  skipped: Array<{ path: string; reason: string }>;
};

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function encodeStoredName(rel: string): string {
  // Keep simple names readable (the common case), encode anything with a directory component.
  return /^[A-Za-z0-9._-]+$/.test(rel) && rel !== MANIFEST_NAME ? rel : encodeURIComponent(rel);
}

function uniqueStamp(backupRoot: string): string {
  const base = new Date().toISOString().replace(/[:.]/g, "-");
  if (!existsSync(path.join(backupRoot, base))) return base;
  // Two backups in the same millisecond: suffix keeps lexical ordering after the base stamp.
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}-${String(i).padStart(3, "0")}`;
    if (!existsSync(path.join(backupRoot, candidate))) return candidate;
  }
  throw new Error(`Could not allocate a unique backup directory in ${backupRoot}`);
}

/**
 * Write `.upshift/.gitignore` containing `*\n` so Git automatically ignores `.upshift/` backups
 * and outcome logs without mutating the user's root `.gitignore`.
 */
export function ensureUpshiftGitignore(cwd: string): void {
  const upshiftDir = path.join(cwd, ".upshift");
  mkdirSync(upshiftDir, { recursive: true });
  const gitignorePath = path.join(upshiftDir, ".gitignore");
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, "*\n", "utf8");
  }
}

/**
 * Return relative paths (from `cwd`) of any `absFiles` that currently exist and have uncommitted
 * changes in Git (`git status --porcelain`). Returns `[]` outside a Git worktree or if Git is absent.
 */
export function findUncommittedGitFiles(cwd: string, absFiles: string[]): string[] {
  const existing = absFiles.map((f) => path.resolve(f)).filter((f) => existsSync(f));
  if (existing.length === 0) return [];
  try {
    const res = spawnSync("git", ["status", "--porcelain", "--", ...existing], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || !res.stdout) return [];
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 3);
    if (lines.length === 0) return [];

    // Map git repo root paths back to `cwd`-relative paths accurately.
    const rootRes = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const gitRoot = rootRes.status === 0 && rootRes.stdout.trim() ? rootRes.stdout.trim() : cwd;
    const dirty = new Set<string>();
    for (const line of lines) {
      let rawPath = line.slice(3).trim();
      if (rawPath.includes(" -> ")) rawPath = rawPath.split(" -> ").pop()!.trim();
      if (rawPath.startsWith('"') && rawPath.endsWith('"')) rawPath = rawPath.slice(1, -1);
      const abs = path.resolve(gitRoot, rawPath);
      dirty.add(toPosix(path.relative(cwd, abs)) || path.basename(abs));
    }
    return [...dirty];
  } catch {
    return [];
  }
}

const NODE_LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);

function stripUpgradedDeps(rawJson: string, expectedPackages: ReadonlySet<string>): string | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const clone: Record<string, unknown> = { ...parsed };
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const val = clone[section];
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const copy = { ...(val as Record<string, unknown>) };
        for (const pkg of expectedPackages) delete copy[pkg];
        clone[section] = copy;
      }
    }
    return JSON.stringify(clone);
  } catch {
    return null;
  }
}

function isExpectedNodeUpgradeOnly(cwd: string, backupDir: string, expectedPackages?: ReadonlySet<string>): boolean {
  if (!expectedPackages || expectedPackages.size === 0) return false;
  const manifest = readManifest(backupDir);
  const pkgEntry = manifest?.entries.find((e) => e.path === "package.json");
  const backupPkgPath = pkgEntry?.stored ? path.join(backupDir, pkgEntry.stored) : path.join(backupDir, "package.json");
  const diskPkgPath = path.join(cwd, "package.json");
  if (!existsSync(backupPkgPath) || !existsSync(diskPkgPath)) return false;
  const beforeStripped = stripUpgradedDeps(readFileSync(backupPkgPath, "utf8"), expectedPackages);
  const afterStripped = stripUpgradedDeps(readFileSync(diskPkgPath, "utf8"), expectedPackages);
  return beforeStripped !== null && beforeStripped === afterStripped;
}

/**
 * Existing files in `cwd` that differ from `backupDir` AND were either modified after the backup
 * was taken (beyond the recorded `expectedPackages` upgrades) or carry uncommitted Git changes.
 */
export function findDirtyRestoreTargets(
  cwd: string,
  backupDir: string,
  expectedPackages?: ReadonlySet<string>
): string[] {
  const expectedUpgradeClean = isExpectedNodeUpgradeOnly(cwd, backupDir, expectedPackages);
  const drifted = backupDrift(cwd, backupDir).filter((rel) => {
    if (!expectedUpgradeClean) return true;
    const base = path.basename(rel);
    return base !== "package.json" && !NODE_LOCKFILE_BASENAMES.has(base);
  });
  if (drifted.length === 0) return [];
  const existingAbs = drifted.map((rel) => path.resolve(cwd, rel)).filter((abs) => existsSync(abs));
  if (existingAbs.length === 0) return [];

  const dirty = new Set<string>(findUncommittedGitFiles(cwd, existingAbs));
  const manifest = readManifest(backupDir);
  const backupTime = manifest?.createdAt ? Date.parse(manifest.createdAt) : NaN;
  const fallbackMtime = Number.isFinite(backupTime)
    ? backupTime
    : (() => {
        try {
          return statSync(backupDir).mtimeMs;
        } catch {
          return NaN;
        }
      })();

  if (Number.isFinite(fallbackMtime)) {
    for (const abs of existingAbs) {
      try {
        if (statSync(abs).mtimeMs > fallbackMtime) {
          dirty.add(toPosix(path.relative(cwd, abs)) || path.basename(abs));
        }
      } catch {
        // ignore
      }
    }
  }
  return [...dirty];
}

/**
 * Snapshot `absFiles` (absolute paths) into a new backup directory under `<cwd>/.upshift/backups`.
 * Files that do not exist are recorded as absent so a restore can delete them.
 */
export function createManifestBackup(
  cwd: string,
  absFiles: string[],
  upgrade?: BackupUpgradeInfo
): { dir: string; manifest: BackupManifest } {
  ensureUpshiftGitignore(cwd);
  const backupRoot = path.join(cwd, ".upshift", "backups");
  mkdirSync(backupRoot, { recursive: true });
  const dir = path.join(backupRoot, uniqueStamp(backupRoot));
  mkdirSync(dir, { recursive: true });

  const seen = new Set<string>();
  const entries: BackupEntry[] = [];
  for (const abs of absFiles) {
    const resolved = path.resolve(abs);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const rel = toPosix(path.relative(cwd, resolved)) || path.basename(resolved);
    let stored: string | null = null;
    if (existsSync(resolved) && statSync(resolved).isFile()) {
      stored = encodeStoredName(rel);
      copyFileSync(resolved, path.join(dir, stored));
    }
    entries.push({ path: rel, stored });
  }

  const manifest: BackupManifest = { version: 1, createdAt: new Date().toISOString(), entries };
  if (upgrade) manifest.upgrade = upgrade;
  // Write the manifest last: a backup dir with a manifest is a complete backup.
  writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify(manifest, null, 2), "utf8");
  return { dir, manifest };
}

export function readManifest(backupDir: string): BackupManifest | null {
  const file = path.join(backupDir, MANIFEST_NAME);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BackupManifest;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) return parsed;
  } catch {
    // fall through
  }
  return null;
}

/** Short label for the upgrade a backup was taken before, e.g. "react 18.3.1 → 19.3.1", or null. */
export function describeBackupUpgrade(backupDir: string): string | null {
  const u = readManifest(backupDir)?.upgrade;
  if (!u?.package) return null;
  if (u.from && u.to) return `${u.package} ${u.from} → ${u.to}`;
  if (u.to) return `${u.package} → ${u.to}`;
  return u.package;
}

/** Human-facing list of the files a backup covers (manifest paths, or legacy file names). */
export function describeBackupFiles(backupDir: string): string[] {
  const manifest = readManifest(backupDir);
  if (manifest) return manifest.entries.map((e) => (e.stored ? e.path : `${e.path} (absent)`));
  try {
    return readdirSync(backupDir).filter((f) => f !== MANIFEST_NAME);
  } catch {
    return [];
  }
}

function isSafeTarget(cwd: string, target: string): boolean {
  if (!RESTORABLE_BASENAMES.has(path.basename(target))) return false;
  const root = path.resolve(cwd);
  const dir = path.dirname(path.resolve(target));
  // Allowed: the project dir itself or any ancestor (workspace root lockfile).
  const rel = path.relative(dir, root);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function atomicCopy(src: string, dest: string): void {
  const tmp = `${dest}.upshift-restore-${process.pid}`;
  copyFileSync(src, tmp);
  try {
    renameSync(tmp, dest);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Restore a backup into `cwd`. Synchronous on purpose so it can run from a signal handler.
 * Never throws for individual files; problems are reported in `skipped`.
 */
export function restoreBackupFiles(cwd: string, backupDir: string): RestoreResult {
  const result: RestoreResult = { restored: [], removed: [], skipped: [] };
  const manifest = readManifest(backupDir);

  if (!manifest) {
    // Legacy backup: copy every file back into cwd.
    let files: string[] = [];
    try {
      files = readdirSync(backupDir);
    } catch (err) {
      result.skipped.push({ path: backupDir, reason: err instanceof Error ? err.message : String(err) });
      return result;
    }
    for (const file of files) {
      const src = path.join(backupDir, file);
      const dest = path.join(cwd, file);
      try {
        if (!statSync(src).isFile()) continue;
        if (!isSafeTarget(cwd, dest)) {
          result.skipped.push({ path: file, reason: "not a package manifest or lockfile" });
          continue;
        }
        atomicCopy(src, dest);
        result.restored.push(file);
      } catch (err) {
        result.skipped.push({ path: file, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return result;
  }

  for (const entry of manifest.entries) {
    const target = path.resolve(cwd, entry.path);
    if (!isSafeTarget(cwd, target)) {
      result.skipped.push({ path: entry.path, reason: "outside the project or not a manifest/lockfile" });
      continue;
    }
    try {
      if (entry.stored === null) {
        if (existsSync(target)) {
          rmSync(target, { force: true });
          result.removed.push(entry.path);
        }
        continue;
      }
      const src = path.join(backupDir, entry.stored);
      if (path.dirname(path.resolve(src)) !== path.resolve(backupDir) || !existsSync(src)) {
        result.skipped.push({ path: entry.path, reason: "backup copy missing" });
        continue;
      }
      atomicCopy(src, target);
      result.restored.push(entry.path);
    } catch (err) {
      result.skipped.push({ path: entry.path, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/**
 * Paths whose bytes (or absence) differ from the backup; [] means the tracked files are exactly as they
 * were when it was taken. Legacy backups without a manifest are compared file by file.
 */
export function backupDrift(cwd: string, backupDir: string): string[] {
  let entries = readManifest(backupDir)?.entries;
  try {
    entries ??= readdirSync(backupDir)
      .filter((f) => RESTORABLE_BASENAMES.has(f))
      .map((f) => ({ path: f, stored: f }));
  } catch {
    return [backupDir];
  }
  return entries
    .filter(({ path: rel, stored }) => {
      const target = path.resolve(cwd, rel);
      try {
        if (stored === null) return existsSync(target);
        return !readFileSync(target).equals(readFileSync(path.join(backupDir, stored)));
      } catch {
        return true;
      }
    })
    .map((e) => e.path);
}

/**
 * Undo what a rollback's reinstall did to the restored files: `npm install` creates a lockfile where
 * there was none and rewrites old lockfile formats. Returns the paths that still differ afterwards.
 */
export function restoreAfterReinstall(cwd: string, backupDir: string): string[] {
  if (backupDrift(cwd, backupDir).length === 0) return [];
  restoreBackupFiles(cwd, backupDir);
  return backupDrift(cwd, backupDir);
}

/** Newest backup directory (lexically latest stamp), ignoring stray files. */
export function latestBackupDir(cwd: string): string | null {
  const backupRoot = path.join(cwd, ".upshift", "backups");
  let names: string[];
  try {
    names = readdirSync(backupRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return null;
  }
  names.sort().reverse();
  return names[0] ? path.join(backupRoot, names[0]) : null;
}
