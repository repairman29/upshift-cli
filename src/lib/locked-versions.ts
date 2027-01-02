/**
 * Resolve the version a project is actually on when `node_modules` is not installed.
 *
 * `npm outdated --json` and `pnpm outdated --json` omit `current` in a fresh clone (before
 * `npm ci` / `pnpm install`). Rendering that verbatim printed `undefined -> 3.11.0`, and
 * classifying `undefined` against `latest` made `debt` call five-major jumps "patch".
 * The lockfile records the version CI will install, so read it from there; failing that, use the
 * lowest version the package.json range allows. Each filled version says where it came from.
 */
import { readFileSync } from "fs";
import path from "path";
import semver from "semver";
import { findLockfileRoot } from "./monorepo.js";

/** Where a filled-in `current` came from. Absent when the package manager reported it itself. */
export type CurrentSource = "lockfile" | "package.json";

type OutdatedLike = { name: string; current?: string; wanted?: string; latest?: string };

const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
}

/**
 * Declared ranges from `<dir>/package.json`. The first field that declares a package wins, so a
 * peer range only counts when nothing else declares it.
 */
export function readDeclaredRanges(dir: string): Map<string, string> {
  const ranges = new Map<string, string>();
  const raw = readText(path.join(dir, "package.json"));
  if (!raw) return ranges;
  try {
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    for (const field of DEP_FIELDS) {
      const deps = pkg[field];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, range] of Object.entries(deps as Record<string, unknown>)) {
        if (typeof range === "string" && !ranges.has(name)) ranges.set(name, range);
      }
    }
  } catch {
    // unreadable package.json: no declared ranges
  }
  return ranges;
}

export function cleanVersion(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // pnpm appends peer suffixes: "18.3.1(react@18.3.1)" (v6+) or "18.2.0_react@18.2.0" (v5).
  // Neither "(" nor "_" can occur in a semver version, so cut there.
  const version = v.trim().replace(/[(_].*$/, "");
  return semver.valid(version) ? version : null;
}

/** package-lock.json / npm-shrinkwrap.json, lockfile v1, v2 and v3. `importer` is the workspace dir relative to the lockfile root ("" at the root). */
export function versionsFromNpmLock(text: string, importer = ""): Map<string, string> {
  const out = new Map<string, string>();
  let lock: { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, { version?: unknown }> };
  try {
    lock = JSON.parse(text);
  } catch {
    return out;
  }
  if (lock.packages && typeof lock.packages === "object") {
    const prefixes = importer ? [`${importer}/node_modules/`, "node_modules/"] : ["node_modules/"];
    // A workspace's own node_modules entry wins over the hoisted one.
    for (const prefix of [...prefixes].reverse()) {
      for (const [key, entry] of Object.entries(lock.packages)) {
        if (!key.startsWith(prefix)) continue;
        const name = key.slice(prefix.length);
        if (name.includes("/node_modules/")) continue; // nested (transitive) copy
        const version = cleanVersion(entry?.version);
        if (version) out.set(name, version);
      }
    }
    return out;
  }
  // lockfile v1: top-level "dependencies" map
  for (const [name, entry] of Object.entries(lock.dependencies ?? {})) {
    const version = cleanVersion(entry?.version);
    if (version) out.set(name, version);
  }
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  return /^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t;
}

/**
 * pnpm-lock.yaml (lockfile v5–v9) without a YAML dependency. Reads the importer for `importer`
 * ("." at the root): `importers.<dir>.<depField>.<name>.version` (v6+), `<name>: <version>` (v5),
 * or the top-level dependency sections of a single-project v5/v6 lockfile.
 */
export function versionsFromPnpmLock(text: string, importer = "."): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const indentOf = (l: string) => l.length - l.trimStart().length;

  // Find the block holding the dependency sections and its indentation.
  let start = -1;
  let baseIndent = 0;
  const importersAt = lines.findIndex((l) => /^importers:\s*$/.test(l));
  if (importersAt >= 0) {
    for (let i = importersAt + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim() || l.trimStart().startsWith("#")) continue;
      if (indentOf(l) === 0) break;
      const m = /^(\s+)(.+?):\s*$/.exec(l);
      if (m && unquote(m[2]) === importer) {
        start = i + 1;
        baseIndent = m[1].length + 2;
        break;
      }
    }
  } else if (importer === ".") {
    start = 0;
    baseIndent = 0;
  }
  if (start < 0) return out;

  let inSection = false;
  let sectionIndent = 0;
  let pending: { name: string; indent: number } | null = null;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    const indent = indentOf(l);
    if (importersAt >= 0 && indent < baseIndent) break; // left this importer
    const text = l.trim();

    if (indent === baseIndent) {
      inSection = /^(dependencies|devDependencies|optionalDependencies):\s*$/.test(text);
      sectionIndent = indent;
      pending = null;
      continue;
    }
    if (!inSection || indent <= sectionIndent) continue;

    const entry = /^(.+?):\s*(.*)$/.exec(text);
    if (!entry) continue;
    if (pending && indent > pending.indent) {
      if (entry[1] === "version") {
        const version = cleanVersion(unquote(entry[2]));
        if (version) out.set(pending.name, version);
      }
      continue;
    }
    const name = unquote(entry[1]);
    const value = unquote(entry[2]);
    if (value) {
      const version = cleanVersion(value); // v5: "name: 1.2.3"
      if (version) out.set(name, version);
      pending = null;
    } else {
      pending = { name, indent };
    }
  }
  return out;
}

