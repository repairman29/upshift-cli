/** #59: exclude patterns (CLI + config) and how they match package names. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import {
  collectExclude,
  configExcludePatterns,
  excludePatternWarnings,
  formatExcluded,
  matchExclude,
  parseExcludeOption,
  partitionExcluded,
  resolveExcludePatterns,
} from "./exclude.js";
import { clearConfigCache, sanitizeUserConfig, shouldIgnorePackage, type UpshiftConfig } from "./config.js";

describe("parseExcludeOption / collectExclude", () => {
  it("splits comma-separated values and trims blanks", () => {
    expect(parseExcludeOption("typescript, eslint,,@typescript-eslint/* ")).toEqual([
      "typescript",
      "eslint",
      "@typescript-eslint/*",
    ]);
    expect(parseExcludeOption(undefined)).toEqual([]);
    expect(parseExcludeOption(["a,b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("accumulates repeated --exclude flags", () => {
    expect(collectExclude("eslint", collectExclude("typescript,prettier", []))).toEqual([
      "typescript",
      "prettier",
      "eslint",
    ]);
  });
});

describe("matchExclude", () => {
  const patterns = ["typescript", "eslint", "@typescript-eslint/*", "@types/node", "*-loader", "vite-plugin-?"];

  it.each([
    ["typescript", "typescript"],
    ["eslint", "eslint"],
    ["@typescript-eslint/parser", "@typescript-eslint/*"],
    ["@typescript-eslint/eslint-plugin", "@typescript-eslint/*"],
    ["@types/node", "@types/node"],
    ["css-loader", "*-loader"],
    ["vite-plugin-x", "vite-plugin-?"],
  ])("%s is excluded by %s", (name, pattern) => {
    expect(matchExclude(name, patterns)).toBe(pattern);
  });

  it.each([
    "typescript-eslint", // exact names are exact
    "eslint-config-next",
    "@types/react",
    "@typescript-eslintx/parser",
    "vite-plugin-xy",
    "react",
  ])("%s is not excluded", (name) => {
    expect(matchExclude(name, patterns)).toBeNull();
  });

  it("treats regex metacharacters in patterns literally", () => {
    expect(matchExclude("a+b", ["a+b"])).toBe("a+b");
    expect(matchExclude("aab", ["a+b*"])).toBeNull();
    expect(matchExclude("lodash.merge", ["lodash.*"])).toBe("lodash.*");
    expect(matchExclude("lodashXmerge", ["lodash.*"])).toBeNull();
  });

  it("`*` also crosses the scope slash, so *eslint* catches scoped plugins", () => {
    expect(matchExclude("@typescript-eslint/parser", ["*eslint*"])).toBe("*eslint*");
  });
});

describe("partitionExcluded / formatExcluded", () => {
  it("keeps order and reports the matching pattern", () => {
    const entries = [{ name: "react" }, { name: "typescript" }, { name: "@typescript-eslint/parser" }];
    const { kept, excluded } = partitionExcluded(entries, ["typescript", "@typescript-eslint/*"]);
    expect(kept).toEqual([{ name: "react" }]);
    expect(excluded).toEqual([
      { name: "typescript", pattern: "typescript" },
      { name: "@typescript-eslint/parser", pattern: "@typescript-eslint/*" },
    ]);
    expect(formatExcluded(excluded)).toBe(
      "Skipped 2 excluded packages: typescript, @typescript-eslint/parser (@typescript-eslint/*)"
    );
  });

  it("is a no-op without patterns", () => {
    const entries = [{ name: "a" }];
    expect(partitionExcluded(entries, [])).toEqual({ kept: entries, excluded: [] });
  });
});

describe("config: exclude / ignore", () => {
  const config: UpshiftConfig = { exclude: ["typescript"], ignore: ["@types/*"], scan: { exclude: ["react"] } };

  it("upgrade and plan use exclude + ignore; scan also uses scan.exclude", () => {
    expect(configExcludePatterns(config, "upgrade")).toEqual(["typescript", "@types/*"]);
    expect(configExcludePatterns(config, "plan")).toEqual(["typescript", "@types/*"]);
    // debt follows plan/upgrade: scan.exclude is for scan output only.
    expect(configExcludePatterns(config, "debt")).toEqual(["typescript", "@types/*"]);
    expect(configExcludePatterns(config, "scan")).toEqual(["typescript", "@types/*", "react"]);
  });

  it("shouldIgnorePackage honours both keys", () => {
    expect(shouldIgnorePackage(config, "typescript")).toBe(true);
    expect(shouldIgnorePackage(config, "@types/node")).toBe(true);
    expect(shouldIgnorePackage(config, "react")).toBe(false);
  });

  it("the config sanitizer accepts a string array for `exclude` and drops anything else", () => {
    expect(sanitizeUserConfig({ exclude: ["eslint"] })).toEqual({ config: { exclude: ["eslint"] }, problems: [] });
    const bad = sanitizeUserConfig({ exclude: "eslint" });
    expect(bad.config).not.toHaveProperty("exclude");
    expect(bad.problems).toEqual(['"exclude" must be an array of strings, got a string']);
  });
});

describe("glob edge cases (v0.6.0 contract)", () => {
  const m = (name: string, ...patterns: string[]) => matchExclude(name, patterns);

  it("`*` also matches the empty string: `eslint*` covers eslint itself", () => {
    expect(m("eslint", "eslint*")).toBe("eslint*");
    expect(m("eslint-config-next", "eslint*")).toBe("eslint*");
    expect(m("@eslint/js", "eslint*")).toBeNull();
    expect(m("typescript-eslint", "*eslint")).toBe("*eslint");
  });

  it("`?` is exactly one character", () => {
    expect(m("vue", "vu?")).toBe("vu?");
    expect(m("vuex", "vu?")).toBeNull();
    expect(m("vu", "vu?")).toBeNull();
    expect(m("@types/node", "@types/nod?")).toBe("@types/nod?");
  });

  it("`*`, `**` and `*/*` style patterns", () => {
    expect(m("anything", "*")).toBe("*");
    expect(m("@scope/pkg", "*")).toBe("*");
    expect(m("@scope/pkg", "**")).toBe("**");
    expect(m("@a/b", "@*/*")).toBe("@*/*");
    expect(m("unscoped", "@*/*")).toBeNull();
  });

  it("a bare scope (`@types` or `@types/`) means every package in it, and only that scope", () => {
    expect(m("@types/node", "@types")).toBe("@types");
    expect(m("@types/react-dom", "@types/")).toBe("@types/");
    expect(m("@typescript-eslint/parser", "@types")).toBeNull();
    expect(m("types", "@types")).toBeNull();
    // A scope glob never matches the scope name on its own.
    expect(m("@types", "@types/*")).toBeNull();
  });

  it("dots and other regex metacharacters are literal", () => {
    expect(m("lodash.merge", "lodash.*")).toBe("lodash.*");
    expect(m("lodashxmerge", "lodash.*")).toBeNull();
    expect(m("a+b", "a+b")).toBe("a+b");
    expect(m("aab", "a+b")).toBeNull();
    expect(m("x(1)", "x(*)")).toBe("x(*)");
    expect(m("x[1]", "x[?]")).toBe("x[?]");
  });

  it("is case-sensitive, like npm (JSONStream and jsonstream are different packages)", () => {
    expect(m("JSONStream", "jsonstream")).toBeNull();
    expect(m("JSONStream", "JSON*")).toBe("JSON*");
    expect(m("react", "React")).toBeNull();
  });

  it("prefixes and substrings need a glob: an exact name never matches a longer one", () => {
    expect(m("react-dom", "react")).toBeNull();
    expect(m("preact", "react")).toBeNull();
    expect(m("@scope/react", "react")).toBeNull();
  });

  it("negation is not supported: `!eslint` matches nothing and is warned about", () => {
    expect(m("eslint", "!eslint")).toBeNull();
    expect(m("react", "!eslint")).toBeNull();
    expect(excludePatternWarnings(["eslint", "!eslint", "!@types/*"])).toEqual([
      expect.stringContaining('"!eslint" matches nothing'),
      expect.stringContaining('"!@types/*" matches nothing'),
    ]);
    expect(excludePatternWarnings(["eslint", "@types/*"])).toEqual([]);
  });

  it("blank and padded CLI values are trimmed; empty ones dropped", () => {
    expect(parseExcludeOption([" eslint , typescript ", ",,", "", "  "])).toEqual(["eslint", "typescript"]);
    expect(collectExclude("a,,b", ["x"])).toEqual(["x", "a", "b"]);
  });

  it("config patterns are trimmed, blank ones dropped and duplicates across keys removed", () => {
    const config = { exclude: ["  eslint  ", ""], ignore: ["eslint", "@types/*"], scan: { exclude: [" x "] } };
    expect(configExcludePatterns(config as UpshiftConfig, "upgrade")).toEqual(["eslint", "@types/*"]);
    expect(configExcludePatterns(config as UpshiftConfig, "scan")).toEqual(["eslint", "@types/*", "x"]);
  });

  it("the first matching pattern is reported; config patterns come before CLI patterns", () => {
    expect(m("@types/node", "@types/*", "@types/node")).toBe("@types/*");
    expect(m("@types/node", "@types/node", "@types/*")).toBe("@types/node");
  });

  it("partitionExcluded keeps the input order and reports each package once", () => {
    const { kept, excluded } = partitionExcluded(
      [{ name: "b" }, { name: "eslint" }, { name: "a" }, { name: "eslint-plugin-x" }],
      ["eslint*", "eslint"]
    );
    expect(kept.map((e) => e.name)).toEqual(["b", "a"]);
    expect(excluded).toEqual([
      { name: "eslint", pattern: "eslint*" },
      { name: "eslint-plugin-x", pattern: "eslint*" },
    ]);
  });

  it("an empty pattern list keeps everything", () => {
    expect(m("eslint")).toBeNull();
    expect(partitionExcluded([{ name: "a" }], []).excluded).toEqual([]);
  });
});

describe("resolveExcludePatterns", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    clearConfigCache();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("merges config then CLI patterns without duplicates, and warns about negations once per pattern", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-exclude-"));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x" }));
    writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify({ exclude: ["eslint", "!typescript"] }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveExcludePatterns(dir, "upgrade", ["eslint", "@types"])).toEqual(["eslint", "!typescript", "@types"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('"!typescript"');
  });

  it("a workspace package with its own config file ignores the root's", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-exclude-"));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
    writeFileSync(path.join(dir, ".upshiftrc.json"), JSON.stringify({ exclude: ["root-only"] }));
    mkdirSync(path.join(dir, "packages/a"), { recursive: true });
    mkdirSync(path.join(dir, "packages/b"), { recursive: true });
    writeFileSync(path.join(dir, "packages/a/package.json"), JSON.stringify({ name: "a" }));
    writeFileSync(path.join(dir, "packages/b/package.json"), JSON.stringify({ name: "b" }));
    writeFileSync(path.join(dir, "packages/b/.upshiftrc.json"), JSON.stringify({ ignore: ["b-only"] }));
    expect(resolveExcludePatterns(path.join(dir, "packages/a"), "plan")).toEqual(["root-only"]);
    expect(resolveExcludePatterns(path.join(dir, "packages/b"), "plan")).toEqual(["b-only"]);
  });
});
