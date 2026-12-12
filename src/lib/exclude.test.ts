/** #59: exclude patterns (CLI + config) and how they match package names. */
import { describe, it, expect } from "vitest";
import {
  collectExclude,
  configExcludePatterns,
  formatExcluded,
  matchExclude,
  parseExcludeOption,
  partitionExcluded,
} from "./exclude.js";
import { sanitizeUserConfig, shouldIgnorePackage, type UpshiftConfig } from "./config.js";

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
