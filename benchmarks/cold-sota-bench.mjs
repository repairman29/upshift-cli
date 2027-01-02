#!/usr/bin/env node
/**
 * Cold-start comparison of upshift-cli (this checkout), npm-check-updates and taze on real packages.
 *
 *   npm run build && node benchmarks/cold-sota-bench.mjs
 *
 * Every measured run gets a brand-new container: empty npm and tool caches, no node_modules. Without
 * Docker it falls back to brand-new directories (--mode process), and RESULTS.md says so.
 *
 * Writes results.json (raw data of every run) and RESULTS.md (generated from it, never edited by hand).
 *
 * Options:
 *   --mode auto|container|process   default auto: container if `docker info` works
 *   --repeats <n>                   discovery runs per tool and fixture (default 5)
 *   --upgrade-repeats <n>           upgrade runs per tool and fixture (default 5)
 *   --latency <ms>                  wait before every registry response (default 30)
 *   --only <text>                   only fixtures whose name contains this (writes no files)
 *   --render                        only rebuild RESULTS.md from results.json
 *   --refresh                       move the snapshot date to today and re-pin every `latest`
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { renderResults } from "./lib/report.mjs";

// Node's fetch ignores HTTPS_PROXY unless this is set at startup.
if ((process.env.HTTPS_PROXY ?? process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const env = { ...process.env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1" };
  process.exit(spawnSync(process.execPath, process.argv.slice(1), { stdio: "inherit", env }).status ?? 1);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const CACHE = path.join(HERE, ".cache");
const IMAGE_DIR = path.join(CACHE, "image");
const RESULTS = path.join(HERE, "results.json");
const SNAPSHOT = path.join(HERE, "registry-snapshot.json");

const COMPETITORS = { "npm-check-updates": "23.1.1", taze: "21.4.0" };
const NODE_IMAGE = "node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e";
const IMAGE_TAG = "upshift-cold-bench";

const BIN = {
  upshift: "upshift/node_modules/upshift-cli/dist/cli.js",
  ncu: "ncu/node_modules/npm-check-updates/build/cli.js",
  taze: "taze/node_modules/taze/bin/taze.mjs",
};

/** "What is behind its latest version?" -l makes taze look at exact pins too, as the others do. */
const DISCOVERY = {
  upshift: ["upshift", "scan", "--json"],
  ncu: ["ncu", "--jsonUpgraded"],
  taze: ["taze", "latest", "-l", "--json"],
  // For reference: the two npm commands that upshift scan runs.
  "npm outdated": ["npm", "outdated", "--json"],
  "npm audit": ["npm", "audit", "--json"],
};
/** "Move everything to latest." Each tool's most careful unattended mode, plus upshift's faster batch mode. */
const UPGRADE = {
  "upshift --isolate": ["upshift", "upgrade", "--all", "--isolate", "--yes"],
  "upshift (batch)": ["upshift", "upgrade", "--all", "--yes"],
  "ncu --doctor": ["ncu", "--doctor", "-u"],
  "taze -w -i": ["taze", "latest", "-w", "-i"],
};
/** Ctrl-C during the tests. taze never runs tests, so there is no such moment. */
const INTERRUPT = ["upshift --isolate", "upshift (batch)", "ncu --doctor"];
/** upshift has a command for recovering afterwards; the other tools leave that to git. */
const RECOVER = ["upshift", "rollback", "--yes"];
const INTERRUPT_FIXTURE = "upgrade-all-breaking";
/** Stored under other names, so GitHub does not raise security alerts for these deliberately old packages. */
const FIXTURE_FILES = { "manifest.json": "package.json", "lock.json": "package-lock.json" };
const DISCOVERY_FIXTURES = ["api-service", "web-app", "odd-specs"];
const UPGRADE_FIXTURES = ["upgrade-mixed", "upgrade-linked", "upgrade-all-breaking"];

