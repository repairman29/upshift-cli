#!/usr/bin/env node
/**
 * Clean-room smoke test of the npm tarball: audit it, install it like a user, and run it.
 *
 *   npm run smoke:tarball                          pack this checkout (after a build) and test it
 *   node scripts/smoke-tarball.mjs <file.tgz>      test an existing tarball
 *
 * The install has its own HOME, npm cache and project outside the repository, and gets only a few
 * environment variables. So it cannot borrow this checkout's node_modules or .npmrc, and install
 * scripts never see the tokens of the shell or CI job that started it. Needs the npm registry.
 */
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const TIMEOUT_MS = 180_000;
const KEEP_ENV = /^(?:https?_proxy|no_proxy|node_extra_ca_certs|systemroot|comspec|pathext|lang)$/i;

const work = realpathSync(mkdtempSync(path.join(tmpdir(), "upshift-smoke-")));
const home = path.join(work, "home");
const project = path.join(work, "project");
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => KEEP_ENV.test(name))),
  // npm puts this checkout's node_modules/.bin on PATH when it runs a script.
  PATH: (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => !dir.includes("node_modules"))
    .join(path.delimiter),
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  TMPDIR: work,
  TEMP: work,
  TMP: work,
  npm_config_cache: path.join(work, "npm-cache"),
  npm_config_update_notifier: "false",
};

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { cwd: project, env, encoding: "utf8", timeout: TIMEOUT_MS, ...options });
  return {
    code: r.status,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? r.error.message : ""}`,
    stdout: r.stdout ?? "",
  };
}

/** npm and the installed `upshift` are .cmd shims on Windows, which need a shell. Arguments here are fixed. */
const shim = (cmd, args) =>
  process.platform === "win32"
    ? run(
        `"${cmd}"`,
        args.map((a) => `"${a}"`),
        { shell: true }
      )
    : run(cmd, args);
const upshift = (...args) => shim(path.join(project, "node_modules", ".bin", "upshift"), args);

function expect(ok, message, r) {
  if (!ok) throw new Error(`${message}${r ? ` (exit ${r.code})\n${r.out.trim().slice(-2000)}` : ""}`);
}

function pack() {
  const r = shim("npm", ["pack", ROOT, "--ignore-scripts", "--pack-destination", work]);
  const name = readdirSync(work).find((f) => f.endsWith(".tgz"));
  expect(r.code === 0 && name, "npm pack failed", r);
  return path.join(work, name);
}

const CHECKS = {
  "--version matches package.json": () => {
    const r = upshift("--version");
    expect(r.code === 0 && r.stdout.trim() === pkg.version, `expected ${pkg.version}`, r);
  },
  "doctor supports this Node": () => {
    const r = upshift("doctor", "--json");
    expect(r.code === 0, "doctor failed", r);
    const node = JSON.parse(r.stdout).checks.find((c) => c.name === "Node.js version");
    expect(node?.status === "ok", "Node.js check is not ok", r);
  },
  "bundled migration templates are found": () => {
    const r = upshift("migrate", "react", "--list");
    expect(r.code === 0 && r.out.includes("react-18-to-19"), "react-18-to-19 is not listed", r);
  },
  "wrong usage exits non-zero": () => {
    for (const args of [["no-such-command"], ["upgrade", "ms", "--all"]]) {
      const r = upshift(...args);
      expect(r.code > 0, `\`upshift ${args.join(" ")}\` did not fail`, r);
    }
  },
  "scan finds an outdated package": () => {
    const r = upshift("scan", "--json");
    expect(r.code === 0, "scan failed", r);
    const found = JSON.parse(r.stdout).outdated.some((p) => p.name === "ms" && p.current === "2.0.0");
    expect(found, "ms 2.0.0 is not listed as outdated", r);
  },
  "a failed test run rolls back byte for byte": () => {
    const files = ["package.json", "package-lock.json"].map((name) => path.join(project, name));
    const before = files.map((file) => readFileSync(file));
    const r = upshift("upgrade", "ms", "--yes");
    expect(r.code === 1 && r.out.includes("Tests failed after upgrading ms"), "the upgrade did not reach the tests", r);
    files.forEach((file, i) => expect(readFileSync(file).equals(before[i]), `${path.basename(file)} changed`, r));
    const ms = JSON.parse(readFileSync(path.join(project, "node_modules", "ms", "package.json"), "utf8"));
    expect(ms.version === "2.0.0", `node_modules has ms ${ms.version}, not 2.0.0`, r);
  },
};

let failed = 0;
function step(name, fn) {
  try {
    fn();
    console.log(`ok    ${name}`);
    return true;
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}: ${err.message}`);
    return false;
  }
}

try {
  mkdirSync(home);
  mkdirSync(project);
  for (let dir = work; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    expect(!existsSync(path.join(dir, "node_modules")), `not a clean room: ${dir} has a node_modules`);
  }
  const tarball = process.argv[2] ? path.resolve(process.argv[2]) : pack();
  // Same format as `npm view upshift-cli dist.integrity`, to compare after publishing.
  const integrity = createHash("sha512").update(readFileSync(tarball)).digest("base64");
  console.log(
    `${path.basename(tarball)}  sha512-${integrity}\nNode ${process.version}, ${process.platform} ${process.arch}`
  );

  // `ms` 2.0.0 is outdated on purpose, and the tests always fail, so an upgrade has to roll back.
  const manifest = {
    name: "smoke",
    version: "1.0.0",
    private: true,
    scripts: { test: "exit 1" },
    dependencies: { ms: "2.0.0" },
  };
  writeFileSync(path.join(project, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const ready =
    step("tarball audit", () => {
      const r = run(process.execPath, [path.join(ROOT, "scripts", "audit-tarball.mjs"), tarball]);
      expect(r.code === 0, "audit failed", r);
    }) &&
    step("installs in a clean project", () => {
      const r = shim("npm", ["install", "--no-audit", "--no-fund", tarball]);
      expect(r.code === 0, "npm install failed", r);
    });
  if (ready) for (const [name, fn] of Object.entries(CHECKS)) step(name, fn);
} catch (err) {
  failed++;
  console.error(`FAIL  setup: ${err.message}`);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}

console.log(failed ? `tarball smoke: ${failed} failed` : "tarball smoke: OK");
process.exitCode = failed ? 1 : 0;
