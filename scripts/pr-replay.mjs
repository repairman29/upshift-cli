#!/usr/bin/env node
/**
 * Merged-PR replay: does each merged change come with a test that fails without it?
 *
 * For every commit on the main line, the tests it added or changed run twice in scratch copies: on the
 * merged code (must pass), and with the commit's code put back to its parent (should fail).
 *
 *   npm run bench:pr-replay                  the last 10 commits; exit 1 if under 75% are proven
 *   npm run bench:pr-replay -- --last 30 --min 90 --json
 *
 * Options: --repo <dir>  --modules <node_modules>  --concurrency <n> (default 3)
 *   --slow-ms <n> (default 10000): a test file slower than this is rerun without the change only if the
 *   faster ones prove nothing. It saves time and cannot change a verdict.
 * It reads git only, so it cannot tell whether a PR passed CI on its first try.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN_TIMEOUT_MS = 180_000;
/** Well above vitest's 5 s default, so that a busy machine does not make merged code look broken. */
const TEST_TIMEOUT_MS = 60_000;

const isTest = (f) => /^src\/.*\.test\.ts$/.test(f);
/** Code whose absence a test should notice. Docs, manifests, CI config and test support are not. */
const isCode = (f) =>
  !isTest(f) && /^(src|scripts|benchmarks|migrations)\/|^action\.yml$/.test(f) && !f.endsWith(".md");

/** Verdicts that count towards the rate. The rest have nothing to replay or could not be replayed. */
export const SCORED = ["proven", "load-only", "not-red", "no-tests", "broken"];

/** Compare one commit's two vitest JSON reports. */
export function judge(after, before) {
  const tests = (report) =>
    report.testResults.flatMap((file) =>
      file.assertionResults.map((t) => ({
        key: `${path.basename(file.name)} > ${t.fullName}`,
        status: t.status,
        // A slow machine is not evidence that the old code was wrong.
        timedOut: (t.failureMessages ?? []).some((m) => /timed out in \d+ms/.test(m)),
      }))
    );
  const loadFailed = (report) => report.testResults.some((f) => f.status === "failed" && !f.assertionResults.length);
  const green = new Set(tests(after).flatMap((t) => (t.status === "passed" ? [t.key] : [])));
  if (!after.success || green.size === 0) {
    const failing = tests(after).flatMap((t) => (t.status === "failed" ? [t.key] : []));
    return { verdict: "broken", red: [], note: `fails on the merged code: ${failing.join("; ") || "no test passed"}` };
  }
  const red = tests(before).flatMap((t) => (t.status === "failed" && !t.timedOut && green.has(t.key) ? [t.key] : []));
  if (red.length) return { verdict: "proven", red };
  return { verdict: loadFailed(before) ? "load-only" : "not-red", red };
}

export function summarize(results, min) {
  const scored = results.filter((r) => SCORED.includes(r.verdict));
  const count = (v) => results.filter((r) => r.verdict === v).length;
  const proven = count("proven");
  const problems = [];
  if (!scored.length) problems.push("no commit could be scored");
  else if ((100 * proven) / scored.length < min) problems.push(`${proven}/${scored.length} proven, under ${min}%`);
  if (count("empty")) problems.push(`${count("empty")} empty commit(s)`);
  return { proven, scored: scored.length, commits: results.length, pass: problems.length === 0, problems };
}

const git = (repo, args) =>
  execFileSync("git", args, { cwd: repo, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

function extract(repo, sha, dir, files = []) {
  execFileSync("tar", ["-xf", "-"], { cwd: dir, input: git(repo, ["archive", "--format=tar", sha, "--", ...files]) });
}

/** Installed packages as a lockfile describes them, without the project's own version. */
function lockedPackages(text) {
  const { packages = {} } = JSON.parse(text);
  return JSON.stringify({ ...packages, "": null });
}

function sameLockfile(repo, sha) {
  const at = (rev) => {
    try {
      return lockedPackages(git(repo, ["show", `${rev}:package-lock.json`]).toString());
    } catch {
      return null;
    }
  };
  return at(sha) === at("HEAD");
}

/** A scratch copy's own node_modules, linked entry by entry so that tests can write beside the packages. */
function linkModules(modules, dir) {
  const target = path.join(dir, "node_modules");
  mkdirSync(target);
  for (const name of readdirSync(modules)) {
    if (name.startsWith(".") && name !== ".bin") continue;
    symlinkSync(path.join(modules, name), path.join(target, name), "junction");
  }
}

function runTests(dir, files, modules) {
  const out = path.join(dir, ".pr-replay.json");
  const args = [
    path.join(modules, "vitest", "vitest.mjs"),
    "run",
    ...files,
    "--reporter=json",
    `--outputFile=${out}`,
    `--testTimeout=${TEST_TIMEOUT_MS}`,
    `--hookTimeout=${TEST_TIMEOUT_MS}`,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: dir, stdio: "ignore", timeout: RUN_TIMEOUT_MS });
    child.on("error", reject);
    child.on("close", (_code, signal) => {
      if (signal || !existsSync(out)) reject(new Error(signal ? `tests stopped by ${signal}` : "no test report"));
      else resolve(JSON.parse(readFileSync(out, "utf8")));
    });
  });
}