const { values: opts } = parseArgs({
  options: {
    mode: { type: "string", default: "auto" },
    repeats: { type: "string", default: "5" },
    "upgrade-repeats": { type: "string", default: "5" },
    latency: { type: "string", default: "30" },
    only: { type: "string" },
    render: { type: "boolean", default: false },
    refresh: { type: "boolean", default: false },
  },
});

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const sh = (cmd, args, cwd = REPO) => execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const log = (text) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${text}`);

function render() {
  writeFileSync(path.join(HERE, "RESULTS.md"), renderResults(readJson(RESULTS)));
  log("wrote benchmarks/RESULTS.md");
}

/** Install the three tools the way users do (upshift from its npm tarball) into the image folder. */
function prepareTools() {
  if (!existsSync(path.join(REPO, "dist/cli.js"))) throw new Error("dist/cli.js is missing: run `npm run build` first");
  rmSync(IMAGE_DIR, { recursive: true, force: true });
  const pack = mkdtempSync(path.join(os.tmpdir(), "bench-pack-"));
  const tarball = path.join(pack, sh("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", pack]));
  const specs = {
    upshift: tarball,
    ncu: `npm-check-updates@${COMPETITORS["npm-check-updates"]}`,
    taze: `taze@${COMPETITORS.taze}`,
  };
  for (const [tool, spec] of Object.entries(specs)) {
    const dir = path.join(IMAGE_DIR, "tools", tool);
    mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "package.json"), { private: true });
    sh("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", spec], dir);
  }
  rmSync(pack, { recursive: true, force: true });
  for (const fixture of readdirSync(path.join(HERE, "fixtures"))) {
    const dir = path.join(IMAGE_DIR, "fixtures", fixture);
    cpSync(path.join(HERE, "fixtures", fixture), dir, { recursive: true });
    for (const [stored, real] of Object.entries(FIXTURE_FILES))
      renameSync(path.join(dir, stored), path.join(dir, real));
  }
  cpSync(path.join(HERE, "lib/inner.mjs"), path.join(IMAGE_DIR, "inner.mjs"));
}

const hasDocker = () => spawnSync("docker", ["info"], { stdio: "ignore", timeout: 20_000 }).status === 0;

/**
 * Start the registry where only this machine and its containers reach it, and say what containers call it.
 * Docker on Linux: the bridge's own address, not one on the machine's network. Docker Desktop runs containers in a
 * VM, so that address cannot be used here, and it forwards them to the host's loopback instead.
 */
async function startRegistryFor(mode, startRegistry, options) {
  if (mode === "container") {
    const host = sh("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"]);
    try {
      return { registry: await startRegistry({ ...options, host }), alias: host };
    } catch (error) {
      if (error.code !== "EADDRNOTAVAIL") throw error;
    }
  }
  return { registry: await startRegistry({ ...options, host: "127.0.0.1" }), alias: "host-gateway" };
}

function exec(cmd, args, env) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (error) => resolve({ error: error.message }));
    child.on("close", () => {
      const line = out.split("\n").findLast((l) => l.startsWith("@@BENCH@@"));
      resolve(line ? JSON.parse(line.slice("@@BENCH@@".length)) : { error: out.slice(-1000) || "no output" });
    });
  });
}

/** Run one job in a fresh container or directory. */
async function runJob(mode, { port, alias }, { kind, fixture, cmd, packages, recover }) {
  const place = (root, base) => {
    const resolve = (c) => c && (c[0] === "npm" ? c : ["node", `${base}/tools/${BIN[c[0]]}`, ...c.slice(1)]);
    const phases = cmd?.[1] === "audit" ? ["cold"] : ["cold", "warm", "installed"];
    const where = `${base}/fixtures/${fixture}`;
    return { kind, root, fixture: where, packages, phases, cmd: resolve(cmd), recover: resolve(recover) };
  };
  if (mode === "container") {
    const registry = `BENCH_REGISTRY=http://host.docker.internal:${port}/`;
    const args = ["run", "--rm", "--add-host", `host.docker.internal:${alias}`, "-e", registry, IMAGE_TAG];
    return exec(
      "docker",
      [...args, "node", "/bench/inner.mjs", JSON.stringify(place("/run-root", "/bench"))],
      process.env
    );
  }
  const root = mkdtempSync(path.join(os.tmpdir(), "bench-run-"));
  const tmp = path.join(root, "tmp");
  mkdirSync(tmp);
  try {
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: tmp, BENCH_REGISTRY: `http://127.0.0.1:${port}/` };
    const job = JSON.stringify(place(root, IMAGE_DIR));
    return await exec(process.execPath, [path.join(IMAGE_DIR, "inner.mjs"), job], env);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** For each dependency: what the lockfile has, what `latest` is, and so what a correct tool reports. */
