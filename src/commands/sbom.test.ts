import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { buildCycloneDxSbom, buildExternalReferences } from "./sbom.js";

// Unit tests call the builder directly so they don't depend on a prior `npm run build`
// (CI runs unit tests before the build step).

describe("buildExternalReferences", () => {
  it("adds a vcs reference from an object repository field, stripping git+", () => {
    const refs = buildExternalReferences("chalk", {
      repository: { type: "git", url: "git+https://github.com/chalk/chalk.git" },
    });
    expect(refs).toEqual([
      { type: "website", url: "https://www.npmjs.com/package/chalk" },
      { type: "vcs", url: "https://github.com/chalk/chalk.git" },
    ]);
  });

  it("accepts string-form repository and bugs fields", () => {
    const refs = buildExternalReferences("x", {
      repository: "https://github.com/example/x",
      bugs: "https://github.com/example/x/issues",
    });
    expect(refs.find((r) => r.type === "vcs")?.url).toBe("https://github.com/example/x");
    expect(refs.find((r) => r.type === "issue-tracker")?.url).toBe("https://github.com/example/x/issues");
  });

  it("adds an issue-tracker reference from bugs.url", () => {
    const refs = buildExternalReferences("test-dep", { bugs: { url: "https://github.com/example/test-dep/issues" } });
    expect(refs).toContainEqual({ type: "issue-tracker", url: "https://github.com/example/test-dep/issues" });
  });

  it("returns only the website reference when the package is not installed or has no metadata", () => {
    const expected = [{ type: "website", url: "https://www.npmjs.com/package/p" }];
    expect(buildExternalReferences("p", null)).toEqual(expected);
    expect(buildExternalReferences("p", { name: "p", version: "1.0.0" })).toEqual(expected);
    expect(buildExternalReferences("p", { repository: {}, bugs: { email: "a@b.c" } })).toEqual(expected);
  });
});

describe("buildCycloneDxSbom", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbom-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reads repository/bugs from node_modules and uses the installed version", () => {
    const depDir = path.join(tmpDir, "node_modules", "chalk");
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(
      path.join(depDir, "package.json"),
      JSON.stringify({
        name: "chalk",
        version: "5.3.0",
        repository: { type: "git", url: "https://github.com/chalk/chalk.git" },
        bugs: { url: "https://github.com/chalk/chalk/issues" },
      })
    );

    type Component = { name: string; version: string; externalReferences: Array<{ type: string; url: string }> };
    const sbom: { bomFormat: string; components: Component[] } = JSON.parse(
      buildCycloneDxSbom({ name: "app", version: "1.0.0" }, { chalk: "^5.0.0", missing: "^1.0.0" }, tmpDir)
    );

    expect(sbom.bomFormat).toBe("CycloneDX");
    const chalk = sbom.components.find((c) => c.name === "chalk")!;
    expect(chalk.version).toBe("5.3.0");
    expect(chalk.externalReferences.map((r) => r.type)).toEqual(["website", "vcs", "issue-tracker"]);

    const missing = sbom.components.find((c) => c.name === "missing")!;
    expect(missing.externalReferences).toEqual([{ type: "website", url: "https://www.npmjs.com/package/missing" }]);
  });
});
