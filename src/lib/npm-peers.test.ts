import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runCommand } from "./exec.js";
import { createPeerReader } from "./npm-peers.js";
import { stubRegistry } from "./registry-fixtures.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));

const run = vi.mocked(runCommand);
let dir: string;
const VERSIONS = ["1.0.0", "2.0.0"];
const DOM = {
  latest: "2.0.0",
  versions: { "1.0.0": { peerDependencies: { core: "^1.0.0" } }, "2.0.0": { peerDependencies: { core: "^2.0.0" } } },
};
const PEERS = [{ core: "^1.0.0" }, { core: "^2.0.0" }];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-npm-peers-"));
  vi.stubEnv("HOME", dir);
  run.mockReset();
  // What npm 10 prints for `npm view 'dom@1.0.0 || 2.0.0' version peerDependencies --json`.
  const manifests = VERSIONS.map((version, i) => ({ version, peerDependencies: PEERS[i] }));
  run.mockResolvedValue({ stdout: JSON.stringify(manifests), stderr: "", exitCode: 0 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("createPeerReader", () => {
  it("asks the registry directly, without starting npm", async () => {
    stubRegistry({ dom: DOM, plain: "2.0.0" });
    const read = createPeerReader(dir);
    expect(await read("dom", VERSIONS)).toEqual(PEERS);
    expect(await read("plain", VERSIONS)).toEqual([{}, {}]);
    expect(run).not.toHaveBeenCalled();
  });

  it("asks npm when the registry refuses (login needed)", async () => {
    stubRegistry({});
    expect(await createPeerReader(dir)("dom", VERSIONS)).toEqual(PEERS);
    expect(run.mock.calls[0][1]).toEqual(["view", "dom@1.0.0 || 2.0.0", "version", "peerDependencies", "--json"]);
  });

  it("never sends a scope with its own registry to the default one", async () => {
    writeFileSync(path.join(dir, ".npmrc"), "@acme:registry=https://npm.acme.example/\n");
    const registry = stubRegistry({ "@acme/dom": "9.9.9" });
    expect(await createPeerReader(dir)("@acme/dom", VERSIONS)).toEqual(PEERS);
    expect(registry).not.toHaveBeenCalled();
  });

  it("goes through npm behind a proxy, which Node's fetch would ignore", async () => {
    const registry = stubRegistry({ dom: DOM });
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    expect(await createPeerReader(dir)("dom", VERSIONS)).toEqual(PEERS);
    expect(registry).not.toHaveBeenCalled();
  });

  it("gives no ranges when neither answers, or for versions without any", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    run.mockResolvedValueOnce({ stdout: JSON.stringify(VERSIONS), stderr: "", exitCode: 0 });
    const read = createPeerReader(dir);
    expect(await read("plain", VERSIONS)).toEqual([{}, {}]);
    run.mockRejectedValueOnce(new Error("npm error code E404"));
    expect(await read("gone", VERSIONS)).toEqual([{}, {}]);
  });
});