async function truthFor(fixture, latestOf, semver) {
  const dir = path.join(HERE, "fixtures", fixture);
  const manifest = readJson(path.join(dir, "manifest.json"));
  const { packages } = readJson(path.join(dir, "lock.json"));
  const truth = {};
  for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[group] ?? {})) {
      const entry = packages[`node_modules/${name}`];
      if (spec.startsWith("file:")) {
        truth[name] = { spec, locked: null, latest: null, state: "not from a registry" };
        continue;
      }
      const alias = /^npm:(.+)@(.+)$/.exec(spec);
      const latest = await latestOf(alias ? alias[1] : name);
      const range = alias ? alias[2] : spec;
      const floor = semver.validRange(range) ? semver.minVersion(range).version : entry.version;
      const state = semver.lt(entry.version, latest)
        ? "behind"
        : semver.lt(floor, latest)
          ? "range only" // installed is already latest; raising the declared range is optional
          : "current";
      truth[name] = { spec, locked: entry.version, latest, state };
    }
  }
  return truth;
}

/** Tool output → { dependency name: target version or range }. */
function parseDiscovery(tool, stdout) {
  const doc = JSON.parse(stdout.slice(stdout.indexOf("{")));
  if (tool === "npm outdated") return Object.fromEntries(Object.entries(doc).map(([n, o]) => [n, o.latest]));
  if (tool === "upshift") return Object.fromEntries(doc.outdated.map((o) => [o.name, o.latest]));
  if (tool === "ncu") return Object.fromEntries(Object.entries(doc).map(([n, r]) => [n, r.replace(/^npm:.+@/, "")]));
  const entries = (doc.packages ?? []).flatMap((p) => p.resolved).filter((r) => r.update);
  return Object.fromEntries(entries.map((r) => [r.aliasName ?? r.name, r.targetVersion]));
}

function scoreDiscovery(truth, reported, semver) {
  const score = { correct: [], missed: [], wrongTarget: [], falsePositive: [], rangeOnly: [] };
  for (const [name, t] of Object.entries(truth)) {
    const target = reported[name];
    if (t.state === "behind") {
      if (target === undefined) score.missed.push(name);
      else (semver.satisfies(t.latest, target) ? score.correct : score.wrongTarget).push(name);
    } else if (target !== undefined) (t.state === "range only" ? score.rangeOnly : score.falsePositive).push(name);
  }
  for (const name of Object.keys(reported)) if (!(name in truth)) score.falsePositive.push(name);
  return score;
}

/** Which upgrades are really safe, decided without any of the tools: npm install + the fixture's own tests. */
async function oracleFor(fixture, truth, job) {
  const behind = Object.entries(truth).filter(([, t]) => t.state === "behind");
  const spec = ([name, t]) => `${name}@${t.latest}`;
  // Nothing here is timed, so a few can run at once.
  const alone = Object.fromEntries(behind.map(([name]) => [name, null]));
  const queue = [...behind];
  const worker = async () => {
    for (let dep = queue.shift(); dep; dep = queue.shift()) {
      alone[dep[0]] = (await job({ kind: "oracle", fixture, packages: [spec(dep)] })).result;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, os.cpus().length) }, worker));
  const together = (await job({ kind: "oracle", fixture, packages: behind.map(spec) })).result;
  const passing = behind.filter(([name]) => alone[name] === "pass");
  const passingTogether = passing.length
    ? (await job({ kind: "oracle", fixture, packages: passing.map(spec) })).result
    : null;
  const safe = together === "pass" ? behind.map(([n]) => n) : passingTogether === "pass" ? passing.map(([n]) => n) : [];
  return { alone, together, passingTogether, safe };
}

