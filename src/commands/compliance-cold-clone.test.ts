/**
 * `sbom`, `license` and `changelog` on real project shapes: cold clones (lockfile, no node_modules),
 * hoisted workspaces, scoped packages and SPDX expressions. Found by running the built CLI on fixtures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { licenseCommand } from "./license.js";
import { sbomCommand } from "./sbom.js";
import { changelogCommand } from "./changelog.js";
import { getCliVersion } from "../lib/version.js";

let dir: string;
let out: string;
let err: string;

function put(rel: string, data: unknown): void {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}

class ExitError extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

async function run(cmd: { parseAsync: (argv: string[]) => Promise<unknown> }, ...args: string[]): Promise<number> {
  out = "";
  err = "";
  try {
    await cmd.parseAsync(["node", "upshift", ...args]);
    return 0;
  } catch (e) {
    if (e instanceof ExitError) return e.code;
    throw e;
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-compliance-"));
  const collect = (sink: (s: string) => void) => (c: string | Uint8Array) => {
    sink(String(c));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(collect((s) => (out += s)));
  vi.spyOn(process.stderr, "write").mockImplementation(collect((s) => (err += s)));
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void (out += a.join(" ") + "\n"));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void (err += a.join(" ") + "\n"));
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new ExitError(Number(code ?? 0));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const npmLock = (packages: Record<string, unknown>) => ({ lockfileVersion: 3, packages });

function coldProject(): void {
  put("package.json", {
    name: "@acme/app",
    version: "1.0.0",
    dependencies: { chalk: "^5.3.0", "@scope/ui": "~2.0.0" },
  });
  put(
    "package-lock.json",
    npmLock({
      "node_modules/chalk": { version: "5.6.2", license: "MIT" },
      "node_modules/@scope/ui": { version: "2.0.4", license: "GPL-3.0-only" },
    })
  );
}

describe("sbom", () => {
  it("uses lockfile versions and canonical scoped purls on a cold clone", async () => {
    coldProject();
    expect(await run(sbomCommand(), "--json", "--cwd", dir)).toBe(0);
    const sbom = JSON.parse(out);
    expect(sbom.components.map((c: { purl: string }) => c.purl)).toEqual([
      "pkg:npm/chalk@5.6.2",
      "pkg:npm/%40scope/ui@2.0.4",
    ]);
    expect(sbom.metadata.component.purl).toBe("pkg:npm/%40acme/app@1.0.0");
    expect(sbom.metadata.tools[0].version).toBe(getCliVersion());
  });

  it("writes resolvable SPDX download locations and purls for scoped packages", async () => {
    coldProject();
    expect(await run(sbomCommand(), "--json", "--format", "spdx", "--cwd", dir)).toBe(0);
    const { content } = JSON.parse(out);
    expect(content).toContain("PackageDownloadLocation: https://registry.npmjs.org/@scope/ui/-/ui-2.0.4.tgz");
    expect(content).toContain("purl pkg:npm/%40scope/ui@2.0.4");
  });

  it("finds dependencies hoisted to the workspace root", async () => {
    put("package.json", { name: "root", private: true, workspaces: ["packages/*"] });
    put("package-lock.json", npmLock({}));
    put("packages/a/package.json", { name: "a", version: "1.0.0", dependencies: { ms: "^2.1.0" } });
    put("node_modules/ms/package.json", { name: "ms", version: "2.1.3", license: "MIT" });
    const pkgDir = path.join(dir, "packages/a");
    expect(await run(sbomCommand(), "--json", "--cwd", pkgDir)).toBe(0);
    expect(JSON.parse(out).components[0].version).toBe("2.1.3");
    expect(await run(licenseCommand(), "--json", "--cwd", pkgDir)).toBe(0);
    expect(JSON.parse(out).entries[0]).toMatchObject({ version: "2.1.3", license: "MIT" });
  });
});

describe("license", () => {
  it("reads versions and licenses from package-lock.json on a cold clone", async () => {
    coldProject();
    expect(await run(licenseCommand(), "--json", "--cwd", dir)).toBe(0);
    expect(JSON.parse(out).entries).toMatchObject([
      { name: "chalk", version: "5.6.2", license: "MIT", licenseCategory: "permissive" },
      { name: "@scope/ui", version: "2.0.4", license: "GPL-3.0-only", licenseCategory: "copyleft" },
    ]);
  });

  const withLicense = (license: string) => {
    put("package.json", { name: "app", dependencies: { dep: "^1.0.0" } });
    put("node_modules/dep/package.json", { name: "dep", version: "1.0.0", license });
  };

  it.each([
    ["GPL-3.0-only", ["--deny", "GPL-3.0"], 1],
    ["GPL-3.0-or-later", ["--deny", "GPL-3.0"], 1],
    ["LGPL-3.0", ["--deny", "GPL-3.0"], 0],
    ["GPL-3.0-or-later", ["--deny", "GPL-3.0-only"], 0],
    ["AGPL-3.0-or-later", ["--copyleft"], 1],
    ["(MIT AND GPL-3.0-only)", ["--deny", "GPL-3.0"], 1],
    ["(MIT OR GPL-3.0-only)", ["--deny", "GPL-3.0"], 0],
    ["(MIT OR CC0-1.0)", ["--allow", "MIT"], 0],
    ["(MIT OR CC0-1.0) AND GPL-2.0", ["--allow", "MIT"], 1],
    ["GPL-2.0-only WITH Classpath-exception-2.0", ["--deny", "GPL-2.0"], 1],
    ["SEE LICENSE IN LICENSE.md", ["--allow", "MIT"], 1],
  ])("%s with %j exits %i", async (license, flags, code) => {
    withLicense(license);
    expect(await run(licenseCommand(), "--json", ...flags, "--cwd", dir)).toBe(code);
  });

  it("warns instead of reporting a clean result when licenses are unknown", async () => {
    put("package.json", { name: "app", dependencies: { dep: "^1.0.0" } });
    expect(await run(licenseCommand(), "--deny", "GPL-3.0", "--cwd", dir)).toBe(0);
    expect(out).toContain("1 package has no known license");
    expect(out).not.toContain("✔ No license violations found");

    expect(await run(licenseCommand(), "--json", "--deny", "GPL-3.0", "--cwd", dir)).toBe(0);
    expect(JSON.parse(out).byCategory.unknown).toBe(1);
    expect(err).toContain("1 package has no known license");
  });
});

describe("changelog", () => {
  const release = (tag_name: string) => ({ tag_name, body: `notes for ${tag_name}` });
  function stub(tags: string[], repository: string | undefined = "git+https://github.com/o/r.git"): string[] {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        urls.push(url.href);
        if (url.hostname === "registry.npmjs.org") return Response.json({ version: "3.0.0", repository });
        const per = Number(url.searchParams.get("per_page"));
        const page = Number(url.searchParams.get("page") ?? 1);
        return Response.json(tags.slice((page - 1) * per, page * per).map(release));
      })
    );
    return urls;
  }
  const tags = () => JSON.parse(out).releases.map((r: { tag_name: string }) => r.tag_name);

  it("returns only releases after --from up to and including --to", async () => {
    stub(["v3.0.0", "v2.1.0", "v2.0.1", "v2.0.0", "v1.0.0"]);
    expect(await run(changelogCommand(), "pkg", "--from", "2.0.0", "--to", "2.1.0", "--json")).toBe(0);
    expect(tags()).toEqual(["v2.1.0", "v2.0.1"]);
  });

  it("defaults --from to the lockfile version on a cold clone", async () => {
    put("package.json", { name: "app", dependencies: { pkg: "^2.0.0" } });
    put("package-lock.json", npmLock({ "node_modules/pkg": { version: "2.0.1" } }));
    stub(["3.0.0", "2.1.0", "2.0.1", "2.0.0"]);
    expect(await run(changelogCommand(), "pkg", "--cwd", dir, "--json")).toBe(0);
    expect(JSON.parse(out).from).toBe("2.0.1");
    expect(tags()).toEqual(["3.0.0", "2.1.0"]);
  });

  it("ignores sibling packages' tags in a monorepo", async () => {
    stub(["@s/other@2.5.0", "@s/pkg@2.1.0", "@s/pkg@2.0.0"]);
    expect(await run(changelogCommand(), "@s/pkg", "--from", "2.0.0", "--to", "3.0.0", "--json")).toBe(0);
    expect(tags()).toEqual(["@s/pkg@2.1.0"]);
  });

  it("looks up repositories with a dot in the name", async () => {
    const urls = stub(["v3.0.0"], "git+https://github.com/vercel/next.js.git");
    expect(await run(changelogCommand(), "next", "--json")).toBe(0);
    expect(JSON.parse(out).repository).toBe("https://github.com/vercel/next.js");
    expect(urls.some((u) => u.includes("/repos/vercel/next.js/releases"))).toBe(true);
  });

  it("pages back to reach an old range", async () => {
    stub(Array.from({ length: 150 }, (_, i) => `v2.${150 - i}.0`));
    expect(await run(changelogCommand(), "pkg", "--from", "2.5.0", "--to", "2.7.0", "--json")).toBe(0);
    expect(tags()).toEqual(["v2.7.0", "v2.6.0"]);
  });

  it("keeps releases whose tags carry no version when none can be compared", async () => {
    stub(["spring", "winter"]);
    expect(await run(changelogCommand(), "pkg", "--from", "1.0.0", "--json")).toBe(0);
    expect(tags()).toEqual(["spring", "winter"]);
  });

  it("keeps stdout valid JSON without a GitHub repository and on failure", async () => {
    stub([], "https://gitlab.com/o/r");
    expect(await run(changelogCommand(), "pkg", "--json")).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ package: "pkg", repository: null, releases: [] });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 }))
    );
    expect(await run(changelogCommand(), "pkg", "--json")).toBe(1);
    expect(JSON.parse(out).error.code).toBe("CHANGELOG_FAILED");
  });
});
