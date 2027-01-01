import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listTemplates,
  findTemplate,
  loadTemplateFromFile,
  applyTemplate,
  resolveBundledMigrationsDir,
  type MigrationTemplate,
} from "./migrate.js";
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "fs";
import path from "path";
import os from "os";

describe("shipped migration templates", () => {
  it("loads every shipped migrations/*.json with package, non-empty steps, each step with id+description and find+replace, package+version, astTransform or a manual note", () => {
    const templates = listTemplates();
    expect(templates.length).toBeGreaterThan(0);

    for (const t of templates) {
      expect(t.package).toBeDefined();
      expect(typeof t.package).toBe("string");
      expect(t.package.length).toBeGreaterThan(0);

      expect(t.id).toBeDefined();
      expect(typeof t.id).toBe("string");
      expect(t.id?.length).toBeGreaterThan(0);

      expect(Array.isArray(t.steps)).toBe(true);
      expect(t.steps.length).toBeGreaterThan(0);

      for (const step of t.steps) {
        expect(step.id).toBeDefined();
        expect(typeof step.id).toBe("string");
        expect(step.description).toBeDefined();
        expect(typeof step.description).toBe("string");

        const hasFindReplace = step.find !== undefined && step.replace !== undefined;
        const hasPackageVersion = step.package !== undefined && step.version !== undefined;
        const s = step as typeof step & { astTransform?: unknown };
        const hasAst = s.astTransform !== undefined;
        const isManual = step.note !== undefined;
        expect(hasFindReplace || hasPackageVersion || hasAst || isManual).toBe(true);
      }
    }
  });

  it("resolves lookup by stem and by name; unknown id returns null", () => {
    // Test for react
    const byStemReact = findTemplate("react", "react-18-19");
    const byNameReact = findTemplate("react", "react-18-to-19");
    expect(byStemReact).not.toBeNull();
    expect(byNameReact).not.toBeNull();
    expect(byStemReact?.name).toBe("react-18-to-19");
    expect(byStemReact?.id).toBe("react-18-19");
    expect(byNameReact?.name).toBe("react-18-to-19");

    // Test for next
    const byStemNext = findTemplate("next", "next-13-14");
    const byNameNext = findTemplate("next", "next-13-to-14");
    expect(byStemNext).not.toBeNull();
    expect(byNameNext).not.toBeNull();
    expect(byStemNext?.id).toBe("next-13-14");
    expect(byNameNext?.name).toBe("next-13-to-14");

    // Unknown id returns null
    expect(findTemplate("react", "nope")).toBeNull();
    expect(findTemplate("unknown-pkg", "react-18-19")).toBeNull();
  });

  it("discovers project-local migrations/*.json from the passed cwd rather than process.cwd()", () => {
    const customCwd = path.join(os.tmpdir(), `upshift-migrate-cwd-${Date.now()}`);
    mkdirSync(path.join(customCwd, "migrations"), { recursive: true });
    try {
      writeFileSync(
        path.join(customCwd, "migrations", "acme-1-2.json"),
        JSON.stringify({
          name: "acme-1-to-2",
          description: "Custom project template",
          from: "1.x",
          to: "2.x",
          package: "acme-custom",
          steps: [{ id: "s1", description: "Rename foo", find: "foo()", replace: "bar()" }],
        }),
        "utf8"
      );
      expect(listTemplates("acme-custom", customCwd)).toHaveLength(1);
      expect(findTemplate("acme-custom", undefined, undefined, customCwd)?.name).toBe("acme-1-to-2");
    } finally {
      rmSync(customCwd, { recursive: true, force: true });
    }
  });
});

