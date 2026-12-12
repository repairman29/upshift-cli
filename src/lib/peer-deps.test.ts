import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import {
  findPeerConflicts,
  formatPeerConflictHelp,
  listInstalledPackages,
  parsePeerConflicts,
  PeerDependencyConflictError,
  toPeerConflictError,
} from "./peer-deps.js";

const NPM8_ERESOLVE = `npm ERR! code ERESOLVE
npm ERR! ERESOLVE unable to resolve dependency tree
npm ERR!
npm ERR! While resolving: my-app@1.0.0
npm ERR! Found: react@18.2.0
npm ERR! node_modules/react
npm ERR!   react@"^18.2.0" from the root project
npm ERR!
npm ERR! Could not resolve dependency:
npm ERR! peer react@"^17.0.0" from react-dom@17.0.2
npm ERR! node_modules/react-dom
npm ERR!   react-dom@"17" from the root project
npm ERR!
npm ERR! Fix the upstream dependency conflict, or retry
npm ERR! this command with --force or --legacy-peer-deps`;

const NPM10_ERESOLVE = `npm error code ERESOLVE
npm error ERESOLVE could not resolve
npm error
npm error While resolving: @testing-library/react@12.1.5
npm error Found: @types/react@18.3.1
npm error node_modules/@types/react
npm error   dev @types/react@"^18" from the root project
npm error
npm error Could not resolve dependency:
npm error peerOptional @types/react@"<18.0.0" from @testing-library/react@12.1.5
npm error node_modules/@testing-library/react
npm error
npm error Conflicting peer dependency: @types/react@17.0.80`;

const PNPM_PEER = `\u001b[31m ERR_PNPM_PEER_DEP_ISSUES \u001b[39m Unmet peer dependencies

.
└─┬ react-dom 17.0.2
  └── ✕ unmet peer react@^17.0.0: found 18.2.0
└─┬ @storybook/react 6.5.0
  └── ✕ missing peer @babel/core@^7.0.0`;

const YARN1 = `warning " > react-dom@17.0.2" has incorrect peer dependency "react@^17.0.0".
warning " > @scope/plugin@1.2.3" has unmet peer dependency "@scope/core@^2.0.0".`;

const YARN_BERRY = `➤ YN0060: │ react is listed by your project with version 18.2.0, which doesn't satisfy what react-dom (p4a2c1) requests (^17.0.0).`;

describe("parsePeerConflicts", () => {
  it("parses npm 7-9 ERESOLVE output", () => {
    expect(parsePeerConflicts(NPM8_ERESOLVE)).toEqual([
      { peer: "react", required: "^17.0.0", found: "18.2.0", requiredBy: "react-dom", requiredByVersion: "17.0.2" },
    ]);
  });

  it("parses npm 10 `npm error` output with scoped names and peerOptional", () => {
    expect(parsePeerConflicts(NPM10_ERESOLVE)).toEqual([
      {
        peer: "@types/react",
        required: "<18.0.0",
        found: "18.3.1",
        requiredBy: "@testing-library/react",
        requiredByVersion: "12.1.5",
      },
    ]);
  });

  it("falls back to `Conflicting peer dependency` when no peer line is present", () => {
    const out = "npm ERR! code ERESOLVE\nnpm ERR! Found: vue@3.4.0\nnpm ERR! Conflicting peer dependency: vue@2.7.16";
    expect(parsePeerConflicts(out)).toEqual([{ peer: "vue", required: "2.7.16", found: "3.4.0" }]);
  });

  it("parses pnpm peer issues (with ANSI colours) including missing peers", () => {
    expect(parsePeerConflicts(PNPM_PEER)).toEqual([
      { peer: "react", required: "^17.0.0", found: "18.2.0", requiredBy: "react-dom", requiredByVersion: "17.0.2" },
      {
        peer: "@babel/core",
        required: "^7.0.0",
        found: undefined,
        requiredBy: "@storybook/react",
        requiredByVersion: "6.5.0",
      },
    ]);
  });

  it("parses yarn v1 incorrect/unmet peer warnings", () => {
    expect(parsePeerConflicts(YARN1)).toEqual([
      { peer: "react", required: "^17.0.0", requiredBy: "react-dom", requiredByVersion: "17.0.2" },
      { peer: "@scope/core", required: "^2.0.0", requiredBy: "@scope/plugin", requiredByVersion: "1.2.3" },
    ]);
  });

  it("parses yarn berry YN0060", () => {
    expect(parsePeerConflicts(YARN_BERRY)).toEqual([
      { peer: "react", found: "18.2.0", requiredBy: "react-dom", required: "^17.0.0" },
    ]);
  });

  it("returns [] for unrelated output and dedupes repeats", () => {
    expect(parsePeerConflicts("")).toEqual([]);
    expect(parsePeerConflicts("npm ERR! code E404\nnpm ERR! 404 Not Found")).toEqual([]);
    expect(parsePeerConflicts(YARN1 + "\n" + YARN1)).toHaveLength(2);
  });
});

