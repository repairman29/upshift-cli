import { existsSync, readFileSync, readdirSync } from "fs";
import path from "path";
import semver from "semver";
import type { PackageManager } from "./package-manager.js";

/**
 * Peer-dependency conflict detection.
 *
 * Two sources:
 *  1. Pre-flight: compare the upgrade target against what is installed in node_modules
 *     (packages that peer-depend on the target, and the target's own peers).
 *  2. Post-failure: parse npm ERESOLVE / pnpm ERR_PNPM_PEER_DEP_ISSUES / yarn peer warnings
 *     so a failed install surfaces *which* peer is the problem and how to fix it.
 */

export type PeerConflict = {
  /** The package that must satisfy the range (e.g. "react"). */
  peer: string;
  /** The range that is required (e.g. "^17.0.0"). */
  required: string;
  /** The version that is (or would be) present, when known. */
  found?: string;
  /** The package declaring the peer requirement (e.g. "react-dom"). */
  requiredBy?: string;
  requiredByVersion?: string;
};

export class PeerDependencyConflictError extends Error {
  readonly code = "PEER_DEP_CONFLICT";
  constructor(
    message: string,
    readonly conflicts: PeerConflict[]
  ) {
    super(message);
    this.name = "PeerDependencyConflictError";
  }
}

const NAME = String.raw`((?:@[^/\s"'@]+\/)?[^/\s"'@]+)`;

function key(c: PeerConflict): string {
  return [c.peer, c.required, c.found ?? "", c.requiredBy ?? "", c.requiredByVersion ?? ""].join("|");
}

function dedupe(conflicts: PeerConflict[]): PeerConflict[] {
  const seen = new Map<string, PeerConflict>();
  for (const c of conflicts) if (!seen.has(key(c))) seen.set(key(c), c);
  return [...seen.values()];
}

/** Parse package-manager output (stderr + stdout) for peer-dependency conflicts. */
export function parsePeerConflicts(output: string): PeerConflict[] {
  if (!output) return [];
  const lines = output
    .replace(/\x1b\[[0-9;]*m/g, "") // strip ANSI colours
    .split(/\r?\n/)
    .map((l) => l.replace(/^npm (?:ERR!|error|warn|WARN)\s?/, ""));

  const conflicts: PeerConflict[] = [];

  // ---- npm ERESOLVE -------------------------------------------------------------
  const found = new Map<string, string>();
  for (const l of lines) {
    const m = l.match(new RegExp(`^\\s*Found: ${NAME}@(\\S+)`));
    if (m) found.set(m[1], m[2]);
  }
  for (let i = 0; i < lines.length; i++) {
    const peerLine = lines[i].match(new RegExp(`^\\s*peer(?:Optional)? ${NAME}@"([^"]+)" from ${NAME}@(\\S+)`));
    if (peerLine) {
      conflicts.push({
        peer: peerLine[1],
        required: peerLine[2],
        found: found.get(peerLine[1]),
        requiredBy: peerLine[3],
        requiredByVersion: peerLine[4],
      });
    }
  }
  if (conflicts.length === 0) {
    for (const l of lines) {
      const m = l.match(new RegExp(`Conflicting peer dependency: ${NAME}@(\\S+)`));
      if (m) conflicts.push({ peer: m[1], required: m[2], found: found.get(m[1]) });
    }
  }

  // ---- pnpm ---------------------------------------------------------------------
  // └─┬ react-dom 17.0.2
  //   └── ✕ unmet peer react@^17.0.0: found 18.2.0
  let parent: { name: string; version: string } | undefined;
  for (const l of lines) {
    const p = l.match(new RegExp(`[┬─]\\s+${NAME}\\s+(\\d[^\\s]*)\\s*$`));
    if (p && !l.includes("peer")) parent = { name: p[1], version: p[2] };
    const m = l.match(new RegExp(`(?:✕|x)\\s+(?:unmet|missing) peer ${NAME}@(\\S+?)(?::\\s+found\\s+(\\S+))?\\s*$`));
    if (m) {
      conflicts.push({
        peer: m[1],
        required: m[2],
        found: m[3],
        requiredBy: parent?.name,
        requiredByVersion: parent?.version,
      });
    }
  }

  // ---- yarn v1 -------------------------------------------------------------------
  // warning " > react-dom@17.0.2" has incorrect peer dependency "react@^17.0.0".
  for (const l of lines) {
    const m = l.match(
      new RegExp(`"[^"]*?${NAME}@([^"\\s]+)" has (?:incorrect|unmet) peer dependency "${NAME}@([^"]+)"`)
    );
    if (m) conflicts.push({ peer: m[3], required: m[4], requiredBy: m[1], requiredByVersion: m[2] });
  }

  // ---- yarn berry (YN0060) -------------------------------------------------------
  // react is listed by your project with version 18.2.0, which doesn't satisfy what react-dom (p1a2b3) requests (^17.0.0).
  for (const l of lines) {
    const m = l.match(
      new RegExp(
        `${NAME} is listed by your project with version (\\S+?), which doesn't satisfy what ${NAME}(?: \\([^)]*\\))? requests \\(([^)]+)\\)`
      )
    );
    if (m) conflicts.push({ peer: m[1], found: m[2], requiredBy: m[3], required: m[4] });
  }

  return dedupe(conflicts);
}

type InstalledPkg = {
  name: string;
  version: string;
  peerDependencies?: Record<string, string>;
};

function readPkg(file: string): InstalledPkg | null {
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as InstalledPkg;
    return pkg && typeof pkg.name === "string" && typeof pkg.version === "string" ? pkg : null;
  } catch {
    return null;
  }
}