/**
 * The package name of a yarn.lock descriptor: everything before the first "@" that is not the
 * scope's leading "@". `@scope/pkg@npm:^1`, `alias@npm:real@^1` and
 * `typescript@patch:typescript@npm%3A~5.4.5#...` give `@scope/pkg`, `alias` and `typescript`.
 */
export function yarnDescriptorName(descriptor: string): string | null {
  const at = descriptor.indexOf("@", descriptor.startsWith("@") ? 1 : 0);
  return at > 0 ? descriptor.slice(0, at) : null;
}

/** yarn.lock (classic v1 and Berry). `ranges` picks the entry matching each declared range. */
export function versionsFromYarnLock(text: string, ranges: Map<string, string>): Map<string, string> {
  const byKey = new Map<string, string>();
  const byName = new Map<string, Set<string>>();
  let keys: string[] = [];
  let version: string | null = null;
  let local = false;

  const flush = () => {
    // Berry workspace / portal / link entries ("0.0.0-use.local", resolution "x@workspace:...")
    // are the project's own packages, not registry versions.
    if (version && !local) {
      for (const key of keys) {
        byKey.set(key, version);
        const name = yarnDescriptorName(key);
        if (!name) continue;
        if (!byName.has(name)) byName.set(name, new Set());
        byName.get(name)!.add(version);
      }
    }
    keys = [];
    version = null;
    local = false;
  };

  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    if (!raw.trim() || raw.startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      flush();
      // Yarn 1 quotes each descriptor (`"a@^1", "a@^1.2":`); Berry quotes the whole list
      // (`"a@npm:^1, a@npm:^1.2":`). Split first, then strip whatever quotes are left on each part.
      keys = raw
        .replace(/:\s*$/, "")
        .split(/,\s*/)
        .map((k) => k.trim().replace(/^"/, "").replace(/"$/, ""))
        .filter(Boolean);
      continue;
    }
    if (keys.length === 0) continue;
    const v = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(raw);
    if (v && version === null) {
      version = cleanVersion(v[1]);
      if (/-use\.local$/.test(v[1])) local = true;
      continue;
    }
    const res = /^\s+resolution:\s+"?([^"]+)"?\s*$/.exec(raw);
    if (res && /@(workspace|portal|link|file):/.test(res[1])) local = true;
  }
  flush();

  const out = new Map<string, string>();
  for (const [name, range] of ranges) {
    const exact = byKey.get(`${name}@${range}`) ?? byKey.get(`${name}@npm:${range}`);
    if (exact) {
      out.set(name, exact);
      continue;
    }
    const versions = byName.get(name);
    if (versions?.size === 1) out.set(name, [...versions][0]);
  }
  return out;
}

