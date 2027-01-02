/**
 * Validates the composite GitHub Action (action.yml) and the `upshift schedule` workflow template
 * for yarn / pnpm repos, which have no package-lock.json.
 */
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorkflowYaml, PACKAGE_MANAGER_SETUP_SCRIPT } from "./commands/schedule.js";

const repoRoot = path.resolve(__dirname, "..");
const actionYml = readFileSync(path.join(repoRoot, "action.yml"), "utf-8");

/** Split the composite `runs.steps` list into one text block per step. */
function actionSteps(): string[] {
  const runs = actionYml.slice(actionYml.indexOf("\n  steps:\n"));
  return runs
    .split(/\n(?=    - name: )/)
    .slice(1)
    .map((s) => s.trimEnd());
}

/** The body of a `run: |` block scalar, dedented. */
function runBlock(step: string, indentSpaces: number): string {
  const lines = step.split("\n");
  const start = lines.findIndex((l) => /^\s*run: \|\s*$/.test(l));
  expect(start).toBeGreaterThan(-1);
  const pad = " ".repeat(indentSpaces);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    if (!line.startsWith(pad)) break;
    body.push(line.slice(indentSpaces));
  }
  while (body.length && body[body.length - 1] === "") body.pop();
  return body.join("\n");
}

describe("action.yml", () => {
  const steps = actionSteps();
  const stepIndex = (pattern: RegExp) => steps.findIndex((s) => pattern.test(s));

  it("does not enable setup-node's npm cache (fails when package-lock.json is absent)", () => {
    const setupNode = steps[stepIndex(/uses: actions\/setup-node@/)];
    expect(setupNode).toBeDefined();
    expect(setupNode).not.toMatch(/^\s*cache:/m);
    expect(actionYml).not.toMatch(/^\s*cache:\s*["']?npm/m);
    expect(setupNode).toMatch(/node-version: \$\{\{ inputs\.node-version \}\}/);
  });

  it("sets up the package manager in the scanned directory before scanning", () => {
    const pm = stepIndex(/\n\s+id: pm\n/);
    const scan = stepIndex(/\n\s+id: scan\n/);
    expect(pm).toBeGreaterThan(-1);
    expect(scan).toBeGreaterThan(pm);
    expect(steps[pm]).toMatch(/working-directory: \$\{\{ inputs\.working-directory \}\}/);
    expect(actionYml).toMatch(/value: \$\{\{ steps\.pm\.outputs\.package-manager \}\}/);
  });

  it("uses the same package-manager script as `upshift schedule`", () => {
    const pm = steps[stepIndex(/\n\s+id: pm\n/)];
    expect(runBlock(pm, 8)).toBe(PACKAGE_MANAGER_SETUP_SCRIPT);
  });

  it("keeps scan stderr out of the JSON report", () => {
    const scan = steps[stepIndex(/\n\s+id: scan\n/)];
    expect(scan).not.toMatch(/upshift-scan\.json 2>&1/);
    expect(scan).toMatch(/jq -e \. \/tmp\/upshift-scan\.json/);
  });

  it("defaults to a Node version that satisfies engines.node", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf-8"));
    expect(pkg.engines.node).toBe(">=20.17.0");
    // A bare major resolves to the newest release of that line on GitHub runners (20.x latest >= 20.17).
    expect(actionYml).toMatch(/node-version:\n\s+description: .*>=20\.17.*\n\s+required: false\n\s+default: "20"/);
  });

  it("passes step outputs to github-script via env: with zero ${{ ... }} interpolation inside JS code", () => {
    const commentStep = steps[stepIndex(/uses: actions\/github-script@/)];
    expect(commentStep).toBeDefined();
    const scriptStart = commentStep.indexOf("script: |");
    expect(scriptStart).toBeGreaterThan(-1);
    const scriptBody = commentStep.slice(scriptStart);
    expect(scriptBody).not.toContain("${{");
    expect(scriptBody).toContain("process.env.UPSHIFT_OUTDATED_COUNT");
  });
});

describe.skipIf(process.platform === "win32" || spawnSync("jq", ["--version"]).status !== 0)(
  "action.yml scan and threshold steps",
  () => {
    const block = (name: string) =>
      runBlock(
        actionSteps().find((s) => s.includes(`- name: ${name}`))!,
        8
      );
    const CLEAN = { counts: { critical: 0, high: 0, total: 0 }, items: [] };
    const CRITICAL = { counts: { critical: 1, high: 0, total: 1 }, items: [{ name: "x", severity: "critical" }] };

    /** Run the scan step against a stub `upshift` that prints `report`, then the gate on its outputs. */
    function gate(report: object, failOn = "critical") {
      const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-gate-"));
      try {
        writeFileSync(path.join(dir, "report.json"), JSON.stringify({ outdated: [], ...report }));
        writeFileSync(path.join(dir, "upshift"), `#!/bin/sh\ncat "${dir}/report.json"\n`);
        chmodSync(path.join(dir, "upshift"), 0o755);
        const output = path.join(dir, "out");
        writeFileSync(output, "");
        const bash = (script: string, env: Record<string, string>) =>
          spawnSync("/bin/bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
            // The step writes to fixed /tmp paths; keep parallel test runs apart.
            env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output, ...env },
            encoding: "utf-8",
          });
        const scan = bash(block("Run dependency scan").replaceAll("/tmp/upshift-scan", `${dir}/upshift-scan`), {});
        expect(scan.status, scan.stderr).toBe(0);
        const outputs = Object.fromEntries(
          readFileSync(output, "utf-8")
            .trim()
            .split("\n")
            .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
        );
        const res = bash(block("Enforce failure threshold"), {
          CRITICAL: outputs["critical-count"],
          HIGH: outputs["high-count"],
          VULNS: outputs["vulnerability-count"],
          AUDIT_STATUS: outputs["audit-status"],
          AUDIT_ERROR: outputs["audit-error"],
          FAIL_ON: failOn,
        });
        return { outputs, status: res.status, log: res.stdout + res.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("passes a clean audit and fails on a critical one", () => {
      expect(gate({ vulnerabilities: CLEAN, auditStatus: "ok" })).toMatchObject({
        status: 0,
        outputs: { "audit-status": "ok", "critical-count": "0" },
      });
      expect(gate({ vulnerabilities: CRITICAL, auditStatus: "ok" }).status).toBe(1);
    });

    it.each(["critical", "high", "vulnerabilities"])("fail-on: %s fails when the audit did not finish", (failOn) => {
      const r = gate(
        { vulnerabilities: null, auditStatus: "unknown", auditError: { code: "AUDIT_TIMEOUT", message: "m" } },
        failOn
      );
      expect(r.status).toBe(1);
      expect(r.log).toMatch(/::error::.*AUDIT_TIMEOUT/);
      expect(r.outputs).toMatchObject({ "audit-status": "unknown", "critical-count": "unknown" });
    });

    it("fail-on: none still passes, and an unsupported package manager only warns", () => {
      const unknown = (code: string) => ({ vulnerabilities: null, auditStatus: "unknown", auditError: { code } });
      expect(gate(unknown("AUDIT_FAILED"), "none").status).toBe(0);
      const r = gate(unknown("AUDIT_UNSUPPORTED"));
      expect(r.status).toBe(0);
      expect(r.log).toContain("::warning::");
    });

    it("warns, but does not start failing, for reports without auditStatus", () => {
      expect(gate({ vulnerabilities: CLEAN })).toMatchObject({ status: 0, outputs: { "audit-status": "ok" } });
      // An older CLI on a Yarn 2+ or Bun project, and a Python/Ruby/Go/Rust project, which has no such key.
      const rust = { ecosystem: "rust (cargo)" };
      for (const report of [
        { vulnerabilities: null },
        { ecosystem: "python (pip/poetry/pypi)" },
        rust,
        { ...rust, auditStatus: "ok", cargoAudit: { vulnerabilities: [], warnings: [] } },
        { ...rust, auditStatus: "unknown", auditError: { code: "AUDIT_FAILED", message: "m" }, cargoAudit: null },
      ]) {
        const r = gate(report);
        expect(r.status).toBe(0);
        expect(r.log).toContain("::warning::");
        expect(r.outputs).toMatchObject({ "audit-status": "unknown", "critical-count": "unknown" });
      }
    });
  }
);

describe.skipIf(process.platform === "win32")("package manager setup script", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Run the script with a PATH holding only `node` plus stub npm/corepack (and optionally yarn/pnpm). */
  function run(files: Record<string, string>, onPath: Array<"yarn" | "pnpm"> = []) {
    const root = mkdtempSync(path.join(os.tmpdir(), "upshift-pm-"));
    tmpDirs.push(root);
    const project = path.join(root, "project");
    const bin = path.join(root, "bin");
    mkdirSync(project);
    mkdirSync(bin);
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(project, name), content);

    const calls = path.join(root, "calls.log");
    symlinkSync(process.execPath, path.join(bin, "node"));
    for (const tool of ["npm", "corepack", ...onPath]) {
      const stub = path.join(bin, tool);
      writeFileSync(stub, `#!/bin/bash\necho "${tool} $*" >> "${calls}"\n`);
      chmodSync(stub, 0o755);
    }
    const output = path.join(root, "github_output");
    const env = path.join(root, "github_env");
    writeFileSync(output, "");
    writeFileSync(env, "");

    // Same flags GitHub uses for `shell: bash`.
    const res = spawnSync(
      "/bin/bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", PACKAGE_MANAGER_SETUP_SCRIPT],
      {
        cwd: project,
        env: { PATH: bin, GITHUB_OUTPUT: output, GITHUB_ENV: env },
        encoding: "utf-8",
      }
    );
    return {
      status: res.status,
      stderr: res.stderr,
      calls: existsSync(calls) ? readFileSync(calls, "utf-8").trim().split("\n") : [],
      output: readFileSync(output, "utf-8"),
      env: readFileSync(env, "utf-8"),
    };
  }

  const pkgJson = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: "app", version: "1.0.0", ...extra });

  it("npm project: no extra installs", () => {
    const r = run({ "package.json": pkgJson(), "package-lock.json": "{}" });
    expect(r.status).toBe(0);
    expect(r.output).toBe("package-manager=npm\n");
    expect(r.calls).toEqual([]);
  });

  it("no lockfile and no package.json: falls back to npm without failing", () => {
    const r = run({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.output).toBe("package-manager=npm\n");
  });

  it("pnpm project without pnpm installed: installs pnpm with --ignore-scripts", () => {
    const r = run({ "package.json": pkgJson(), "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output).toBe("package-manager=pnpm\n");
    expect(r.calls).toEqual(["npm install -g --ignore-scripts pnpm"]);
  });

  it("pnpm project with semver packageManager: installs that exact version with --ignore-scripts (hash stripped)", () => {
    const r = run({ "package.json": pkgJson({ packageManager: "pnpm@9.12.0+sha512.abc123" }), "pnpm-lock.yaml": "" }, [
      "pnpm",
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["npm install -g --ignore-scripts pnpm@9.12.0"]);
  });

  it("pnpm project with prerelease semver packageManager: accepts valid prerelease tag", () => {
    const r = run(
      { "package.json": pkgJson({ packageManager: "pnpm@10.0.0-rc.1+sha512.abc123" }), "pnpm-lock.yaml": "" },
      ["pnpm"]
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["npm install -g --ignore-scripts pnpm@10.0.0-rc.1"]);
  });

  it.each([
    "pnpm@file:./evil",
    "pnpm@https://attacker.example/evil.tgz",
    "pnpm@git+https://attacker.example/evil.git",
    "pnpm@9.12.0; touch pwned",
  ])("rejects untrusted non-semver packageManager specifier %s (no RCE via npm install -g)", (malicious) => {
    const rWithPnpm = run({ "package.json": pkgJson({ packageManager: malicious }), "pnpm-lock.yaml": "" }, ["pnpm"]);
    expect(rWithPnpm.status).toBe(0);
    expect(rWithPnpm.calls).toEqual([]);

    const rWithoutPnpm = run({ "package.json": pkgJson({ packageManager: malicious }), "pnpm-lock.yaml": "" });
    expect(rWithoutPnpm.status).toBe(0);
    expect(rWithoutPnpm.calls).toEqual(["npm install -g --ignore-scripts pnpm"]);
  });

  it("pnpm project with pnpm already on PATH: no install", () => {
    const r = run({ "package.json": pkgJson(), "pnpm-lock.yaml": "" }, ["pnpm"]);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("yarn classic project with yarn on PATH: no install", () => {
    const r = run({ "package.json": pkgJson({ packageManager: "yarn@1.22.22" }), "yarn.lock": "" }, ["yarn"]);
    expect(r.status).toBe(0);
    expect(r.output).toBe("package-manager=yarn\n");
    expect(r.calls).toEqual([]);
  });

  it("yarn project without yarn on PATH: installs yarn with --ignore-scripts", () => {
    const r = run({ "package.json": pkgJson(), "yarn.lock": "" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["npm install -g --ignore-scripts yarn"]);
  });

  it("rejects non-semver yarn packageManager specifiers without invoking corepack", () => {
    const r = run(
      { "package.json": pkgJson({ packageManager: "yarn@https://attacker.example/evil.tgz" }), "yarn.lock": "" },
      ["yarn"]
    );
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("yarn berry project: enables Corepack without an interactive download prompt", () => {
    const r = run({ "package.json": pkgJson({ packageManager: "yarn@4.5.0" }), "yarn.lock": "" }, ["yarn"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["corepack enable"]);
    expect(r.env).toBe("COREPACK_ENABLE_DOWNLOAD_PROMPT=0\n");
  });

  it("lockfile wins over packageManager, matching `upshift scan` detection", () => {
    const r = run({ "package.json": pkgJson({ packageManager: "yarn@4.5.0" }), "pnpm-lock.yaml": "" }, ["pnpm"]);
    expect(r.output).toBe("package-manager=pnpm\n");
    expect(r.calls).toEqual([]);
  });
});

describe("upshift schedule workflow template", () => {
  const yaml = buildWorkflowYaml({ cron: "0 9 * * 1", branch: "main", node: "20" });

  it("does not enable setup-node's npm cache", () => {
    expect(yaml).not.toMatch(/^\s*cache:/m);
  });

  it("sets up the package manager before scanning, with the shared script", () => {
    const setup = yaml.indexOf("- name: Set up package manager");
    const scan = yaml.indexOf("- name: Run Dependency Scan");
    expect(setup).toBeGreaterThan(-1);
    expect(scan).toBeGreaterThan(setup);
    expect(runBlock(yaml.slice(setup, scan), 10)).toBe(PACKAGE_MANAGER_SETUP_SCRIPT);
  });

  it("passes Slack and Discord webhook secrets via env: instead of interpolating ${{ secrets.* }} in run:", () => {
    const withNotify = buildWorkflowYaml({
      cron: "0 9 * * 1",
      branch: "main",
      node: "20",
      notifySlack: true,
      notifyDiscord: true,
    });
    expect(withNotify).toContain('run: upshift notify --slack "$UPSHIFT_SLACK_WEBHOOK"');
    expect(withNotify).toContain('run: upshift notify --discord "$UPSHIFT_DISCORD_WEBHOOK"');
    expect(withNotify).not.toMatch(/run:.*\$\{\{\s*secrets\./);
  });
});