/** List top-level packages installed in `<dir>/node_modules` (including scoped packages). */
export function listInstalledPackages(dir: string): InstalledPkg[] {
  const nm = path.join(dir, "node_modules");
  if (!existsSync(nm)) return [];
  const out: InstalledPkg[] = [];
  let names: string[];
  try {
    names = readdirSync(nm);
  } catch {
    return [];
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      let scoped: string[] = [];
      try {
        scoped = readdirSync(path.join(nm, name));
      } catch {
        continue;
      }
      for (const sub of scoped) {
        const pkg = readPkg(path.join(nm, name, sub, "package.json"));
        if (pkg) out.push(pkg);
      }
      continue;
    }
    const pkg = readPkg(path.join(nm, name, "package.json"));
    if (pkg) out.push(pkg);
  }
  return out;
}

function satisfies(version: string, range: string): boolean | null {
  // Non-semver specs (workspace:, file:, git URLs, tags) cannot be judged here.
  if (!semver.valid(version) || semver.validRange(range) === null) return null;
  return semver.satisfies(version, range, { includePrerelease: true });
}

/**
 * Pre-flight check before upgrading `packageName` to `targetVersion`.
 *
 * - `dependents`: installed packages whose peerDependencies on `packageName` reject `targetVersion`.
 * - `targetPeers`: peers that the target version itself declares (pass them in, e.g. from
 *   `npm view <pkg>@<ver> peerDependencies --json`) that installed versions do not satisfy.
 *
 * `dirs` are project directories whose node_modules to inspect (the package dir and, in a
 * workspace, the root where dependencies are hoisted). First match per package name wins.
 */
export function findPeerConflicts(
  dirs: string[],
  packageName: string,
  targetVersion: string,
  targetPeers: Record<string, string> = {}
): PeerConflict[] {
  const installed = new Map<string, InstalledPkg>();
  for (const dir of dirs) {
    for (const pkg of listInstalledPackages(dir)) {
      if (!installed.has(pkg.name)) installed.set(pkg.name, pkg);
    }
  }

  const conflicts: PeerConflict[] = [];
  for (const pkg of installed.values()) {
    if (pkg.name === packageName) continue;
    const range = pkg.peerDependencies?.[packageName];
    if (typeof range !== "string") continue;
    if (satisfies(targetVersion, range) === false) {
      conflicts.push({
        peer: packageName,
        required: range,
        found: targetVersion,
        requiredBy: pkg.name,
        requiredByVersion: pkg.version,
      });
    }
  }

  for (const [peer, range] of Object.entries(targetPeers)) {
    if (typeof range !== "string") continue;
    const present = installed.get(peer);
    if (!present) continue; // missing peers are installed automatically by npm 7+/pnpm; not a conflict
    if (satisfies(present.version, range) === false) {
      conflicts.push({
        peer,
        required: range,
        found: present.version,
        requiredBy: packageName,
        requiredByVersion: targetVersion,
      });
    }
  }

  return dedupe(conflicts);
}