async function replay(commit, { repo, modules, slowMs, work }) {
  const { sha } = commit;
  const skip = (verdict, note) => ({ ...commit, verdict, note, red: [] });
  let parent;
  try {
    parent = git(repo, ["rev-parse", "--verify", "--quiet", `${sha}^1`])
      .toString()
      .trim();
  } catch {
    return skip("skipped", "parent commit not in this clone");
  }
  const fields = git(repo, ["diff", "--no-renames", "--name-status", "-z", parent, sha]).toString().split("\0");
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i], file: fields[i + 1] });
  if (!changes.length) return skip("empty", "changes no files");

  const code = changes.filter((c) => isCode(c.file));
  const tests = changes.filter((c) => isTest(c.file) && c.status !== "D").map((c) => c.file);
  if (!code.length) return skip("no-code", "docs, tests, config or release only");
  if (!tests.length) return skip("no-tests", "changes code but no test");
  if (!sameLockfile(repo, sha)) return skip("skipped", "dependencies differ from the installed ones");

  const copy = (name) => {
    const dir = path.join(work, `${sha}-${name}`);
    mkdirSync(dir);
    extract(repo, sha, dir);
    linkModules(modules, dir);
    return dir;
  };
  const merged = copy("merged");
  const reverted = copy("reverted");
  for (const { file } of code) rmSync(path.join(reverted, file), { force: true });
  const old = code.filter((c) => c.status !== "A").map((c) => c.file);
  if (old.length) extract(repo, parent, reverted, old);
  try {
    const after = await runTests(merged, tests, modules);
    if (!after.success) return { ...commit, ...judge(after, after) };
    const slow = after.testResults
      .filter((f) => f.endTime - f.startTime > slowMs)
      .flatMap((f) => tests.filter((t) => f.name.replaceAll("\\", "/").endsWith(`/${t}`)));
    const fast = tests.filter((t) => !slow.includes(t));
    if (slow.length && fast.length) {
      const early = judge(after, await runTests(reverted, fast, modules));
      if (early.verdict === "proven") return { ...commit, ...early, notRerun: slow };
    }
    return { ...commit, ...judge(after, await runTests(reverted, tests, modules)) };
  } catch (err) {
    return skip("broken", err.message);
  } finally {
    for (const dir of [merged, reverted]) rmSync(dir, { recursive: true, force: true });
  }
}

export async function replayAll({ repo, modules, last, concurrency, slowMs, onDone }) {
  const log = git(repo, ["log", "--first-parent", `-${last}`, "--format=%h%x00%s"])
    .toString()
    .trim();
  const commits = log.split("\n").map((line) => {
    const [sha, subject] = line.split("\0");
    return { sha, subject };
  });
  const work = realpathSync(mkdtempSync(path.join(tmpdir(), "upshift-pr-replay-")));
  const results = new Array(commits.length);
  // Commits with the most tests first, so that no long one starts last.
  const size = ({ sha }) =>
    git(repo, ["show", "--format=", "--name-only", sha]).toString().split("\n").filter(isTest).length;
  const order = commits.map((c, i) => ({ i, size: size(c) })).sort((a, b) => b.size - a.size);
  const worker = async () => {
    while (order.length) {
      const { i } = order.shift();
      results[i] = await replay(commits[i], { repo, modules, slowMs, work });
      onDone?.(results[i]);
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return results;
}

async function main() {
  const { values } = parseArgs({
    options: {
      last: { type: "string", default: "10" },
      min: { type: "string", default: "75" },
      concurrency: { type: "string", default: "3" },
      "slow-ms": { type: "string", default: "10000" },
      repo: { type: "string", default: ROOT },
      modules: { type: "string", default: path.join(ROOT, "node_modules") },
      json: { type: "boolean" },
    },
  });
  const whole = (name, least) => {
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < least) throw new Error(`--${name} must be a whole number, ${least} or more`);
    return n;
  };
  const min = whole("min", 0);
  const results = await replayAll({
    repo: path.resolve(values.repo),
    modules: realpathSync(values.modules),
    last: whole("last", 1),
    concurrency: whole("concurrency", 1),
    slowMs: whole("slow-ms", 0),
    onDone: (r) => console.error(`replayed ${r.sha}: ${r.verdict}`),
  });
  const summary = summarize(results, min);
  if (values.json) console.log(JSON.stringify({ schemaVersion: 1, min, ...summary, results }, null, 2));
  else {
    for (const r of results) {
      const detail =
        r.note ?? (r.red.length ? `${r.notRerun ? "at least " : ""}${r.red.length} test(s) fail without it` : "");
      console.log(`${r.verdict.padEnd(10)} ${r.sha} ${r.subject}${detail ? `\n           ${detail}` : ""}`);
    }
    console.log(
      `\n${summary.proven}/${summary.scored} code changes proven by their own tests (${summary.commits} commits read).`
    );
    for (const p of summary.problems) console.log(`FAIL: ${p}`);
  }
  return summary.pass ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`PR replay error: ${err.message}`);
      process.exitCode = 1;
    }
  );
}