function scoreUpgrade(fixture, truth, oracle, run) {
  const original = readFileSync(path.join(HERE, "fixtures", fixture, "manifest.json"), "utf8");
  const landed = Object.keys(truth).filter((n) => truth[n].state === "behind" && run.locked[n] === truth[n].latest);
  const moved = Object.keys(truth).filter((n) => run.locked[n] !== truth[n].locked);
  // Compare the files with every dependency range blanked: what is left is formatting.
  const names = Object.keys(truth).map((n) => n.replace(/[/@.-]/g, "\\$&"));
  const blank = (s) => s.replace(new RegExp(`("(?:${names.join("|")})"\\s*:\\s*)"[^"]*"`, "g"), "$1");
  return {
    safeLanded: landed.filter((n) => oracle.safe.includes(n)),
    safeMissed: oracle.safe.filter((n) => !landed.includes(n)),
    unsafeLanded: landed.filter((n) => !oracle.safe.includes(n)),
    partial: moved.filter((n) => !landed.includes(n)).map((n) => `${n}@${run.locked[n]}`),
    green: run.ciInstall === "ok" && run.ciTest === "ok",
    treeMatchesLock: Object.entries(run.installed).every(([n, v]) => v === run.locked[n]),
    formattingKept: blank(run.manifest) === blank(original),
    bytesRestored: run.manifest === original && run.lockUnchanged,
  };
}

