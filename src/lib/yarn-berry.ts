/**
 * Yarn Berry (v2+) support for outdated checks.
 *
 * Berry has no `yarn outdated` (that is a Yarn 1 command): running it fails with a usage error, which
 * made `upshift scan` fail with "no error output" and `upshift debt` report "no upgrade debt".
 * Instead, compare each declared range against the registry's metadata (the same data
 * `npm outdated` uses); `current` is then filled from yarn.lock by the shared lockfile reader, so
 * this works on a cold clone (no node_modules, no install) too.
 */
import { existsSync, readFileSync } from "fs";
import path from "path";
import semver from "semver";
import { fetchWithTimeout } from "./http.js";
import { findLockfileRoot, findWorkspaceRoot } from "./monorepo.js";

/** `current` is "" here: the caller fills it from yarn.lock (see normalizeOutdated). */
export type BerryOutdatedEntry = { name: string; current: string; wanted: string; latest: string; type: string };

const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const DEFAULT_REGISTRY = "https://registry.npmjs.org";

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
}

function packageManagerField(dir: string): string | null {
  try {
    const pkg = JSON.parse(readText(path.join(dir, "package.json")) ?? "") as { packageManager?: unknown };
    return typeof pkg.packageManager === "string" ? pkg.packageManager : null;
  } catch {
    return null;
  }
}

/**
 * True for a Yarn 2+ project: its yarn.lock has a `__metadata:` block (Yarn 1 lockfiles start with
 * "# yarn lockfile v1"), or, before a lockfile exists, `.yarnrc.yml` or `"packageManager": "yarn@2+"`
 * at the project or workspace root.
 */
export function isYarnBerry(cwd: string): boolean {
  const { dir, lockfile } = findLockfileRoot(cwd);
  if (lockfile === "yarn.lock") {
    const text = readText(path.join(dir, "yarn.lock")) ?? "";
    if (/^__metadata:/m.test(text)) return true;
    if (/^# yarn lockfile v1/m.test(text)) return false;
  } else if (lockfile) {
    return false;
  }
  let root: string | null = null;
  try {
    root = findWorkspaceRoot(cwd)?.root ?? null;
  } catch {
    root = null;
  }
  for (const d of root && root !== cwd ? [cwd, root] : [cwd]) {
    const pm = packageManagerField(d);
    const m = pm ? /^yarn@(\d+)/.exec(pm) : null;
    if (m) return Number(m[1]) >= 2;
    if (existsSync(path.join(d, ".yarnrc.yml"))) return true;
  }
  return false;
}

/** `npmRegistryServer` from .yarnrc.yml in `cwd` or its workspace/lockfile root, else the npm registry. */
export function berryRegistry(cwd: string): string {
  const dirs = [cwd, findLockfileRoot(cwd).dir];
  for (const d of dirs) {
    const text = readText(path.join(d, ".yarnrc.yml"));
    const m = text ? /^npmRegistryServer:\s*["']?([^"'\s#]+)["']?/m.exec(text) : null;
    if (m) return m[1].replace(/\/+$/, "");
  }
  return DEFAULT_REGISTRY;
}

/**
 * The registry package and semver range behind a declared spec, or null for specs that don't come
 * from the registry by range: workspace:, patch:, portal:, link:, file:, catalog:, git and URLs.
 * `npm:^1.2.3` and aliases (`npm:real-name@^1.2.3`) are resolved.
 */
export function registrySpec(name: string, spec: string): { pkg: string; range: string } | null {
  let pkg = name;
  let range = spec.trim();
  if (range.startsWith("npm:")) {
    const body = range.slice(4);
    const at = body.indexOf("@", body.startsWith("@") ? 1 : 0);
    if (at > 0) {
      pkg = body.slice(0, at);
      range = body.slice(at + 1);
    } else if (semver.validRange(body)) {
      range = body;
    } else {
      return null;
    }
  }
  if (!range || /[:/#]/.test(range) || !semver.validRange(range)) return null;
  return { pkg, range };
}

type Packument = { "dist-tags"?: { latest?: unknown }; versions?: Record<string, unknown> };

async function fetchPackument(registry: string, pkg: string): Promise<Packument> {
  // Scoped names keep the "@" and encode the "/": @scope%2fname
  const url = `${registry}/${pkg.startsWith("@") ? "@" + encodeURIComponent(pkg.slice(1)) : encodeURIComponent(pkg)}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/vnd.npm.install-v1+json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  return (await res.json()) as Packument;
}

/**
 * Direct dependencies of `cwd` whose range or lockfile entry is behind the registry's `latest`.
 * `current` is left out: the caller fills it from yarn.lock (and drops entries locked at latest).
 * Packages the registry can't serve (private, offline) are skipped with a note on stderr; if none
 * can be fetched the check fails instead of reporting "up to date".
 */
export async function getYarnBerryOutdated(cwd: string): Promise<BerryOutdatedEntry[]> {
  let pkgJson: Record<string, unknown>;
  try {
    pkgJson = JSON.parse(readText(path.join(cwd, "package.json")) ?? "") as Record<string, unknown>;
  } catch (err) {
    throw Object.assign(
      new Error(`Could not read ${path.join(cwd, "package.json")}: ${err instanceof Error ? err.message : err}`),
      { code: "INVALID_PACKAGE_JSON" }
    );
  }

  const wanted: Array<{ name: string; pkg: string; range: string; type: string }> = [];
  const seen = new Set<string>();
  for (const field of DEP_FIELDS) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      if (seen.has(name) || typeof spec !== "string") continue;
      seen.add(name);
      const resolved = registrySpec(name, spec);
      if (resolved) wanted.push({ name, ...resolved, type: field });
    }
  }
  if (wanted.length === 0) return [];

  const registry = berryRegistry(cwd);
  const results: BerryOutdatedEntry[] = [];
  const failed: string[] = [];
  const queue = [...wanted];
  const worker = async () => {
    for (let dep = queue.shift(); dep; dep = queue.shift()) {
      try {
        const doc = await fetchPackument(registry, dep.pkg);
        const latest = typeof doc["dist-tags"]?.latest === "string" ? doc["dist-tags"].latest : null;
        if (!latest || !semver.valid(latest)) throw new Error("no latest version");
        const best = semver.maxSatisfying(Object.keys(doc.versions ?? {}), dep.range);
        results.push({ name: dep.name, current: "", wanted: best ?? "", latest, type: dep.type });
      } catch (err) {
        failed.push(`${dep.name} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, wanted.length) }, worker));

  if (failed.length === wanted.length) {
    throw Object.assign(
      new Error(
        `yarn (Berry) outdated check failed in ${cwd}: the registry ${registry} did not answer for any package: ${failed.slice(0, 3).join("; ")}`
      ),
      { code: "OUTDATED_FAILED" }
    );
  }
  if (failed.length > 0) {
    process.stderr.write(
      `Note: skipped ${failed.length} package${failed.length === 1 ? "" : "s"} the registry ${registry} did not return: ${failed.join(", ")}\n`
    );
  }
  const order = new Map(wanted.map((w, i) => [w.name, i]));
  return results.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
}
