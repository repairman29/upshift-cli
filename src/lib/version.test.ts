import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPythonOutdatedPyPI } from "./ecosystem.js";
import { findCliVersion, getCliVersion, getUserAgent } from "./version.js";

const repoRoot = path.resolve(__dirname, "..", "..");
const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf-8")) as { version: string };

describe("CLI version / User-Agent", () => {
  const tmpDirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), "upshift-version-"));
    tmpDirs.push(d);
    return d;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads the real version from package.json", () => {
    expect(getCliVersion()).toBe(pkg.version);
  });

  it("builds the User-Agent from the package.json version", () => {
    expect(getUserAgent()).toBe(`upshift-cli/${pkg.version} (https://github.com/repairman29/upshift-cli)`);
  });

  it("walks up to the upshift-cli package.json, skipping unrelated ones (bundled dist/ layout)", () => {
    const root = tmp();
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "upshift-cli", version: "9.8.7" }));
    const nested = path.join(root, "dist", "chunk");
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      path.join(root, "dist", "package.json"),
      JSON.stringify({ name: "something-else", version: "1.0.0" })
    );
    expect(findCliVersion(nested)).toBe("9.8.7");
  });

  it("falls back to a placeholder rather than a stale hardcoded version", () => {
    expect(findCliVersion(tmp())).toBe("0.0.0-unknown");
  });

  it("ecosystem.ts has no hardcoded upshift-cli version", () => {
    const src = readFileSync(path.join(repoRoot, "src", "lib", "ecosystem.ts"), "utf-8");
    expect(src).not.toMatch(/upshift-cli\/\d+\.\d+\.\d+/);
  });

  it("sends the real version to PyPI", async () => {
    const cwd = tmp();
    writeFileSync(path.join(cwd, "requirements.txt"), "requests==2.0.0\n");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ info: { version: "2.32.3" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const outdated = await getPythonOutdatedPyPI(cwd);

    expect(outdated).toEqual([{ name: "requests", current: "2.0.0", wanted: "2.32.3", latest: "2.32.3" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe(
      `upshift-cli/${pkg.version} (https://github.com/repairman29/upshift-cli)`
    );
  });
});
