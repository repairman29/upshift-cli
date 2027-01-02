/**
 * Runs inside the fresh container (or the fresh directory in --mode process): does one job and prints
 * one JSON line. Only the tool's own process is timed, from spawn to exit.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const job = JSON.parse(process.argv[2]);
const registry = process.env.BENCH_REGISTRY;
const work = path.join(job.root, "work");
const testLog = path.join(job.root, "tests.log");
const env = {
  PATH: process.env.PATH,
  HOME: path.join(job.root, "home"),
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  NO_COLOR: "1",
  npm_config_audit: "false", // for installs; `npm audit` itself ignores it
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
  BENCH_TEST_LOG: testLog,
};
mkdirSync(env.HOME, { recursive: true });
// taze reads the registry from .npmrc only, so all three tools get it from the same user file.
writeFileSync(path.join(env.HOME, ".npmrc"), `registry=${registry}\n`);

const TIMEOUT_MS = 15 * 60_000;
function run(cmd, args, cwd = work) {
  const started = process.hrtime.bigint();
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 1 << 28 });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { ms: Math.round(ms), exit: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
}
function must(step, r) {
  if (r.exit !== 0) throw new Error(`${step} failed (exit ${r.exit}): ${(r.stdout + r.stderr).slice(-2000)}`);
  return r;
}
/** A new connection every time: the registry closes idle ones while a slow tool runs, and fetch would reuse a dead one. */
const takeStats = () =>
  new Promise((resolve, reject) => {
    const req = get(`${registry}-/bench/stats`, { agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve(JSON.parse(body)));
    });
    req.on("error", reject);
  });
const read = (dir, file) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), "utf8") : null);
const tail = (r) => (r.stdout + r.stderr).slice(-4000);

/** Top-level files and folders the tool left behind, except node_modules. */
const listing = () => readdirSync(work).filter((f) => f !== "node_modules");

/** Installed version of every direct dependency. */
function installed(manifest) {
  const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  return Object.fromEntries(
    names.map((n) => {
      const pkg = read(path.join(work, "node_modules", n), "package.json");
      return [n, pkg ? JSON.parse(pkg).version : null];
    })
  );
}

async function discovery() {
  // cold: like a fresh clone, with manifest and lockfile, no node_modules and no caches. warm: the same again.
  // installed: once more after `npm ci`.
  const runs = [];
  for (const phase of job.phases) {
    if (phase === "installed") must("npm ci", run("npm", ["ci", "--ignore-scripts"]));
    await takeStats();
    const r = run(job.cmd[0], job.cmd.slice(1));
    runs.push({
      phase,
      ms: r.ms,
      exit: r.exit,
      stats: await takeStats(),
      stdout: r.stdout,
      stderr: r.stderr.slice(-2000),
    });
  }
  const changed = ["package.json", "package-lock.json"].filter((f) => read(work, f) !== read(job.fixture, f));
  return { runs, changed };
}

async function upgrade() {
  // Untimed set-up, the same for every tool: install what the lockfile says and check the tests are green.
  must("npm ci", run("npm", ["ci"]));
  must("baseline tests", run("npm", ["test"]));
  const filesBefore = listing();
  rmSync(testLog, { force: true });
  await takeStats();

  const r = run(job.cmd[0], job.cmd.slice(1));

  const stats = await takeStats();
  const testRuns = (read(job.root, "tests.log") ?? "").split("\n").filter(Boolean).length;
  const manifest = read(work, "package.json");
  const lock = read(work, "package-lock.json");
  const newFiles = listing().filter((f) => !filesBefore.includes(f));

  // What a teammate or CI gets after committing the result: a clean checkout, `npm ci`, `npm test`.
  const ci = mkdtempSync(path.join(tmpdir(), "bench-ci-"));
  cpSync(job.fixture, ci, { recursive: true });
  writeFileSync(path.join(ci, "package.json"), manifest);
  if (lock !== null) writeFileSync(path.join(ci, "package-lock.json"), lock);
  const ciInstall = run("npm", ["ci"], ci);
  const ciTest = ciInstall.exit === 0 ? run("npm", ["test"], ci) : null;

  return {
    ms: r.ms,
    exit: r.exit,
    stats,
    testRuns,
    manifest,
    lockUnchanged: lock === read(job.fixture, "package-lock.json"),
    locked: lockedVersions(lock),
    installed: installed(JSON.parse(manifest)),
    newFiles,
    ciInstall: ciInstall.exit === 0 ? "ok" : tail(ciInstall).slice(0, 600),
    ciTest: ciTest && (ciTest.exit === 0 ? "ok" : "failed"),
    output: tail(r),
  };
}

/** Ctrl-C while the tool is testing an upgraded tree: SIGINT to its whole process group, as a terminal does. */
async function interrupt() {
  must("npm ci", run("npm", ["ci"]));
  const before = { manifest: read(work, "package.json"), lock: read(work, "package-lock.json") };
  const hold = path.join(job.root, "hold");
  const child = spawn(job.cmd[0], job.cmd.slice(1), {
    cwd: work,
    env: { ...env, BENCH_HOLD: hold },
    detached: true,
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve(signal ?? code)));
  const deadline = Date.now() + 120_000;
  while (!existsSync(hold)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error("the tool never tested an upgraded tree");
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 300));
  process.kill(-child.pid, "SIGINT");
  const exit = await exited;
  // Give anything still shutting down in that group time to finish writing.
  await new Promise((r) => setTimeout(r, 3_000));
  const locked = lockedVersions(before.lock);
  const state = () => ({
    manifestRestored: read(work, "package.json") === before.manifest,
    lockRestored: read(work, "package-lock.json") === before.lock,
    treeRestored: Object.entries(installed(JSON.parse(before.manifest))).every(([n, v]) => v === locked[n]),
  });
  const result = { exit, ...state() };
  if (job.recover) {
    const r = run(job.recover[0], job.recover.slice(1));
    result.recovered = { exit: r.exit, ...state() };
  }
  return result;
}

function lockedVersions(lock) {
  if (!lock) return {};
  const { packages } = JSON.parse(lock);
  const names = Object.keys({ ...packages[""].dependencies, ...packages[""].devDependencies });
  return Object.fromEntries(names.map((n) => [n, packages[`node_modules/${n}`]?.version ?? null]));
}

/** Install `packages` (name@version) on the untouched fixture and report whether the tests still pass. */
async function oracle() {
  must("npm ci", run("npm", ["ci"]));
  const install = run("npm", ["install", ...job.packages]);
  if (install.exit !== 0) return { result: /ERESOLVE/.test(tail(install)) ? "peer conflict" : "install failed" };
  return { result: run("npm", ["test"]).exit === 0 ? "pass" : "tests fail" };
}

let out;
try {
  cpSync(job.fixture, work, { recursive: true });
  out = await { discovery, upgrade, interrupt, oracle }[job.kind]();
} catch (error) {
  out = { error: String(error?.message ?? error) };
}
process.stdout.write(`\n@@BENCH@@${JSON.stringify(out)}\n`);
