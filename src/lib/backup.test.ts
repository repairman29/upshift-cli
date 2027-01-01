import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import {
  createManifestBackup,
  describeBackupFiles,
  latestBackupDir,
  MANIFEST_NAME,
  readManifest,
  restoreBackupFiles,
} from "./backup.js";

let root: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-backup-"));
  cwd = root;
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const read = (p: string) => readFileSync(p, "utf8");

describe("createManifestBackup / restoreBackupFiles", () => {
  it("round-trips package.json and lockfile byte-for-byte", () => {
    writeFileSync(path.join(cwd, "package.json"), '{"name":"app","dependencies":{"x":"1.0.0"}}\n');
    writeFileSync(path.join(cwd, "package-lock.json"), '{"lockfileVersion":3}\n');

    const { dir, manifest } = createManifestBackup(cwd, [
      path.join(cwd, "package.json"),
      path.join(cwd, "package-lock.json"),
    ]);
    expect(read(path.join(cwd, ".upshift", ".gitignore"))).toBe("*\n");
    expect(manifest.entries).toEqual([
      { path: "package.json", stored: "package.json" },
      { path: "package-lock.json", stored: "package-lock.json" },
    ]);

    // Simulate a half-finished install.
    writeFileSync(path.join(cwd, "package.json"), '{"name":"app","dependencies":{"x":"2.0.0"}}');
    writeFileSync(path.join(cwd, "package-lock.json"), "{ truncated");

    const result = restoreBackupFiles(cwd, dir);
    expect(result).toEqual({ restored: ["package.json", "package-lock.json"], removed: [], skipped: [] });
    expect(read(path.join(cwd, "package.json"))).toBe('{"name":"app","dependencies":{"x":"1.0.0"}}\n');
    expect(read(path.join(cwd, "package-lock.json"))).toBe('{"lockfileVersion":3}\n');
    // No temp files left behind by the atomic copy.
    expect(readdirSync(cwd).filter((f) => f.includes("upshift-restore"))).toEqual([]);
  });

  it("removes a lockfile that did not exist before the upgrade", () => {
    writeFileSync(path.join(cwd, "package.json"), "{}");
    const { dir, manifest } = createManifestBackup(cwd, [
      path.join(cwd, "package.json"),
      path.join(cwd, "package-lock.json"),
    ]);
    expect(manifest.entries[1]).toEqual({ path: "package-lock.json", stored: null });

    writeFileSync(path.join(cwd, "package-lock.json"), "{}"); // created by the install
    const result = restoreBackupFiles(cwd, dir);
    expect(result.removed).toEqual(["package-lock.json"]);
    expect(existsSync(path.join(cwd, "package-lock.json"))).toBe(false);
  });

  it("restores a workspace-root lockfile that lives above the package", () => {
    cwd = path.join(root, "packages", "a");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(path.join(cwd, "package.json"), '{"name":"a"}');
    writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    const { dir, manifest } = createManifestBackup(cwd, [
      path.join(cwd, "package.json"),
      path.join(root, "pnpm-lock.yaml"),
    ]);
    expect(manifest.entries[1].path).toBe("../../pnpm-lock.yaml");
    expect(manifest.entries[1].stored).not.toContain("/");

    writeFileSync(path.join(root, "pnpm-lock.yaml"), "corrupted");
    const result = restoreBackupFiles(cwd, dir);
    expect(result.restored).toContain("../../pnpm-lock.yaml");
    expect(read(path.join(root, "pnpm-lock.yaml"))).toBe("lockfileVersion: '9.0'\n");
  });

  it("refuses manifest entries that escape to a non-ancestor or are not manifests/lockfiles", () => {
    writeFileSync(path.join(cwd, "package.json"), "{}");
    const { dir } = createManifestBackup(cwd, [path.join(cwd, "package.json")]);
    writeFileSync(path.join(dir, "evil"), "pwned");
    const manifest = readManifest(dir)!;
    manifest.entries.push(
      { path: "../sibling/package.json", stored: "evil" },
      { path: ".bashrc", stored: "evil" },
      { path: "package.json", stored: "../../../outside" }
    );
    writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify(manifest));

    const result = restoreBackupFiles(cwd, dir);
    expect(result.restored).toEqual(["package.json"]);
    expect(result.skipped.map((s) => s.path)).toEqual(["../sibling/package.json", ".bashrc", "package.json"]);
    expect(existsSync(path.join(root, "..", "sibling", "package.json"))).toBe(false);
    expect(existsSync(path.join(cwd, ".bashrc"))).toBe(false);
  });

  it("allocates distinct directories for backups taken in the same millisecond", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    writeFileSync(path.join(cwd, "package.json"), "{}");
    const a = createManifestBackup(cwd, [path.join(cwd, "package.json")]).dir;
    const b = createManifestBackup(cwd, [path.join(cwd, "package.json")]).dir;
    expect(a).not.toBe(b);
    // Suffix keeps "newest last" lexical order so latestBackupDir picks the second one.
    expect(latestBackupDir(cwd)).toBe(b);
  });
});