describe("loadTemplateFromFile", () => {
  const tmpDir = path.join(os.tmpdir(), `upshift-load-template-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns null for a missing file", () => {
    const res = loadTemplateFromFile(path.join(tmpDir, "missing.json"));
    expect(res).toBeNull();
  });

  it("returns null for invalid JSON", () => {
    const invalidPath = path.join(tmpDir, "invalid.json");
    writeFileSync(invalidPath, "{ broken json ...", "utf8");
    const res = loadTemplateFromFile(invalidPath);
    expect(res).toBeNull();
  });

  it("returns null for JSON missing package or steps", () => {
    const missingPkgPath = path.join(tmpDir, "missing-pkg.json");
    writeFileSync(missingPkgPath, JSON.stringify({ steps: [] }), "utf8");
    expect(loadTemplateFromFile(missingPkgPath)).toBeNull();

    const missingStepsPath = path.join(tmpDir, "missing-steps.json");
    writeFileSync(missingStepsPath, JSON.stringify({ package: "foo" }), "utf8");
    expect(loadTemplateFromFile(missingStepsPath)).toBeNull();

    const invalidStepsPath = path.join(tmpDir, "invalid-steps.json");
    writeFileSync(invalidStepsPath, JSON.stringify({ package: "foo", steps: "not-an-array" }), "utf8");
    expect(loadTemplateFromFile(invalidStepsPath)).toBeNull();
  });

  it("loads a valid custom template JSON and sets id and name from filename stem if missing", () => {
    const validPath = path.join(tmpDir, "custom-mod.json");
    writeFileSync(
      validPath,
      JSON.stringify({
        package: "custom-pkg",
        steps: [{ id: "step-1", description: "test step", find: "a", replace: "b" }],
      }),
      "utf8"
    );
    const res = loadTemplateFromFile(validPath);
    expect(res).not.toBeNull();
    expect(res?.id).toBe("custom-mod");
    expect(res?.name).toBe("custom-mod");
    expect(res?.package).toBe("custom-pkg");
    expect(res?.steps.length).toBe(1);
  });
});

describe("applyTemplate", () => {
  const tmpDir = path.join(os.tmpdir(), `upshift-apply-template-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("replaces all occurrences across multiple files, reports occurrences/filesModified, skips node_modules/, .git/, dist/, and with dryRun: true writes nothing", () => {
    // Setup nested files
    const file1 = path.join(tmpDir, "src", "index.ts");
    const file2 = path.join(tmpDir, "src", "utils.tsx");
    const nodeModulesFile = path.join(tmpDir, "node_modules", "pkg", "index.js");
    const gitFile = path.join(tmpDir, ".git", "hooks", "hook.js");
    const distFile = path.join(tmpDir, "dist", "bundle.js");

    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(path.join(tmpDir, ".git", "hooks"), { recursive: true });
    mkdirSync(path.join(tmpDir, "dist"), { recursive: true });

    const initialContent1 = "foo bar foo baz\nfoo";
    const initialContent2 = "const x = foo;";
    const initialIgnored = "foo should not change";

    writeFileSync(file1, initialContent1, "utf8");
    writeFileSync(file2, initialContent2, "utf8");
    writeFileSync(nodeModulesFile, initialIgnored, "utf8");
    writeFileSync(gitFile, initialIgnored, "utf8");
    writeFileSync(distFile, initialIgnored, "utf8");

    const template: MigrationTemplate = {
      name: "test-template",
      description: "Test template description",
      from: "1.0",
      to: "2.0",
      package: "test-pkg",
      steps: [
        {
          id: "replace-foo",
          description: "Replace foo with bar",
          find: "foo",
          replace: "bar",
        },
        {
          id: "bump-dep",
          description: "Bump test-dep",
          package: "test-dep",
          version: "^2.0.0",
        },
      ],
    };

    // 1. Dry run
    const dryRunResult = applyTemplate({
      cwd: tmpDir,
      template,
      dryRun: true,
    });

    expect(dryRunResult.totalOccurrences).toBe(4); // 3 in file1, 1 in file2
    expect(dryRunResult.filesModified).toHaveLength(2);
    expect(dryRunResult.packageSteps).toEqual([{ package: "test-dep", version: "^2.0.0" }]);
    expect(dryRunResult.stepsApplied).toBe(2);

    // Verify files were NOT changed under dryRun
    expect(readFileSync(file1, "utf8")).toBe(initialContent1);
    expect(readFileSync(file2, "utf8")).toBe(initialContent2);
    expect(readFileSync(nodeModulesFile, "utf8")).toBe(initialIgnored);
    expect(readFileSync(gitFile, "utf8")).toBe(initialIgnored);
    expect(readFileSync(distFile, "utf8")).toBe(initialIgnored);

    // 2. Real run
    const realResult = applyTemplate({
      cwd: tmpDir,
      template,
      dryRun: false,
    });

    expect(realResult.totalOccurrences).toBe(4);
    expect(realResult.filesModified).toHaveLength(2);
    expect(realResult.stepsApplied).toBe(2);

    // Verify files WERE changed
    expect(readFileSync(file1, "utf8")).toBe("bar bar bar baz\nbar");
    expect(readFileSync(file2, "utf8")).toBe("const x = bar;");

    // Verify ignored directories were skipped
    expect(readFileSync(nodeModulesFile, "utf8")).toBe(initialIgnored);
    expect(readFileSync(gitFile, "utf8")).toBe(initialIgnored);
    expect(readFileSync(distFile, "utf8")).toBe(initialIgnored);
  });

  it("transforms <script> blocks inside .vue single-file components while leaving <template> untouched", () => {
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    const vueFile = path.join(tmpDir, "src", "App.vue");
    writeFileSync(
      vueFile,
      [
        "<template>",
        "  <div>Legacy note: new Vue(options) in docs</div>",
        "</template>",
        '<script lang="ts">',
        "import Vue from 'vue';",
        "export const app = new Vue({ el: '#app' });",
        "</script>",
        "",
      ].join("\n"),
      "utf8"
    );

    const template: MigrationTemplate = {
      name: "vue-test",
      description: "Vue SFC test",
      from: "2.x",
      to: "3.x",
      package: "vue",
      steps: [
        { id: "s1", description: "createApp", find: "new Vue(", replace: "createApp(" },
        { id: "s2", description: "import", find: "import Vue from 'vue'", replace: "import { createApp } from 'vue'" },
      ],
    };

    const res = applyTemplate({ cwd: tmpDir, template, dryRun: false });
    expect(res.filesModified).toEqual([path.join("src", "App.vue")]);
    const updated = readFileSync(vueFile, "utf8");
    expect(updated).toContain("<div>Legacy note: new Vue(options) in docs</div>");
    expect(updated).toContain("import { createApp } from 'vue';");
    expect(updated).toContain("export const app = createApp({ el: '#app' });");
  });
});

describe("bundled template discovery", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  const bundledDir = path.join(repoRoot, "migrations");
  const originalCwd = process.cwd();
  const tmpDir = path.join(os.tmpdir(), `upshift-template-discovery-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(path.join(tmpDir, "migrations"), { recursive: true });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("finds the shipped templates from the bundled dist/ layout and from src/lib/", () => {
    // tsup bundles the CLI into dist/cli.js, so the module dir is <pkg>/dist at runtime.
    expect(resolveBundledMigrationsDir(path.join(repoRoot, "dist"))).toBe(bundledDir);
    expect(resolveBundledMigrationsDir(path.join(repoRoot, "src", "lib"))).toBe(bundledDir);
    expect(resolveBundledMigrationsDir(path.join(tmpDir, "a", "b", "c"))).toBeNull();
  });

  it("still finds bundled templates when the project has its own unrelated migrations/ folder", () => {
    writeFileSync(
      path.join(tmpDir, "migrations", "001_create_users.json"),
      JSON.stringify({ up: "CREATE TABLE users" })
    );
    process.chdir(tmpDir);

    expect(listTemplates("react").map((t) => t.id)).toContain("react-18-19");
    expect(findTemplate("next")?.id).toBe("next-13-14");
  });

  it("merges project-local templates with bundled ones, local overriding by id", () => {
    const local = { name: "local", package: "react", steps: [{ id: "s", description: "d", find: "a", replace: "b" }] };
    writeFileSync(path.join(tmpDir, "migrations", "react-18-19.json"), JSON.stringify(local));
    writeFileSync(path.join(tmpDir, "migrations", "acme-1-2.json"), JSON.stringify({ ...local, package: "acme" }));
    process.chdir(tmpDir);

    expect(listTemplates("react").find((t) => t.id === "react-18-19")?.name).toBe("local");
    expect(listTemplates("acme").map((t) => t.id)).toEqual(["acme-1-2"]);
    expect(listTemplates("vue").map((t) => t.id)).toContain("vue-2-3");
  });
});
