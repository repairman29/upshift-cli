/**
 * Peer-range violations in pnpm-lock.yaml.
 *
 * Since pnpm 8 `strict-peer-dependencies` is off by default: `pnpm add` prints "unmet peer", exits 0 and
 * locks the mismatch. The lockfile records which version every package's peers resolved to, for every
 * workspace package at once, so the mismatch can be read from there.
 */
import { readFileSync } from "fs";
import path from "path";
import { cleanVersion } from "./locked-versions.js";
import type { PeerConflict } from "./peer-deps.js";
import { satisfies } from "./rollback-peers.js";

type YamlNode = string | YamlNode[] | { [key: string]: YamlNode };
type YamlMap = { [key: string]: YamlNode };

const isMap = (v: YamlNode | undefined): v is YamlMap => typeof v === "object" && !Array.isArray(v);
const mapAt = (v: YamlNode | undefined, key: string): YamlMap => {
  const child = isMap(v) ? v[key] : undefined;
  return isMap(child) ? child : {};
};
const stripQuotes = (s: string): string => (/^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s);

/**
 * The subset of YAML pnpm writes: nested block maps and lists of scalars. Every scalar stays a string, and
 * so does a flow value (`{integrity: ...}`), which nothing here needs.
 */
export function parseBlockYaml(text: string): YamlMap {
  const root: YamlMap = Object.create(null);
  const stack: Array<{ indent: number; node: YamlMap; parent?: YamlMap; key?: string }> = [{ indent: -1, node: root }];
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const content = line.trim();
    if (!content || content.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const isItem = content.startsWith("- ");
    // YAML allows a list at the same indentation as its key.
    while (stack.length > 1 && (isItem ? stack.at(-1)!.indent > indent : stack.at(-1)!.indent >= indent)) stack.pop();
    const top = stack.at(-1)!;
    if (isItem) {
      if (!top.parent || top.key === undefined) continue;
      const list = top.parent[top.key];
      const item = stripQuotes(
        content
          .slice(2)
          .replace(/\s+#.*$/, "")
          .trim()
      );
      if (Array.isArray(list)) list.push(item);
      else top.parent[top.key] = [item];
      continue;
    }
    const entry = /^('(?:[^']|'')*'|"[^"]*"|[^'"].*?):(?:\s+(.*))?$/.exec(content);
    // Keep the fields of an entry that can't be read (`? very long key`) away from the one before it.
    const key = entry ? stripQuotes(entry[1]) : content;
    const value = entry?.[2]?.replace(/(^|\s+)#.*$/, "").trim();
    if (value) {
      top.node[key] = stripQuotes(value);
      continue;
    }
    const node: YamlMap = Object.create(null);
    top.node[key] = node;
    stack.push({ indent, node, parent: top.node, key });
  }
  return root;
}

/** Peer conflicts among the locked packages. Lockfile v5 to v9; missing peers are not reported. */
export function findPnpmLockPeerConflicts(text: string): PeerConflict[] {
  const lock = parseBlockYaml(text);
  const packages = mapAt(lock, "packages");
  // v9 moved the resolved dependencies to `snapshots`; before that `packages` had both.
  const resolved = isMap(lock.snapshots) ? lock.snapshots : packages;
  const conflicts = new Map<string, PeerConflict>();
  for (const [key, entry] of Object.entries(resolved)) {
    // v9 "react-dom@18.3.1(react@18.3.1)", v6 "/react-dom@18.3.1(react@18.3.1)", v5 "/react-dom/18.3.1_react@18.3.1"
    const id = /^\/?((?:@[^/@]+\/)?[^/@]+)[@/]([^(_]+)/.exec(key);
    if (!id) continue;
    const peers = mapAt(packages[key] ?? packages[key.replace(/\(.*$/, "")], "peerDependencies");
    const found: YamlMap = { ...mapAt(entry, "optionalDependencies"), ...mapAt(entry, "dependencies") };
    for (const [peer, required] of Object.entries(peers)) {
      const version = cleanVersion(found[peer]);
      if (!version || typeof required !== "string" || satisfies(version, required)) continue;
      const conflict = { peer, required, found: version, requiredBy: id[1], requiredByVersion: id[2] };
      // One package can be locked several times, once per set of peers.
      conflicts.set(JSON.stringify(conflict), conflict);
    }
  }
  return [...conflicts.values()];
}

/** The project's `peerDependencyRules`, from pnpm-workspace.yaml (pnpm 10+) and package.json's `pnpm` field. */
function readPeerRules(lockDir: string): YamlMap[] {
  const read = (file: string, parse: (text: string) => YamlNode): YamlMap => {
    try {
      return mapAt(parse(readFileSync(path.join(lockDir, file), "utf8")), "peerDependencyRules");
    } catch {
      return {};
    }
  };
  return [
    read("pnpm-workspace.yaml", parseBlockYaml),
    read("package.json", (text) => mapAt(JSON.parse(text.replace(/^\uFEFF/, "")) as YamlMap, "pnpm")),
  ];
}

/** Whether the project told pnpm to accept this mismatch (`allowedVersions`, `allowAny`). */
function isAllowed(conflict: PeerConflict, rules: YamlMap): boolean {
  const anyOf = Array.isArray(rules.allowAny) ? rules.allowAny : [];
  const matches = (pattern: YamlNode) =>
    typeof pattern === "string" &&
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(conflict.peer);
  if (anyOf.some(matches)) return true;
  return Object.entries(mapAt(rules, "allowedVersions")).some(([selector, range]) => {
    // "react", or only for one dependent: "card>react", "card@1>react"
    const at = selector.lastIndexOf(">");
    if (selector.slice(at + 1) !== conflict.peer || typeof range !== "string") return false;
    const parent = /^(@?[^@]+)(?:@(.+))?$/.exec(selector.slice(0, Math.max(at, 0)));
    if (parent && parent[1] !== conflict.requiredBy) return false;
    if (parent?.[2] && !satisfies(conflict.requiredByVersion ?? "", parent[2])) return false;
    return satisfies(conflict.found ?? "", range);
  });
}

/** Peer conflicts in the pnpm-lock.yaml at `file`, without those the project allows. */
export function readPnpmPeerConflicts(file: string): PeerConflict[] {
  const conflicts = findPnpmLockPeerConflicts(readFileSync(file, "utf8"));
  if (conflicts.length === 0) return conflicts;
  const rules = readPeerRules(path.dirname(file));
  return conflicts.filter((c) => !rules.some((r) => isAllowed(c, r)));
}
