/**
 * Proves that scripts/bench-startup.mjs exists and emits valid JSON with
 * a positive startup_ms field.  Fails on the base commit (file absent) and
 * passes on the head commit (file present).
 */
import { spawnSync } from "child_process";
import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bench-startup.mjs");

describe("bench-startup script", () => {
  it("scripts/bench-startup.mjs exists", () => {
    expect(existsSync(SCRIPT)).toBe(true);
  });

  it(
    "outputs JSON with a positive startup_ms when run",
    () => {
      const result = spawnSync(process.execPath, [SCRIPT], {
        cwd: ROOT,
        encoding: "utf-8",
        timeout: 60_000,
      });
      expect(result.status, `stderr: ${result.stderr}`).toBe(0);
      const json = JSON.parse(result.stdout.trim());
      expect(typeof json.startup_ms).toBe("number");
      expect(json.startup_ms).toBeGreaterThan(0);
    },
    60_000,
  );
});
