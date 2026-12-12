import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { createManifestBackup } from "./backup.js";
import { activeChildCount, runCommand } from "./exec.js";
import { installInterruptRollback } from "./interrupt-guard.js";

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(os.tmpdir(), "upshift-guard-"));
  writeFileSync(path.join(cwd, "package.json"), '{"name":"app","version":"1.0.0"}');
  writeFileSync(path.join(cwd, "package-lock.json"), '{"lockfileVersion":3}');
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function backup(): string {
  return createManifestBackup(cwd, [
    path.join(cwd, "package.json"),
    path.join(cwd, "package-lock.json"),
    path.join(cwd, "yarn.lock"),
  ]).dir;
}

describe("installInterruptRollback", () => {
  it("SIGINT mid-install: kills the child, restores files, removes created lockfiles, exits 130", async () => {
    const backupDir = backup();
    const exits: number[] = [];
    const out: string[] = [];
    const guard = installInterruptRollback({
      cwd,
      backupDir,
      reinstallHint: "npm install",
      exit: (c) => exits.push(c),
      write: (m) => out.push(m),
      signals: [],
    });

    // A fake "install" that rewrites package.json, creates a stray lockfile, then hangs.
    const script = `
      const fs = require("fs");
      fs.writeFileSync("package.json", '{"name":"app","version":"1.0.0","dependencies":{"x":"2"}}');
      fs.writeFileSync("package-lock.json", "{ half-written");
      fs.writeFileSync("yarn.lock", "stray");
      setInterval(() => {}, 1000);
    `;
    const install = runCommand(process.execPath, ["-e", script], cwd).catch((e: Error) => e);
    // Wait until the child has mutated the tree.
    for (let i = 0; i < 100 && !existsSync(path.join(cwd, "yarn.lock")); i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(activeChildCount()).toBe(1);

    const result = await guard.handle("SIGINT");
    guard.dispose();

    const err = await install;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/killed by SIG(TERM|KILL)/);
    expect(activeChildCount()).toBe(0);

    expect(exits).toEqual([130]);
    expect(result?.restored).toEqual(["package.json", "package-lock.json"]);
    expect(result?.removed).toEqual(["yarn.lock"]);
    expect(readFileSync(path.join(cwd, "package.json"), "utf8")).toBe('{"name":"app","version":"1.0.0"}');
    expect(readFileSync(path.join(cwd, "package-lock.json"), "utf8")).toBe('{"lockfileVersion":3}');
    expect(existsSync(path.join(cwd, "yarn.lock"))).toBe(false);
    expect(out.join("")).toMatch(/Interrupted: restored package\.json, package-lock\.json, yarn\.lock \(removed\)/);
    expect(out.join("")).toMatch(/run `npm install` to resync/);
    expect(out.join("")).toContain(backupDir);
  });

  it("maps SIGTERM to exit 143 and SIGHUP to 129", async () => {
    for (const [sig, code] of [
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const) {
      const exits: number[] = [];
      const guard = installInterruptRollback({
        cwd,
        backupDir: backup(),
        exit: (c) => exits.push(c),
        write: () => {},
        signals: [],
      });
      await guard.handle(sig);
      guard.dispose();
      expect(exits).toEqual([code]);
    }
  });

  it("a second signal while handling does not restore or exit twice", async () => {
    const exits: number[] = [];
    let restores = 0;
    const guard = installInterruptRollback({
      cwd,
      backupDir: backup(),
      exit: (c) => exits.push(c),
      write: (m) => {
        if (m.includes("Interrupted")) restores++;
      },
      signals: [],
    });
    const first = guard.handle("SIGINT");
    const second = await guard.handle("SIGINT");
    await first;
    guard.dispose();
    expect(second).toBeNull();
    expect(exits).toEqual([130]);
    expect(restores).toBe(1);
  });

  it("registers process signal listeners and removes them on dispose", () => {
    const before = process.listenerCount("SIGINT");
    const guard = installInterruptRollback({ cwd, backupDir: backup(), exit: () => {}, write: () => {} });
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    expect(process.listenerCount("SIGTERM")).toBeGreaterThan(0);
    guard.dispose();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