export function describePeerConflict(c: PeerConflict): string {
  const who = c.requiredBy ? `${c.requiredBy}${c.requiredByVersion ? `@${c.requiredByVersion}` : ""}` : "A dependency";
  const found = c.found ? ` (found ${c.peer}@${c.found})` : "";
  return `${who} requires peer ${c.peer}@${c.required}${found}.`;
}

/** Actionable next steps for a set of conflicts. */
export function formatPeerConflictHelp(
  conflicts: PeerConflict[],
  ctx: { packageManager: PackageManager; packageName: string; targetVersion?: string | null }
): string[] {
  const lines: string[] = [];
  for (const c of conflicts) lines.push(`  - ${describePeerConflict(c)}`);
  lines.push("How to fix:");

  const dependents = [
    ...new Set(
      conflicts
        .filter((c) => c.peer === ctx.packageName && c.requiredBy && c.requiredBy !== ctx.packageName)
        .map((c) => c.requiredBy as string)
    ),
  ];
  const peersOfTarget = [
    ...new Set(
      conflicts.filter((c) => c.requiredBy === ctx.packageName && c.peer !== ctx.packageName).map((c) => c.peer)
    ),
  ];

  let step = 1;
  if (dependents.length > 0) {
    lines.push(
      `  ${step++}. Upgrade the packages that pin the old ${ctx.packageName} range first: ${dependents
        .map((d) => `\`upshift upgrade ${d}\``)
        .join(", ")}.`
    );
  }
  if (peersOfTarget.length > 0) {
    lines.push(
      `  ${step++}. Upgrade the peers ${ctx.packageName}${ctx.targetVersion ? `@${ctx.targetVersion}` : ""} needs: ${peersOfTarget
        .map((p) => `\`upshift upgrade ${p}\``)
        .join(", ")}.`
    );
  }
  const ranges = [...new Set(conflicts.filter((c) => c.peer === ctx.packageName).map((c) => c.required))];
  if (ranges.length > 0) {
    lines.push(
      `  ${step++}. Or pick a ${ctx.packageName} version that satisfies ${ranges.join(" and ")}: \`upshift upgrade ${ctx.packageName} --to <version>\`.`
    );
  }
  if (ctx.packageManager === "npm") {
    lines.push(
      `  ${step++}. Last resort (skips peer checks; may break at runtime): \`npm install ${ctx.packageName}${ctx.targetVersion ? `@${ctx.targetVersion}` : ""} --legacy-peer-deps\`.`
    );
  } else if (ctx.packageManager === "pnpm") {
    lines.push(
      `  ${step++}. Last resort: allow the range via "pnpm.peerDependencyRules.allowedVersions" in package.json.`
    );
  } else {
    lines.push(`  ${step++}. Last resort: yarn only warns on peer mismatches; verify with your test suite.`);
  }
  lines.push(`  Inspect the tree with \`upshift explain ${ctx.packageName} --risk\`.`);
  return lines;
}

/**
 * If `error` (typically from runCommand) is an install failure caused by peer conflicts, return a
 * PeerDependencyConflictError with an actionable message. Otherwise null.
 */
export function toPeerConflictError(
  error: unknown,
  ctx: { packageManager: PackageManager; packageName: string; targetVersion?: string | null }
): PeerDependencyConflictError | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const output = [e.stderr, e.stdout, e.message].filter((s): s is string => typeof s === "string").join("\n");
  const isPeerFailure = /ERESOLVE|ERR_PNPM_PEER_DEP_ISSUES|peer dependency|unmet peer|YN0060/i.test(output);
  if (!isPeerFailure) return null;

  const conflicts = parsePeerConflicts(output);
  const target = `${ctx.packageName}${ctx.targetVersion ? `@${ctx.targetVersion}` : ""}`;
  const header = `Peer dependency conflict while installing ${target}${conflicts.length ? ":" : "."}`;
  const body =
    conflicts.length > 0
      ? formatPeerConflictHelp(conflicts, ctx)
      : [
          `  The package manager reported a peer dependency conflict but its output could not be parsed; run \`${ctx.packageManager} install\` to see it.`,
        ].concat(formatPeerConflictHelp([], ctx));
  const err = new PeerDependencyConflictError([header, ...body].join("\n"), conflicts);
  (err as { cause?: unknown }).cause = error;
  return err;
}
