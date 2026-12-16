#!/usr/bin/env node
/**
 * Measures CLI startup time from spawn to first 'Usage:' string in stdout.
 * Usage: node scripts/bench-startup.mjs
 * Output: {"startup_ms": N}
 */
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function benchStartup() {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(
      process.execPath,
      ["--loader", "ts-node/esm", "src/cli.ts", "--help"],
      {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1" },
      }
    );

    let found = false;
    let buffer = "";

    child.stdout.on("data", (chunk) => {
      if (found) return;
      buffer += chunk.toString();
      if (buffer.includes("Usage:")) {
        found = true;
        resolve(Date.now() - start);
        child.kill();
      }
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!found) reject(new Error("Timed out waiting for 'Usage:' in stdout"));
    }, 30_000);

    child.on("close", () => {
      clearTimeout(timer);
      if (!found) reject(new Error("Process exited without 'Usage:' in stdout"));
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (!found) reject(err);
    });
  });
}

const startup_ms = await benchStartup();
console.log(JSON.stringify({ startup_ms }));