/** bun.lock (Bun ≥1.2 text lockfile; JSON with trailing commas). The binary bun.lockb is not readable. */
export function versionsFromBunLock(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let lock: { packages?: Record<string, unknown> };
  try {
    lock = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return out;
  }
  for (const [name, entry] of Object.entries(lock.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const spec = entry[0];
    const version = cleanVersion(spec.slice(spec.lastIndexOf("@") + 1));
    if (version && spec.slice(0, spec.lastIndexOf("@")) === name) out.set(name, version);
  }
  return out;
}

/** Versions pinned by the lockfile that governs `cwd` (its own, or the workspace root's). */
export function readLockedVersions(cwd: string): Map<string, string> {
  const { dir, lockfile } = findLockfileRoot(cwd);
  if (!lockfile) return new Map();
  const text = readText(path.join(dir, lockfile));
  if (text === null) return new Map();
  const rel = path.relative(dir, cwd).split(path.sep).join("/");

  switch (lockfile) {
    case "package-lock.json":
    case "npm-shrinkwrap.json":
      return versionsFromNpmLock(text, rel);
    case "pnpm-lock.yaml":
      return versionsFromPnpmLock(text, rel || ".");
    case "yarn.lock":
      return versionsFromYarnLock(text, readDeclaredRanges(cwd));
    case "bun.lock":
      return versionsFromBunLock(text);
    default:
      return new Map();
  }
}

/**
 * The lowest version a package.json range allows ("^5.10.0" → "5.10.0"), or null for ranges
 * that don't pin a meaningful floor ("*", "latest", git/file/workspace/npm-alias specs).
 */
export function versionFromRange(range: string): string | null {
  const r = range.trim();
  if (!r || /^[*xX]$/.test(r) || /^(latest|next)$/.test(r) || /[:/]/.test(r)) return null;
  if (!semver.validRange(r)) return null;
  try {
    const min = semver.minVersion(r);
    return min && min.version !== "0.0.0" ? min.version : null;
  } catch {
    return null;
  }
}

/** A dist-tag spec ("latest", "next", "beta"), which an install resolves to `wanted`. */
function isDistTag(range: string): boolean {
  return /^[a-z][\w.-]*$/i.test(range.trim()) && semver.validRange(range) === null;
}

/** Packages that `<dir>/package.json` declares only as peerDependencies. */
function readPeerOnlyNames(dir: string): Set<string> {
  try {
    const pkg = JSON.parse(readText(path.join(dir, "package.json")) ?? "{}") as Record<string, object | undefined>;
    const installed = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
    return new Set(Object.keys(pkg.peerDependencies ?? {}).filter((name) => !(name in installed)));
  } catch {
    return new Set();
  }
}

function hasCurrent(current: unknown): current is string {
  return typeof current === "string" && current.trim() !== "" && current !== "undefined";
}

/**
 * Fill `current` for entries the package manager left blank (no `node_modules`): from the
 * lockfile; else (no lockfile entry) from the declared range: the `wanted` version the package
 * manager resolved for it, which is what a fresh install gets, falling back to the range floor.
 * Sets `currentSource` on filled entries.
 * Entries that can't be resolved keep an empty `current` (never the string "undefined").
 * The lockfile is only read when at least one entry needs it.
 */
export function fillMissingCurrent<T extends OutdatedLike>(
  cwd: string,
  entries: T[]
): Array<T & { current: string; currentSource?: CurrentSource }> {
  if (entries.every((e) => hasCurrent(e.current))) {
    return entries as Array<T & { current: string; currentSource?: CurrentSource }>;
  }
  const locked = readLockedVersions(cwd);
  const ranges = readDeclaredRanges(cwd);
  return entries.map((e) => {
    if (hasCurrent(e.current)) return e as T & { current: string };
    const fromLock = locked.get(e.name);
    if (fromLock) return { ...e, current: fromLock, currentSource: "lockfile" as const };
    // Without a lockfile a fresh install resolves the range to `wanted` ("ms": ">=1.0.0" installs
    // 2.1.3, not 1.0.0); the range floor is only a fallback when `wanted` is unusable.
    // An alias ("npm:real@^1.2.3") is compared by the range inside it.
    const range = ranges.get(e.name)?.replace(/^npm:(?:.+@)?/, "");
    const wanted = typeof e.wanted === "string" ? semver.valid(e.wanted.trim()) : null;
    const wantedFits = range && wanted && (semver.satisfies(wanted, range) || isDistTag(range));
    const fromRange = wantedFits ? wanted : range ? versionFromRange(range) : null;
    if (fromRange) return { ...e, current: fromRange, currentSource: "package.json" as const };
    return { ...e, current: "" };
  });
}

/** "5.10.0 (from lockfile)" for display; "not installed" when nothing is known. */
export function formatCurrent(entry: { current?: string; currentSource?: CurrentSource }): string {
  if (!hasCurrent(entry.current)) return "not installed";
  return entry.currentSource ? `${entry.current} (from ${entry.currentSource})` : entry.current;
}

/**
 * Fill missing `current` (see {@link fillMissingCurrent}), then drop entries that turn out not to
 * be outdated: without node_modules npm/pnpm list every uninstalled dependency, even one already
 * locked at `latest` ("ms: undefined -> 2.1.3 (latest 2.1.3)"), which inflated `debt` with
 * phantom patch work. An entry the package manager reported a `current` for is dropped only when that is
 * newer than `latest` and nothing newer fits the range (an installed prerelease): moving to `latest`
 * would be a downgrade.
 * A peer-only dependency with no known version (`"react": "*"`, not installed) is dropped too: it is a
 * compatibility statement for the consuming app, not something this project is behind on.
 */
export function normalizeOutdated<T extends OutdatedLike>(
  cwd: string,
  entries: T[]
): Array<T & { current: string; currentSource?: CurrentSource }> {
  const filled = fillMissingCurrent(cwd, entries);
  const peerOnly = filled.some((e) => !hasCurrent(e.current)) ? readPeerOnlyNames(cwd) : null;
  return filled.filter((e) => {
    if (!hasCurrent(e.current)) return !peerOnly?.has(e.name);
    const latest = e.latest ? semver.valid(e.latest) : null;
    if (!latest || !semver.valid(e.current)) return true;
    if (e.currentSource) return semver.lt(e.current, latest);
    const wanted = e.wanted ? semver.valid(e.wanted) : null;
    return !(semver.gt(e.current, latest) && wanted && semver.lte(wanted, e.current));
  });
}
