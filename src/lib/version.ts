/**
 * The CLI's own version, read from its package.json at runtime so it can never drift
 * from what was published (no hardcoded version strings).
 */

import { existsSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const PACKAGE_NAME = "upshift-cli";
const FALLBACK_VERSION = "0.0.0-unknown";

let cachedVersion: string | undefined;

/**
 * Walk up from `startDir` to the nearest package.json whose name is upshift-cli.
 * Works from both src/lib/ (tests, ts-node) and the bundled dist/cli.js.
 */
export function findCliVersion(startDir: string): string {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, "utf-8")) as { name?: string; version?: string };
        if (pkg.name === PACKAGE_NAME && typeof pkg.version === "string" && pkg.version) {
          return pkg.version;
        }
      } catch {
        // unreadable or invalid package.json: keep walking up
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return FALLBACK_VERSION;
    dir = parent;
  }
}

/** The installed upshift-cli version (e.g. "0.5.7"). */
export function getCliVersion(): string {
  if (cachedVersion === undefined) {
    cachedVersion = findCliVersion(path.dirname(fileURLToPath(import.meta.url)));
  }
  return cachedVersion;
}

/** User-Agent sent to public registries (PyPI, crates.io), e.g. "upshift-cli/0.6.0 (https://github.com/repairman29/upshift-cli)". */
export function getUserAgent(): string {
  return `${PACKAGE_NAME}/${getCliVersion()} (https://github.com/repairman29/upshift-cli)`;
}
