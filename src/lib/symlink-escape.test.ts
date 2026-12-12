import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { applyTemplate, type MigrationTemplate } from "./migrate.js";
import { findSourceFiles } from "./fix.js";

let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-symlink-root-"));
  outside = mkdtempSync(path.join(os.tmpdir(), "upshift-symlink-outside-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "index.ts"), "import a from 'old-pkg';\n");
  writeFileSync(path.join(outside, "victim.js"), "import a from 'old-pkg';\n");
  mkdirSync(path.join(outside, "dir"));
  writeFileSync(path.join(outside, "dir", "deep.ts"), "import a from 'old-pkg';\n");
  // A hostile repo: one symlinked file and one symlinked directory pointing outside the project.
  symlinkSync(path.join(outside, "victim.js"), path.join(root, "src", "evil.js"));
  symlinkSync(path.join(outside, "dir"), path.join(root, "src", "linked"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const template: MigrationTemplate = {
  id: "t",
  name: "t",
  package: "old-pkg",
  steps: [{ id: "s1", description: "rename", find: "'old-pkg'", replace: "'new-pkg'" }],
} as MigrationTemplate;

describe("migrate applyTemplate symlink containment", () => {
  it("rewrites in-project files but never writes through symlinks that escape the project", () => {
    const result = applyTemplate({ cwd: root, template, dryRun: false });
    expect(result.filesModified).toEqual([path.join("src", "index.ts")]);
    expect(readFileSync(path.join(root, "src", "index.ts"), "utf8")).toContain("new-pkg");
    expect(readFileSync(path.join(outside, "victim.js"), "utf8")).toContain("old-pkg");
    expect(readFileSync(path.join(outside, "dir", "deep.ts"), "utf8")).toContain("old-pkg");
  });
});

describe("fix findSourceFiles symlink containment", () => {
  it("excludes files whose real path is outside the project", async () => {
    const files = await findSourceFiles(root);
    const rels = files.map((f) => path.relative(root, f)).sort();
    expect(rels).toEqual([path.join("src", "index.ts")]);
  });
});
