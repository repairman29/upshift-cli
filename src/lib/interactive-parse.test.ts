import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { parseOutdatedJson, getTestScript } from "./interactive.js";

describe("parseOutdatedJson", () => {
  it("returns [] for empty output", () => {
    expect(parseOutdatedJson("")).toEqual([]);
    expect(parseOutdatedJson("  \n")).toEqual([]);
  });

  it("throws a clear error for non-JSON output", () => {
    expect(() => parseOutdatedJson("npm ERR! code ENOENT")).toThrow(/Could not parse `npm outdated --json`/);
  });

  it("surfaces npm's error payload", () => {
    expect(() => parseOutdatedJson(JSON.stringify({ error: { summary: "registry unreachable" } }))).toThrow(
      "npm outdated failed: registry unreachable"
    );
  });

  it("classifies upgrades", () => {
    const out = JSON.stringify({
      react: { current: "18.2.0", wanted: "18.3.1", latest: "19.0.0" },
      chalk: { current: "5.2.0", wanted: "5.3.0", latest: "5.3.0" },
      ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3" },
    });
    expect(parseOutdatedJson(out).map((p) => [p.name, p.upgradeType])).toEqual([
      ["react", "major"],
      ["chalk", "minor"],
      ["ms", "patch"],
    ]);
  });

  it("skips packages installed ahead of `latest`, which would be downgraded", () => {
    const out = JSON.stringify({
      vite: { current: "8.5.0-beta.0", wanted: "8.5.0-beta.0", latest: "8.4.6" },
      ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3" },
    });
    expect(parseOutdatedJson(out).map((p) => p.name)).toEqual(["ms"]);
  });

  it("handles declared-but-not-installed packages (no `current`) without crashing", () => {
    const [pkg] = parseOutdatedJson(JSON.stringify({ lodash: { wanted: "4.17.21", latest: "4.17.21" } }));
    expect(pkg).toEqual({
      name: "lodash",
      current: "MISSING",
      wanted: "4.17.21",
      latest: "4.17.21",
      upgradeType: "major",
    });
    // The selection UI pads these strings; they must be defined.
    expect(() => pkg.current.padEnd(10)).not.toThrow();
  });

  it("skips entries without a latest version and uses the first entry of workspace arrays", () => {
    const out = JSON.stringify({
      nolatest: { current: "1.0.0" },
      bad: null,
      ws: [
        { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", location: "a" },
        { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", location: "b" },
      ],
    });
    expect(parseOutdatedJson(out)).toEqual([
      { name: "ws", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", upgradeType: "minor" },
    ]);
  });
});

describe("getTestScript", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "upshift-interactive-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns null when package.json is missing", () => {
    expect(getTestScript(dir)).toBeNull();
  });

  it("returns null (not throw) for malformed package.json", () => {
    writeFileSync(path.join(dir, "package.json"), "{ not json");
    expect(getTestScript(dir)).toBeNull();
  });

  it("returns null for missing, blank, or non-string test scripts", () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
    expect(getTestScript(dir)).toBeNull();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "  " } }));
    expect(getTestScript(dir)).toBeNull();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: 42 } }));
    expect(getTestScript(dir)).toBeNull();
    writeFileSync(path.join(dir, "package.json"), "null");
    expect(getTestScript(dir)).toBeNull();
  });

  it("returns the test script when present", () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    expect(getTestScript(dir)).toBe("vitest run");
  });
});