describe("findPeerConflicts (pre-flight)", () => {
  let dir: string;
  const install = (base: string, name: string, data: Record<string, unknown>) => {
    const p = path.join(base, "node_modules", name);
    mkdirSync(p, { recursive: true });
    writeFileSync(path.join(p, "package.json"), JSON.stringify({ name, ...data }));
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-peer-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("flags installed dependents whose peer range rejects the target", () => {
    install(dir, "react", { version: "17.0.2" });
    install(dir, "react-dom", { version: "17.0.2", peerDependencies: { react: "17.0.2" } });
    install(dir, "@scope/ok", { version: "1.0.0", peerDependencies: { react: ">=16" } });
    install(dir, "linked", { version: "1.0.0", peerDependencies: { react: "workspace:*" } });
    expect(findPeerConflicts([dir], "react", "18.2.0")).toEqual([
      { peer: "react", required: "17.0.2", found: "18.2.0", requiredBy: "react-dom", requiredByVersion: "17.0.2" },
    ]);
  });

  it("flags the target's own peers that installed versions do not satisfy, ignoring absent peers", () => {
    install(dir, "react", { version: "17.0.2" });
    expect(findPeerConflicts([dir], "react-dom", "18.2.0", { react: "^18.2.0", scheduler: "^0.23.0" })).toEqual([
      { peer: "react", required: "^18.2.0", found: "17.0.2", requiredBy: "react-dom", requiredByVersion: "18.2.0" },
    ]);
  });

  it("accepts prereleases that satisfy the range and reads hoisted packages from a workspace root", () => {
    const pkgDir = path.join(dir, "packages", "a");
    mkdirSync(pkgDir, { recursive: true });
    install(dir, "plugin", { version: "1.0.0", peerDependencies: { core: "^2.0.0-0" } });
    expect(findPeerConflicts([pkgDir, dir], "core", "2.0.0-beta.1")).toEqual([]);
    expect(findPeerConflicts([pkgDir, dir], "core", "3.0.0")).toHaveLength(1);
  });

  it("lists scoped packages and skips dot-dirs and broken package.json files", () => {
    install(dir, "@scope/a", { version: "1.0.0" });
    install(dir, "b", { version: "1.0.0" });
    mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules", "broken"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", "broken", "package.json"), "{");
    expect(
      listInstalledPackages(dir)
        .map((p) => p.name)
        .sort()
    ).toEqual(["@scope/a", "b"]);
    expect(listInstalledPackages(path.join(dir, "nope"))).toEqual([]);
  });
});

describe("formatPeerConflictHelp / toPeerConflictError", () => {
  const conflict = {
    peer: "react",
    required: "^17.0.0",
    found: "18.2.0",
    requiredBy: "react-dom",
    requiredByVersion: "17.0.2",
  };

  it("suggests upgrading dependents, a satisfying --to version and the npm escape hatch", () => {
    const text = formatPeerConflictHelp([conflict], {
      packageManager: "npm",
      packageName: "react",
      targetVersion: "18.2.0",
    }).join("\n");
    expect(text).toContain("react-dom@17.0.2 requires peer react@^17.0.0 (found react@18.2.0).");
    expect(text).toContain("`upshift upgrade react-dom`");
    expect(text).toContain("`upshift upgrade react --to <version>`");
    expect(text).toContain("--legacy-peer-deps");
  });

  it("suggests upgrading the target's peers and pnpm peerDependencyRules", () => {
    const text = formatPeerConflictHelp(
      [{ peer: "react", required: "^18.2.0", found: "17.0.2", requiredBy: "react-dom", requiredByVersion: "18.2.0" }],
      { packageManager: "pnpm", packageName: "react-dom", targetVersion: "18.2.0" }
    ).join("\n");
    expect(text).toContain("Upgrade the peers react-dom@18.2.0 needs: `upshift upgrade react`");
    expect(text).toContain("pnpm.peerDependencyRules.allowedVersions");
    expect(text).not.toContain("--legacy-peer-deps");
  });

  it("wraps an ERESOLVE install failure into an actionable PeerDependencyConflictError", () => {
    const installErr = Object.assign(new Error("Command failed: npm install react@18.2.0 (exit 1)"), {
      stderr: NPM8_ERESOLVE,
      stdout: "",
    });
    const err = toPeerConflictError(installErr, {
      packageManager: "npm",
      packageName: "react",
      targetVersion: "18.2.0",
    });
    expect(err).toBeInstanceOf(PeerDependencyConflictError);
    expect(err!.code).toBe("PEER_DEP_CONFLICT");
    expect(err!.conflicts).toHaveLength(1);
    expect(err!.message.split("\n")[0]).toBe("Peer dependency conflict while installing react@18.2.0:");
    expect(err!.message).toContain("How to fix:");
    expect((err as unknown as { cause: unknown }).cause).toBe(installErr);
  });

  it("still gives guidance when the peer failure cannot be parsed", () => {
    const err = toPeerConflictError(Object.assign(new Error("x"), { stderr: "ERESOLVE something new" }), {
      packageManager: "yarn",
      packageName: "react",
    });
    expect(err?.conflicts).toEqual([]);
    expect(err?.message).toMatch(/could not be parsed; run `yarn install`/);
    expect(err?.message).toContain("How to fix:");
  });

  it("returns null for non-peer failures and non-objects", () => {
    expect(toPeerConflictError(new Error("network timeout"), { packageManager: "npm", packageName: "x" })).toBeNull();
    expect(toPeerConflictError("ERESOLVE", { packageManager: "npm", packageName: "x" })).toBeNull();
    expect(toPeerConflictError(undefined, { packageManager: "npm", packageName: "x" })).toBeNull();
  });
});
