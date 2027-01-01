#!/usr/bin/env node
/**
 * Breaking-upgrade replay lab: runs the built CLI and real npm against a loopback registry of stub
 * packages, then judges each case from independent evidence (file hashes, test processes, connections).
 *
 *   npm run bench:replay                 build, run all 50 cases, exit 1 if any gate is red
 *   npm run bench:replay -- --write      also update SCORECARD.json and SCORECARD.md
 *   npm run bench:replay -- --check      also fail if the committed SCORECARD.json differs
 *   npm run bench:replay -- --self-test  inject six faults; each must turn exactly its own gate red
 *
 * Options: --only <id,id>  --cli <path to cli.js>  --concurrency <n> (default 2)
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fileText, startRegistry } from "./registry.mjs";
import { redGates, score, toMarkdown } from "./score.mjs";

const LAB = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(LAB, "../..");
const CASES_FILE = path.join(LAB, "cases.json");
const STEP_TIMEOUT_MS = 120_000;

export const loadLab = () => JSON.parse(readFileSync(CASES_FILE, "utf8"));

/** Fault → the one gate it must turn red, and the kind of case it is injected into. */
export const FAULTS = {
  "lockfile-byte": { gate: "restored-bytes", target: "reverted" },
  "stray-file": { gate: "no-stray-files", target: "reverted" },
  "false-passed": { gate: "no-false-verification", target: "unverified" },
  "dropped-case": { gate: "all-cases-ran", target: "reverted" },
  "unproven-fix": { gate: "fix-proven", target: "fixed" },
  "external-request": { gate: "offline", target: "reverted" },
};

/** Cases the self-test runs: one of each kind, so that every rate has a denominator. */
export const SELF_TEST_CASES = {
  reverted: "lock-v1",
  unverified: "unverified-npm-placeholder",
  fixed: "template-react-render",
  control: "control-patch",
};

function exec(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const isWinNpm = process.platform === "win32" && command === "npm";
    const child = isWinNpm
      ? spawn(
          env.ComSpec || process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", `"npm ${args.map((a) => `"${a}"`).join(" ")}"`],
          { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: true }
        )
      : spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), STEP_TIMEOUT_MS);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`${path.basename(command)} ${args[0]} killed by ${signal}`));
      else resolve({ code, output });
    });
  });
}

const SKIP = new Set([".git", ".upshift", "node_modules"]);