async function main() {
  if (opts.render) return render();
  const started = Date.now();
  const semver = (await import("semver")).default;
  const { startRegistry } = await import("./lib/registry.mjs");
  const mode = opts.mode === "auto" ? (hasDocker() ? "container" : "process") : opts.mode;
  const wanted = (list) => list.filter((f) => !opts.only || f.includes(opts.only));

  log(`mode: ${mode}; installing the tools`);
  prepareTools();
  if (mode === "container") {
    writeFileSync(path.join(IMAGE_DIR, "Dockerfile"), `FROM ${NODE_IMAGE}\nCOPY . /bench\n`);
    sh("docker", ["build", "-q", "-t", IMAGE_TAG, IMAGE_DIR]);
  }

  const snapshot =
    existsSync(SNAPSHOT) && !opts.refresh ? readJson(SNAPSHOT) : { asOf: new Date().toISOString(), latest: {} };
  const latencyMs = Number(opts.latency);
  const options = { cacheDir: path.join(CACHE, "registry"), ...snapshot, latencyMs };
  const { registry, alias } = await startRegistryFor(mode, startRegistry, options);
  const job = async (spec) => {
    const result = await runJob(mode, { port: registry.port, alias }, spec);
    if (result.error)
      throw new Error(`${spec.kind} ${spec.fixture} ${(spec.cmd ?? spec.packages).join(" ")}: ${result.error}`);
    return result;
  };

  const results = { meta: null, discovery: [], upgrade: [] };
  for (const fixture of wanted(DISCOVERY_FIXTURES)) {
    results.discovery.push({ fixture, truth: await truthFor(fixture, registry.latestOf, semver), tools: {} });
  }
  for (const fixture of wanted(UPGRADE_FIXTURES)) {
    log(`oracle: ${fixture}`);
    const truth = await truthFor(fixture, registry.latestOf, semver);
    results.upgrade.push({ fixture, truth, oracle: await oracleFor(fixture, truth, job), tools: {} });
  }

  // Interleave the tools, so that a slow minute on this machine does not land on one of them.
  const schedule = (list, commands, repeats, kind) =>
    list.flatMap((entry) =>
      Array.from({ length: repeats + 1 }, (_, i) =>
        Object.entries(commands).map(([tool, cmd]) => ({ entry, tool, cmd, kind, warmUp: i === 0 }))
      ).flat()
    );
  const plan = [
    ...schedule(results.discovery, DISCOVERY, Number(opts.repeats), "discovery"),
    ...schedule(results.upgrade, UPGRADE, Number(opts["upgrade-repeats"]), "upgrade"),
  ];
  registry.takeMisses();
  for (const [i, { entry, tool, cmd, kind, warmUp }] of plan.entries()) {
    const spec = { kind, fixture: entry.fixture, cmd };
    let run = await job(spec);
    // The first run only fills the registry's own cache. A measured run must not wait for npmjs.org.
    for (let retry = 0; registry.takeMisses().length > 0 && !warmUp; retry++) {
      if (retry === 3) throw new Error(`${entry.fixture}: the registry cache is still incomplete`);
      run = await job(spec);
    }
    const slot = (entry.tools[tool] ??= { command: cmd.join(" "), runs: [] });
    const ms = kind === "discovery" ? run.runs.map((r) => r.ms).join("/") : run.ms;
    log(`${i + 1}/${plan.length} ${entry.fixture} ${tool}: ${ms} ms${warmUp ? " (warm-up, not counted)" : ""}`);
    if (warmUp) continue;
    if (kind === "discovery") {
      const phases = Object.fromEntries(
        run.runs.map((r) => {
          const timing = { ms: r.ms, exit: r.exit, ...r.stats };
          if (tool === "npm audit") return [r.phase, timing];
          const reported = parseDiscovery(tool, r.stdout);
          return [r.phase, { ...timing, reported, score: scoreDiscovery(entry.truth, reported, semver) }];
        })
      );
      slot.runs.push({ ...phases, changedFiles: run.changed });
    } else {
      const { manifest: _manifest, output, ...kept } = run;
      slot.runs.push({ ...kept, score: scoreUpgrade(entry.fixture, entry.truth, entry.oracle, run) });
      slot.lastOutput = output;
    }
  }

  for (const entry of results.upgrade.filter((e) => e.fixture === INTERRUPT_FIXTURE)) {
    entry.interrupt = {};
    for (const tool of INTERRUPT) {
      entry.interrupt[tool] = [];
      for (let i = 0; i < 3; i++) {
        const recover = tool.startsWith("upshift") ? RECOVER : undefined;
        entry.interrupt[tool].push(
          await job({ kind: "interrupt", fixture: entry.fixture, cmd: UPGRADE[tool], recover })
        );
      }
      log(`interrupt ${tool}: ${JSON.stringify(entry.interrupt[tool])}`);
    }
  }

  const version = (tool, pkg) =>
    readJson(path.join(IMAGE_DIR, `tools/${tool}/node_modules/${pkg}/package.json`)).version;
  const inNode = (args) =>
    mode === "container" ? sh("docker", ["run", "--rm", IMAGE_TAG, ...args]) : sh(args[0], args.slice(1));
  results.meta = {
    date: new Date().toISOString(),
    minutes: Math.round((Date.now() - started) / 60_000),
    mode,
    image: mode === "container" ? NODE_IMAGE : null,
    commit: sh("git", ["rev-parse", "HEAD"]),
    dirty: sh("git", ["status", "--porcelain", "--", "src", "package.json", "package-lock.json"]) !== "",
    tools: {
      upshift: version("upshift", "upshift-cli"),
      ncu: version("ncu", "npm-check-updates"),
      taze: version("taze", "taze"),
    },
    node: inNode(["node", "--version"]),
    npm: inNode(["npm", "--version"]),
    machine: {
      cpu: os.cpus()[0].model.trim(),
      cores: os.cpus().length,
      memoryGb: Math.round(os.totalmem() / 2 ** 30),
      os: `${os.type()} ${os.release().split("-")[0]} ${os.arch()}`,
    },
    registry: { asOf: snapshot.asOf, latencyMs },
    repeats: { discovery: Number(opts.repeats), upgrade: Number(opts["upgrade-repeats"]) },
  };
  registry.close();
  if (opts.only) {
    writeJson(path.join(CACHE, "partial-results.json"), results);
    log("partial run (--only): raw data in benchmarks/.cache/partial-results.json, committed files unchanged");
    return;
  }
  writeJson(SNAPSHOT, { asOf: snapshot.asOf, latest: { ...snapshot.latest, ...registry.served() } });
  writeJson(RESULTS, results);
  render();
}

await main();