describe("legacy backups (no manifest)", () => {
  it("restores files by name and skips anything that is not a manifest/lockfile", () => {
    const dir = path.join(cwd, ".upshift", "backups", "2024-01-15T10-30-00-000Z");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), '{"name":"legacy"}');
    writeFileSync(path.join(dir, "yarn.lock"), "# v1");
    writeFileSync(path.join(dir, "notes.txt"), "nope");
    mkdirSync(path.join(dir, "nested"));

    const result = restoreBackupFiles(cwd, dir);
    expect(result.restored.sort()).toEqual(["package.json", "yarn.lock"]);
    expect(result.skipped.map((s) => s.path)).toEqual(["notes.txt"]);
    expect(read(path.join(cwd, "package.json"))).toBe('{"name":"legacy"}');
    expect(existsSync(path.join(cwd, "notes.txt"))).toBe(false);
  });

  it("restores non-Node manifests written by the Python/Ruby/Go upgraders", () => {
    const dir = path.join(cwd, ".upshift", "backups", "2024-01-15T10-30-00-000Z");
    mkdirSync(dir, { recursive: true });
    for (const f of ["requirements.txt", "Gemfile.lock", "go.sum"]) writeFileSync(path.join(dir, f), f);
    expect(restoreBackupFiles(cwd, dir).restored.sort()).toEqual(["Gemfile.lock", "go.sum", "requirements.txt"]);
  });

  it("reports an unreadable backup directory instead of throwing", () => {
    const result = restoreBackupFiles(cwd, path.join(cwd, "missing"));
    expect(result.restored).toEqual([]);
    expect(result.skipped).toHaveLength(1);
  });
});

describe("describeBackupFiles / latestBackupDir", () => {
  it("lists manifest paths (marking absent files) and never shows the manifest itself", () => {
    writeFileSync(path.join(cwd, "package.json"), "{}");
    const { dir } = createManifestBackup(cwd, [path.join(cwd, "package.json"), path.join(cwd, "yarn.lock")]);
    expect(describeBackupFiles(dir)).toEqual(["package.json", "yarn.lock (absent)"]);
  });

  it("ignores stray files in .upshift/backups and returns null when empty", () => {
    expect(latestBackupDir(cwd)).toBeNull();
    const backups = path.join(cwd, ".upshift", "backups");
    mkdirSync(path.join(backups, "2024-01-01T00-00-00-000Z"), { recursive: true });
    writeFileSync(path.join(backups, "zzz-not-a-dir"), "");
    expect(latestBackupDir(cwd)).toBe(path.join(backups, "2024-01-01T00-00-00-000Z"));
  });

  it("treats a corrupt manifest as a legacy backup", () => {
    const dir = path.join(cwd, ".upshift", "backups", "x");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, MANIFEST_NAME), "{ bad");
    writeFileSync(path.join(dir, "package.json"), "{}");
    expect(readManifest(dir)).toBeNull();
    expect(describeBackupFiles(dir)).toEqual(["package.json"]);
  });
});