/** Every project path → type, mode and content hash (or link target). Written without the CLI's own code. */
export function hashTree(root, rel = "", out = {}) {
  for (const name of readdirSync(path.join(root, rel)).sort()) {
    if (SKIP.has(name)) continue;
    const at = path.posix.join(rel, name);
    const full = path.join(root, at);
    const stat = lstatSync(full);
    const mode = (stat.mode & 0o777).toString(8);
    if (stat.isSymbolicLink()) out[at] = `link ${readlinkSync(full)}`;
    else if (stat.isDirectory()) {
      out[at] = `dir ${mode}`;
      hashTree(root, at, out);
    } else out[at] = `file ${mode} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
  }
  return out;
}

export function diffTrees(before, after) {
  return {
    changed: Object.keys(before).filter((p) => p in after && before[p] !== after[p]),
    removed: Object.keys(before).filter((p) => !(p in after)),
    added: Object.keys(after).filter((p) => !(p in before)),
  };
}

/** Installed version of every package in every node_modules under `root`. */
function installedVersions(root, rel = "node_modules", out = {}) {
  const dir = path.join(root, rel);
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const at = path.posix.join(rel, name);
    if (name.startsWith("@")) {
      installedVersions(root, at, out);
      continue;
    }
    const manifest = path.join(root, at, "package.json");
    if (!lstatSync(path.join(root, at)).isSymbolicLink() && existsSync(manifest)) {
      out[at] = JSON.parse(readFileSync(manifest, "utf8")).version;
      installedVersions(root, `${at}/node_modules`, out);
    }
  }
  return out;
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** Write the fixture, install it with real npm, then give its lockfile the shape the case is about. */
async function setUpProject(c, root, env) {
  const { project } = c;
  const lockfile = project.lockfile ?? "v3";
  const cwd = project.workspace ? path.join(root, project.workspace) : root;
  const write = (dir, file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  const manifest = (fields) => JSON.stringify(fields, null, 2) + "\n";

  if (project.workspace) {
    write(root, "package.json", manifest({ name: `replay-${c.id}`, private: true, workspaces: [project.workspace] }));
  }
  const { scripts = { test: "node test.mjs" }, dependencies, devDependencies } = project;
  // Ranges without ^ or ~ first, so npm installs the "before" version rather than the newest in range.
  const pin = (deps) => deps && Object.fromEntries(Object.entries(deps).map(([n, v]) => [n, v.replace(/^[~^]/, "")]));
  for (const fix of [pin, (deps) => deps]) {
    const pkg = { name: `replay-${c.id}-app`, version: "1.0.0", private: true };
    if (scripts) pkg.scripts = scripts;
    if (dependencies) pkg.dependencies = fix(dependencies);
    if (devDependencies) pkg.devDependencies = fix(devDependencies);
    write(cwd, "package.json", manifest(pkg));
    const args = ["install", "--lockfile-version", /^v\d$/.test(lockfile) ? lockfile.slice(1) : "3"];
    const r = await exec("npm", args, { cwd: root, env });
    if (r.code !== 0) throw new Error(`fixture npm install failed: ${r.output.slice(-300)}`);
  }
  for (const [file, lines] of Object.entries(project.files)) write(cwd, file, fileText(lines));
  for (const [name, version] of Object.entries(pin({ ...dependencies, ...devDependencies }))) {
    const { installed } = readDependency(root, cwd, name);
    if (installed !== version) throw new Error(`fixture has ${name}@${installed} before the upgrade, not ${version}`);
  }

  const lock = path.join(root, "package-lock.json");
  const rewrite = (fn) => {
    for (const file of [lock, path.join(root, "package.json")]) writeFileSync(file, fn(readFileSync(file, "utf8")));
  };
  if (lockfile === "none") rmSync(lock, { force: true });
  else if (lockfile === "crlf") rewrite((s) => s.replace(/\n/g, "\r\n"));
  else if (lockfile === "no-final-newline") rewrite((s) => s.trimEnd());
  else if (lockfile === "shrinkwrap") renameSync(lock, path.join(root, "npm-shrinkwrap.json"));
  else if (/^v\d$/.test(lockfile) && readJson(lock).lockfileVersion !== Number(lockfile.slice(1))) {
    throw new Error(`npm did not write a ${lockfile} lockfile`);
  }
  if (project.npmrc) write(root, ".npmrc", fileText(project.npmrc));
  return cwd;
}

/** Declared range, section and installed version of `name` as the project sees them now. */
function readDependency(root, cwd, name) {
  const pkg = readJson(path.join(cwd, "package.json"));
  const section = ["dependencies", "devDependencies"].find((s) => pkg[s]?.[name]);
  const installed = [cwd, root]
    .map((dir) => path.join(dir, "node_modules", name, "package.json"))
    .find((file) => existsSync(file));
  return { section, range: pkg[section]?.[name], installed: installed && readJson(installed).version };
}

async function runCase(c, { cli, registry, work, fault }) {
  const dir = path.join(work, fault ? `${c.id}--${fault}` : c.id);
  const root = path.join(dir, "project");
  const home = path.join(dir, "home");
  const logFile = path.join(dir, "evidence.jsonl");
  const reportFile = path.join(dir, "report.json");
  for (const d of [root, home]) mkdirSync(d, { recursive: true });
  writeFileSync(logFile, "");
  const served = registry.addCase(c.id, c.packages);

  // An allowlist, so nothing from the caller's npm config, tokens or Upshift settings leaks in.
  const guardPath = path.join(LAB, "guard.cjs").replace(/\\/g, "/");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    ...(process.platform === "win32"
      ? {
          SystemRoot: process.env.SystemRoot,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          USERPROFILE: home,
          APPDATA: path.join(home, "AppData", "Roaming"),
          LOCALAPPDATA: path.join(home, "AppData", "Local"),
          TEMP: process.env.TEMP ?? tmpdir(),
          TMP: process.env.TMP ?? tmpdir(),
        }
      : {}),
    CI: "1",
    NO_COLOR: "1",
    NODE_OPTIONS: `--require ${JSON.stringify(guardPath)}`,
    REPLAY_LAB_LOG: logFile,
    npm_config_registry: served.url,
    npm_config_cache: path.join(dir, "npm-cache"),
    npm_config_userconfig: path.join(home, ".npmrc"),
    npm_config_globalconfig: path.join(home, "global-npmrc"),
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    DO_NOT_TRACK: "1",
    UPSHIFT_API_URL: served.url.slice(0, -1),
  };
  const evidence = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  const testRuns = () =>
    evidence()
      .filter((e) => e.type === "exit" && e.script === "test.mjs")
      .map((e) => e.code);

  const cwd = await setUpProject(c, root, env);
  const upshift = (args) => exec(process.execPath, [cli, ...args], { cwd, env });
  const runTest = async () => (await exec(process.execPath, ["test.mjs"], { cwd, env })).code;

  // A case proves nothing unless its test is green before the upgrade.
  const hasTest = existsSync(path.join(cwd, "test.mjs"));
  if (hasTest && (await runTest()) !== 0) throw new Error("the fixture's test fails before the upgrade");

  // `npm install <package>@<target>`: a CLI that crashes early must not score as a perfect rollback.
  const installsTried = () =>
    evidence().filter(
      (e) => e.type === "exit" && e.script.startsWith("npm") && e.args[0] === "install" && targets.includes(e.args[1])
    );

  const { run } = c;
  const batch = run.mode === "batch";
  const wanted = batch ? run.targets : { [run.package]: run.to };
  // Upshift keeps a ~range by asking npm for ~version.
  const targets = Object.entries(wanted).flatMap(([name, to]) => [`${name}@${to}`, `${name}@~${to}`]);

  const before = { tree: hashTree(root), installed: installedVersions(root), testRuns: testRuns().length };

  const upgrade = await upshift([
    "upgrade",
    ...(batch ? ["--report", reportFile] : [run.package, "--to", run.to]),
    "--yes",
    ...(run.flags ?? []),
  ]);
  const report = batch && existsSync(reportFile) ? readJson(reportFile) : null;
  let claim = batch
    ? (report?.verification ?? null)
    : (/^Verification: (passed|failed|unverified)\b/m.exec(upgrade.output)?.[1] ?? null);

  if (fault === "lockfile-byte") appendFileSync(path.join(root, "package-lock.json"), " ");
  if (fault === "stray-file") writeFileSync(path.join(root, "left-behind.tmp"), "");
  if (fault === "false-passed") claim = "passed";
  if (fault === "external-request") {
    await exec(process.execPath, ["-e", "fetch('http://192.0.2.1/').catch(() => {})"], { cwd, env });
  }

  const observed = Object.keys(c.expect.installed).map((name) => [name, readDependency(root, cwd, name)]);
  const landed = Object.entries(wanted).filter(([name, to]) => readDependency(root, cwd, name).installed === to);
  const mismatches = observed
    .filter(([name, dep]) => dep.installed !== c.expect.installed[name])
    .map(([name, dep]) => `${name}@${dep.installed} installed, expected ${c.expect.installed[name]}`);
  for (const [name, want] of Object.entries(c.expect.declared ?? {})) {
    const { section, range } = readDependency(root, cwd, name);
    if (`${section} ${range}` !== want) mismatches.push(`${name} declared as ${section} ${range}, expected ${want}`);
  }
  if (c.expect.output && !upgrade.output.includes(c.expect.output)) {
    mismatches.push(`output lacks "${c.expect.output}"`);
  }
  if (c.expect.stages) {
    const stages = Object.fromEntries((report?.failed ?? []).map((f) => [f.name, f.stage]));
    if (JSON.stringify(stages) !== JSON.stringify(c.expect.stages)) {
      mismatches.push(`failure stages ${JSON.stringify(stages)}, expected ${JSON.stringify(c.expect.stages)}`);
    }
  }

  const installedNow = installedVersions(root);
  const names = [...new Set([...Object.keys(before.installed), ...Object.keys(installedNow)])].sort();
  const result = {
    id: c.id,
    outcome:
      landed.length === 0 ? "rolled_back" : landed.length === Object.keys(wanted).length ? "upgraded" : "partial",
    upgrade: {
      exit: upgrade.code,
      attempted: installsTried().length > 0,
      claim,
      testRuns: testRuns().slice(before.testRuns),
    },
    expectationMismatches: mismatches,
    tree: diffTrees(before.tree, hashTree(root)),
    installedDrift: names
      .filter((n) => before.installed[n] !== installedNow[n])
      .map((n) => `${n} ${before.installed[n] ?? "absent"} -> ${installedNow[n] ?? "absent"}`),
  };

  if (c.fix) {
    // What a user does next: keep the upgrade, apply the bundled template, run the tests again.
    if (fault === "unproven-fix") writeFileSync(path.join(cwd, "test.mjs"), "process.exit(0);\n");
    const kept = await upshift(["upgrade", run.package, "--to", run.to, "--yes", "--skip-tests"]);
    if (kept.code !== 0) throw new Error(`could not keep the upgrade for the fix step: ${kept.output.slice(-300)}`);
    const testAfterUpgrade = await runTest();
    await upshift(["migrate", c.fix.template]);
    result.fix = { testAfterUpgrade, testAfterTemplate: await runTest() };
  }

  result.external = evidence()
    .filter((e) => e.type === "external")
    .map((e) => e.host);
  result.unexpectedRequests = [...served.unexpected];
  return result;
}

async function runCases(cases, { concurrency, onDone, ...ctx }) {
  const results = new Array(cases.length);
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const i = next++;
      try {
        results[i] = await runCase(cases[i], ctx);
      } catch (err) {
        results[i] = { id: cases[i].id, error: err instanceof Error ? err.message : String(err) };
      }
      onDone?.(results[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
  return results;
}

/** Run `fn` with a registry and a scratch directory that are both gone afterwards. */
async function withLab(lab, fn) {
  const work = realpathSync(mkdtempSync(path.join(tmpdir(), "upshift-replay-")));
  const registry = await startRegistry(lab.packages);
  try {
    return await fn({ registry, work });
  } finally {
    await registry.close();
    rmSync(work, { recursive: true, force: true });
  }
}

const clean = { ...process.env, NODE_OPTIONS: "" };
async function describeRun(cli) {
  const version = async (cmd, args) => (await exec(cmd, args, { cwd: LAB, env: clean })).output.trim();
  return {
    cliVersion: await version(process.execPath, [cli, "--version"]),
    fixturesSha256: createHash("sha256").update(readFileSync(CASES_FILE)).digest("hex"),
    environment: {
      node: process.versions.node,
      npm: await version("npm", ["--version"]),
      platform: process.platform,
    },
  };
}

export async function bench({ cli, concurrency = 2, only, onDone }) {
  const lab = loadLab();
  const cases = only ? lab.cases.filter((c) => only.includes(c.id)) : lab.cases;
  const groups = only ? {} : lab.groups;
  const results = await withLab(lab, (ctx) => runCases(cases, { ...ctx, cli, concurrency, onDone }));
  return { card: score({ ...(await describeRun(cli)), groups, cases, results }), lab: { ...lab, cases, results } };
}

/** Inject every fault into a real run. Returns the red gates per fault, and for the clean run. */
export async function selfTest({ cli, concurrency = 2 }) {
  const lab = loadLab();
  const cases = lab.cases.filter((c) => Object.values(SELF_TEST_CASES).includes(c.id));
  const grade = (results) => redGates(score({ groups: {}, cases, results }));
  return withLab(lab, async (ctx) => {
    const baseline = await runCases(cases, { ...ctx, cli, concurrency });
    const red = { none: grade(baseline) };
    for (const [fault, { target }] of Object.entries(FAULTS)) {
      const id = SELF_TEST_CASES[target];
      const others = baseline.filter((r) => r.id !== id);
      const faulty =
        fault === "dropped-case"
          ? []
          : await runCases(
              cases.filter((c) => c.id === id),
              { ...ctx, cli, fault, concurrency: 1 }
            );
      red[fault] = grade([...others, ...faulty]);
    }
    return red;
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      write: { type: "boolean" },
      check: { type: "boolean" },
      "self-test": { type: "boolean" },
      only: { type: "string" },
      cli: { type: "string", default: path.join(REPO, "dist", "cli.js") },
      concurrency: { type: "string", default: "2" },
    },
  });
  const cli = path.resolve(values.cli);
  const concurrency = Number(values.concurrency);
  if (!existsSync(cli)) throw new Error(`${cli} not found; run \`npm run build\` first`);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");

  if (values["self-test"]) {
    const red = await selfTest({ cli, concurrency });
    let ok = red.none.length === 0;
    console.log(`no fault: ${ok ? "all gates green" : `RED ${red.none.join(", ")}`}`);
    for (const [fault, { gate }] of Object.entries(FAULTS)) {
      const caught = red[fault].length === 1 && red[fault][0] === gate;
      ok &&= caught;
      console.log(
        `${caught ? "caught" : "MISSED"} ${fault}: expected ${gate}, red: ${red[fault].join(", ") || "none"}`
      );
    }
    return ok ? 0 : 1;
  }

  const only = values.only?.split(",");
  if (only && (values.write || values.check)) throw new Error("--only cannot be combined with --write or --check");
  const { card, lab } = await bench({
    cli,
    concurrency,
    only,
    onDone: (r) => console.error(r.error ? `ERROR ${r.id}: ${r.error}` : `ran ${r.id}: ${r.outcome}`),
  });
  const markdown = toMarkdown(card, lab);
  console.log(markdown);

  const jsonFile = path.join(LAB, "SCORECARD.json");
  let ok = card.pass;
  if (values.check) {
    // Results must match on any machine; only the recorded Node, npm and OS may differ.
    const comparable = (c) => JSON.stringify({ ...c, environment: null });
    const same = comparable(readJson(jsonFile)) === comparable(card);
    console.log(same ? "Matches the committed SCORECARD.json." : "DIFFERS from the committed SCORECARD.json.");
    ok &&= same;
  }
  if (values.write) {
    writeFileSync(jsonFile, JSON.stringify(card, null, 2) + "\n");
    writeFileSync(path.join(LAB, "SCORECARD.md"), markdown);
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`Replay lab error: ${err.message}`);
      process.exitCode = 1;
    }
  );
}
