import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { findPnpmLockPeerConflicts, parseBlockYaml, readPnpmPeerConflicts } from "./pnpm-lock-peers.js";

const STRIPE = "@stripe/stripe-js";
const CARD = "@stripe/react-stripe-js";
const conflict = {
  peer: STRIPE,
  required: "^1.44.1 || ^2.0.0",
  found: "10.5.1",
  requiredBy: CARD,
  requiredByVersion: "2.4.0",
};

/** Shape written by pnpm 9 and 10, which lock this mismatch without failing. */
const v9 = (stripe: string) => `lockfileVersion: '9.0'

importers:

  .: {}

  packages/a:
    dependencies:
      '${STRIPE}':
        specifier: ${stripe}
        version: ${stripe}

packages:

  '${CARD}@2.4.0':
    resolution: {integrity: sha512-abc==}
    peerDependencies:
      '${STRIPE}': ^1.44.1 || ^2.0.0
      react: '>=16'

  '${STRIPE}@${stripe}':
    resolution: {integrity: sha512-def==}
    engines: {node: '>=12'}

snapshots:

  '${CARD}@2.4.0(${STRIPE}@${stripe})(react@18.3.1)':
    dependencies:
      '${STRIPE}': ${stripe}
      react: 18.3.1

  '${STRIPE}@${stripe}': {}
`;

describe("findPnpmLockPeerConflicts", () => {
  it("v9: reports a locked version outside the peer range, and nothing when it fits", () => {
    expect(findPnpmLockPeerConflicts(v9("10.5.1"))).toEqual([conflict]);
    expect(findPnpmLockPeerConflicts(v9("2.2.0"))).toEqual([]);
    expect(findPnpmLockPeerConflicts(v9("10.5.1").replace(/\n/g, "\r\n"))).toEqual([conflict]);
  });

  it.each([
    ["v6", "/react-dom@17.0.2(react@18.2.0)"],
    ["v5", "/react-dom/17.0.2_react@18.2.0"],
  ])("%s: reads peers and resolved versions from `packages`", (_version, key) => {
    const lock = `packages:\n\n  ${key}:\n    peerDependencies:\n      react: ^17.0.2\n    dependencies:\n      react: 18.2.0\n`;
    expect(findPnpmLockPeerConflicts(lock)).toEqual([
      { peer: "react", required: "^17.0.2", found: "18.2.0", requiredBy: "react-dom", requiredByVersion: "17.0.2" },
    ]);
  });

  it("ignores missing peers, links, aliases and ranges it can't judge", () => {
    const lock = (range: string, deps: string) =>
      `packages:\n  a@1.0.0:\n    peerDependencies:\n      b: ${range}\nsnapshots:\n  a@1.0.0:${deps}\n`;
    expect(findPnpmLockPeerConflicts(lock("^1.0.0", " {}"))).toEqual([]);
    expect(findPnpmLockPeerConflicts(lock("^1.0.0", "\n    dependencies:\n      b: link:packages/b"))).toEqual([]);
    expect(findPnpmLockPeerConflicts(lock("^1.0.0", "\n    dependencies:\n      b: c@2.0.0"))).toEqual([]);
    expect(findPnpmLockPeerConflicts(lock("workspace:^", "\n    dependencies:\n      b: 2.0.0"))).toEqual([]);
    expect(findPnpmLockPeerConflicts("")).toEqual([]);
  });
});

describe("parseBlockYaml", () => {
  it("reads lists at either indentation, comments and quoted keys", () => {
    const yaml = "a:\n- x\n- 'y' # note\nb:\n  - z\n'c>d': \"1\" # note\ne:\n  f: {g: 1}\n";
    expect(JSON.parse(JSON.stringify(parseBlockYaml(yaml)))).toEqual({
      a: ["x", "y"],
      b: ["z"],
      "c>d": "1",
      e: { f: "{g: 1}" },
    });
  });
});

describe("readPnpmPeerConflicts: peerDependencyRules", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-pnpm-peers-"));
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), v9("10.5.1"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const read = () => readPnpmPeerConflicts(path.join(dir, "pnpm-lock.yaml"));
  const allow = (allowedVersions: Record<string, string>) =>
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ pnpm: { peerDependencyRules: { allowedVersions } } })
    );

  it("reports the conflict without rules", () => {
    expect(read()).toEqual([conflict]);
  });

  it("honours allowedVersions from package.json, also for one dependent only", () => {
    allow({ [STRIPE]: "10" });
    expect(read()).toEqual([]);
    allow({ [`${CARD}@2>${STRIPE}`]: "10" });
    expect(read()).toEqual([]);
    allow({ [`other>${STRIPE}`]: "10" });
    expect(read()).toEqual([conflict]);
    allow({ [STRIPE]: "9" });
    expect(read()).toEqual([conflict]);
  });

  it("honours pnpm-workspace.yaml (pnpm 10)", () => {
    const file = path.join(dir, "pnpm-workspace.yaml");
    writeFileSync(file, `packages:\n  - packages/*\npeerDependencyRules:\n  allowedVersions:\n    '${STRIPE}': '10'\n`);
    expect(read()).toEqual([]);
    writeFileSync(file, "peerDependencyRules:\n  allowAny:\n    - '@stripe/*'\n");
    expect(read()).toEqual([]);
  });
});
