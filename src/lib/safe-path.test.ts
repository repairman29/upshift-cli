import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { filterFilesInsideRoot, isLexicallyInside, isRealFileInside } from "./safe-path.js";

let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "upshift-safe-path-root-"));
  outside = mkdtempSync(path.join(os.tmpdir(), "upshift-safe-path-outside-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "ok.ts"), "x");
  writeFileSync(path.join(outside, "victim.js"), "y");
  mkdirSync(path.join(outside, "dir"));
  writeFileSync(path.join(outside, "dir", "deep.ts"), "z");
  symlinkSync(path.join(outside, "victim.js"), path.join(root, "src", "evil.js"));
  symlinkSync(path.join(outside, "dir"), path.join(root, "linked"));
  symlinkSync(path.join(root, "src", "ok.ts"), path.join(root, "src", "alias.ts"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("isLexicallyInside", () => {
  it("rejects ../ traversal and sibling prefixes", () => {
    expect(isLexicallyInside("/a/b", "/a/b/c")).toBe(true);
    expect(isLexicallyInside("/a/b", "/a/b")).toBe(true);
    expect(isLexicallyInside("/a/b", "/a/b/../c")).toBe(false);
    expect(isLexicallyInside("/a/b", "/a/bc/d")).toBe(false);
  });
});

describe("isRealFileInside / filterFilesInsideRoot", () => {
  it("keeps real files and in-root symlinks, drops symlinks escaping the root", () => {
    const files = [
      path.join(root, "src", "ok.ts"),
      path.join(root, "src", "alias.ts"),
      path.join(root, "src", "evil.js"),
      path.join(root, "linked", "deep.ts"),
      path.join(root, "src", "missing.ts"),
      path.join(root, "src"),
    ];
    expect(filterFilesInsideRoot(root, files)).toEqual([
      path.join(root, "src", "ok.ts"),
      path.join(root, "src", "alias.ts"),
    ]);
  });

  it("resolves relative candidates against the root", () => {
    expect(isRealFileInside(root, "src/ok.ts")).toBe(true);
    expect(isRealFileInside(root, "src/evil.js")).toBe(false);
    expect(isRealFileInside(root, "../" + path.basename(outside) + "/victim.js")).toBe(false);
  });
});
