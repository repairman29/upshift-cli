/**
 * Regression tests for the shipped migration templates (migrations/*.json).
 *
 * Guards against template bugs that once shipped:
 *  - package steps printed `upshift upgrade <pkg> --to ^19.0.0`, which `--to` validation rejects;
 *  - react-18-19 rewrote `ReactDOM.render(` to `ReactDOM.createRoot(...)` on the default `react-dom`
 *    import (undefined in React 19) and left the old container argument behind;
 *  - react-18-19 bumped react-dom to 19 without react (npm fails with ERESOLVE);
 *  - angular-16-17 bumped @angular/core alone (ERESOLVE against the other @angular/* 16 packages);
 *  - next-13-14 had a no-op find === replace step reported as "no match found".
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { applyTemplate, listTemplates, resolveBundledMigrationsDir, type MigrationTemplate } from "./migrate.js";
import {
  applyTemplateAstSteps,
  isRunnableAstStep,
  packageBumpCommand,
  stepKind,
  type TemplateStep,
} from "./migrate-ast.js";
import { canHandleWithAST } from "./codemod.js";
import { versionSchema, packageNameSchema } from "./validate.js";

const migrationsDir = resolveBundledMigrationsDir(path.dirname(fileURLToPath(import.meta.url)))!;
const templateFiles = readdirSync(migrationsDir).filter((f) => f.endsWith(".json"));
const shipped: Array<{ file: string; template: MigrationTemplate & { note?: string } }> = templateFiles.map((f) => ({
  file: f,
  template: JSON.parse(readFileSync(path.join(migrationsDir, f), "utf8")),
}));

function load(stem: string): MigrationTemplate {
  const t = listTemplates().find((x) => x.id === stem);
  if (!t) throw new Error(`template ${stem} not found`);
  return t;
}

describe("every shipped migration template", () => {
  it("is found and loaded by listTemplates", () => {
    expect(shipped.length).toBeGreaterThanOrEqual(7);
    const ids = listTemplates().map((t) => t.id);
    for (const { file } of shipped) expect(ids).toContain(path.basename(file, ".json"));
  });

  it.each(shipped)("$file: has unique step ids and every step is a known kind", ({ template }) => {
    const ids = template.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(packageNameSchema.safeParse(template.package).success).toBe(true);
    for (const step of template.steps as TemplateStep[]) {
      expect(stepKind(step), `step ${step.id}`).not.toBe("invalid");
    }
  });

  it.each(shipped)("$file: package steps print a command `upshift upgrade --to` accepts", ({ template }) => {
    for (const step of template.steps as TemplateStep[]) {
      if (stepKind(step) !== "package") continue;
      expect(packageNameSchema.safeParse(step.package).success, `${step.id} package`).toBe(true);
      expect(versionSchema.safeParse(step.version).success, `${step.id} version ${step.version}`).toBe(true);
      const bump = packageBumpCommand(step.package!, step.version);
      expect(bump).toEqual({ command: `upshift upgrade ${step.package} --to ${step.version}` });
    }
  });

  it.each(shipped)("$file: package step versions stay inside the template's target major", ({ template }) => {
    const targetMajor = template.to.split(".")[0];
    for (const step of template.steps as TemplateStep[]) {
      if (stepKind(step) !== "package" || step.package !== template.package) continue;
      expect(step.version!.split(".")[0]).toBe(targetMajor);
    }
  });

  it.each(shipped)("$file: find/replace steps change something", ({ template }) => {
    for (const step of template.steps as TemplateStep[]) {
      if (stepKind(step) !== "find-replace") continue;
      expect(step.find!.length).toBeGreaterThan(0);
      expect(step.replace, `${step.id} is a no-op`).not.toBe(step.find);
    }
  });

  it.each(shipped)("$file: AST steps are runnable and carry no literal fallback", ({ template }) => {
    for (const step of template.steps as TemplateStep[]) {
      if (!step.astTransform) continue;
      expect(canHandleWithAST(step.astTransform), step.id).toBe(true);
      // An AST step must not also carry a literal find/replace, which the engine would run instead.
      expect(step.find, step.id).toBeUndefined();
      expect(isRunnableAstStep(step)).toBe(true);
    }
  });

  it.each(shipped)("$file: never rewrites to ReactDOM.createRoot / ReactDOM.hydrateRoot", ({ template }) => {
    const text = JSON.stringify(template);
    expect(text).not.toMatch(/ReactDOM\.(createRoot|hydrateRoot)/);
  });

  it.each(shipped)("$file: links are https URLs", ({ template }) => {
    for (const link of template.links ?? []) expect(link).toMatch(/^https:\/\//);
  });
});

describe("packageBumpCommand", () => {
  it("rejects ranges that `upshift upgrade --to` would refuse", () => {
    for (const v of ["^19.0.0", "~5.0.0", ">=1.0.0", "19.x", "19"]) {
      const res = packageBumpCommand("react", v);
      expect("error" in res, v).toBe(true);
    }
  });

  it("accepts exact versions and dist-tags", () => {
    expect(packageBumpCommand("react", "19.3.1")).toEqual({ command: "upshift upgrade react --to 19.3.1" });
    expect(packageBumpCommand("@angular/core", "latest")).toEqual({
      command: "upshift upgrade @angular/core --to latest",
    });
    expect(packageBumpCommand("react")).toEqual({ command: "upshift upgrade react" });
  });
});

describe("react-18-19 template", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-react19-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("bumps react before react-dom, to the same exact 19.x version", () => {
    const t = load("react-18-19");
    const pkgSteps = t.steps.filter((s) => s.package && s.version);
    expect(pkgSteps.map((s) => s.package)).toEqual(["react", "react-dom"]);
    expect(pkgSteps[0].version).toBe(pkgSteps[1].version);
    expect(pkgSteps[0].version).toMatch(/^19\.\d+\.\d+$/);
  });

  it("rewrites render/hydrate to react-dom/client APIs with reordered arguments", async () => {
    mkdirSync(path.join(dir, "src"));
    const entry = path.join(dir, "src", "index.jsx");
    writeFileSync(
      entry,
      [
        "import React from 'react';",
        "import ReactDOM from 'react-dom';",
        "import App from './App';",
        "",
        "ReactDOM.render(<App />, document.getElementById('app'));",
        "",
      ].join("\n")
    );
    const ssr = path.join(dir, "src", "client.tsx");
    writeFileSync(
      ssr,
      ["import * as ReactDOM from 'react-dom';", "ReactDOM.hydrate(<App />, container);", ""].join("\n")
    );

    const t = load("react-18-19");
    const result = await applyTemplateAstSteps(applyTemplate({ cwd: dir, template: t, dryRun: false }), t, dir, false);

    const out = readFileSync(entry, "utf8");
    expect(out).toContain("createRoot(document.getElementById('app')).render(<App />)");
    expect(out).toMatch(/import \{ createRoot \} from ["']react-dom\/client["']/);
    expect(out).not.toContain("ReactDOM.render(");
    expect(out).not.toContain("ReactDOM.createRoot");
    // The old container argument must not be left behind.
    expect(out).not.toMatch(/render\(<App \/>,/);

    const outSsr = readFileSync(ssr, "utf8");
    expect(outSsr).toContain("hydrateRoot(container, <App />)");
    expect(outSsr).toMatch(/import \{ hydrateRoot \} from ["']react-dom\/client["']/);

    const byId = Object.fromEntries(result.stepResults.map((s) => [s.stepId, s]));
    expect(byId.createRoot.skipped).toBe(false);
    expect(byId.createRoot.filesModified).toEqual([path.join("src", "index.jsx")]);
    expect(byId.hydrateRoot.skipped).toBe(false);
    expect(result.stepsSkipped).toBe(0);
    expect(result.packageSteps).toEqual([
      { package: "react", version: "19.3.1" },
      { package: "react-dom", version: "19.3.1" },
    ]);
  });

  it("dry run reports AST changes without writing", async () => {
    const entry = path.join(dir, "index.js");
    const src = "import ReactDOM from 'react-dom';\nReactDOM.render(el, root);\n";
    writeFileSync(entry, src);
    const t = load("react-18-19");
    const result = await applyTemplateAstSteps(applyTemplate({ cwd: dir, template: t, dryRun: true }), t, dir, true);
    expect(readFileSync(entry, "utf8")).toBe(src);
    expect(result.filesModified).toEqual(["index.js"]);
    expect(result.totalOccurrences).toBe(1);
  });

  it("leaves files without ReactDOM.render untouched and reports the step as skipped", async () => {
    const entry = path.join(dir, "index.js");
    const src = "import { createRoot } from 'react-dom/client';\ncreateRoot(root).render(el);\n";
    writeFileSync(entry, src);
    const t = load("react-18-19");
    const result = await applyTemplateAstSteps(applyTemplate({ cwd: dir, template: t, dryRun: false }), t, dir, false);
    expect(readFileSync(entry, "utf8")).toBe(src);
    expect(result.stepResults.find((s) => s.stepId === "createRoot")?.skipped).toBe(true);
  });
});

describe("other templates", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-tpl-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("angular-16-17 does not bump @angular/core on its own and points to ng update", () => {
    const t = load("angular-16-17") as MigrationTemplate & { note?: string };
    expect(t.steps.some((s) => s.package === "@angular/core")).toBe(false);
    expect(t.steps.map((s) => s.description).join(" ")).toContain("ng update @angular/core@17 @angular/cli@17");
    expect(t.note).toContain("before");
  });

  it("eslint-8-9 pins ESLint 9 (latest is 10.x) and bumps @eslint/js to the same version", () => {
    const t = load("eslint-8-9");
    expect(t.package).toBe("eslint");
    const pkgSteps = t.steps.filter((s) => s.package && s.version);
    expect(pkgSteps.map((s) => s.package)).toEqual(["eslint", "@eslint/js"]);
    for (const s of pkgSteps) expect(s.version).toMatch(/^9\.\d+\.\d+$/);
    expect(pkgSteps[0].version).toBe(pkgSteps[1].version);
    // The 8.57.1 stepping stone and the flat-config work are manual steps, listed before the bumps.
    const ids = t.steps.map((s) => s.id);
    expect(ids.indexOf("land-on-8-57")).toBeLessThan(ids.indexOf("eslint"));
    expect(ids.indexOf("flat-config")).toBeLessThan(ids.indexOf("eslint"));
    expect(stepKind(t.steps.find((s) => s.id === "land-on-8-57") as TemplateStep)).toBe("manual");
    expect(t.steps.find((s) => s.id === "land-on-8-57")?.description).toContain("upshift upgrade eslint --to 8.57.1");
  });

  it("eslint-8-9 is the template listed for the eslint package", () => {
    expect(listTemplates("eslint").map((t) => t.id)).toEqual(["eslint-8-9"]);
  });

  it("next-13-14 has no no-op literal step and bumps next to 14.x", () => {
    const t = load("next-13-14") as MigrationTemplate;
    const metadata = t.steps.find((s) => s.id === "metadata-export") as TemplateStep;
    expect(stepKind(metadata)).toBe("manual");
    expect(t.steps.find((s) => s.package === "next")?.version).toMatch(/^14\./);
  });

  it("vue-2-3 rewrites a Vue 2 entry to createApp(...).mount(...)", () => {
    const entry = path.join(dir, "main.js");
    writeFileSync(
      entry,
      [
        'import Vue from "vue";',
        "import App from './App.vue';",
        "new Vue({ render: (h) => h(App) }).$mount('#app');",
        "",
      ].join("\n")
    );
    const t = load("vue-2-3");
    applyTemplate({ cwd: dir, template: t, dryRun: false });
    const out = readFileSync(entry, "utf8");
    expect(out).toContain('import { createApp } from "vue"');
    expect(out).toContain("createApp({ render: (h) => h(App) }).mount('#app')");
    expect(out).not.toContain("$mount");
    expect(out).not.toContain("new Vue(");
  });
});
