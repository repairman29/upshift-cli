#!/usr/bin/env node
/**
 * Searches the public git repository for secrets, private addresses and home paths, with the
 * same rules as the tarball audit: every tracked file, then every line and commit message ever
 * added on any branch or tag. A key that was committed and later deleted is still public.
 *
 *   npm run audit:source                      tracked files and the history in this clone
 *   npm run audit:source -- --full-history    also fail if the clone is shallow
 *   npm run audit:source -- --no-history      tracked files only
 *   npm run audit:source -- --repo <dir>      audit another clone
 *
 * Findings name the place and the rule, never the matched text. Made-up values in tests are
 * allowed one by one, by hash, so a real key in the same file is still a finding. Prefer building
 * new ones at runtime (see src/release-candidate.test.ts) to adding a hash here.
 */
import { spawn, spawnSync } from "child_process";
import { createHash } from "crypto";
import { lstatSync, readFileSync, readlinkSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { RULES } from "./audit-rules.mjs";

/** First 16 hex digits of sha256(`<rule>:<token>`) for made-up values already in public history. */
const KNOWN_FAKE = new Set([
  "243a7667de649d2e", // OpenAI-style key in redaction tests
  "9350e25748a4ca9b", // Anthropic-style key in redaction tests
  "742ccb7ba63c8465", // OpenAI-style key in a `fix` prompt test
  "3f457e20ca64c59a", // Slack webhook in a `fix` prompt test
  "0812af75764ab1d4", // Slack webhook in a notification test
  "e6f77e07eb9c188f", // Slack webhook in a redaction test
  "c6526fe85d687f44", // Slack webhook in a comment in redact.ts
  "cfc4b56c728a3be8", // password in a URL in a redaction test
  "6c8675439f510154", // password in a URL in a redaction test
  "cedc99b70833c84c", // generic home directory in a path test
]);

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    "full-history": { type: "boolean" },
    "no-history": { type: "boolean" },
  },
});
if (values["full-history"] && values["no-history"]) {
  console.error("source audit: --full-history and --no-history exclude each other");
  process.exit(2);
}
const REPO = path.resolve(values.repo ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const GLOBAL_RULES = Object.entries(RULES).map(([rule, re]) => [rule, new RegExp(re.source, `${re.flags}g`)]);
const TOKEN_CHAR = /[\w./:+=-]/;

const findings = new Set();

function check(line, place) {
  for (const [rule, re] of GLOBAL_RULES) {
    for (const m of line.matchAll(re)) {
      // Hash the whole token, not just the part the rule matched.
      let start = m.index;
      let end = start + m[0].length;
      while (start > 0 && TOKEN_CHAR.test(line[start - 1])) start--;
      while (end < line.length && TOKEN_CHAR.test(line[end])) end++;
      const id = createHash("sha256").update(`${rule}:${line.slice(start, end)}`).digest("hex").slice(0, 16);
      if (!KNOWN_FAKE.has(id)) findings.add(`${place}: ${rule} (${id})`);
    }
  }
}

function git(...args) {
  const r = spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

function auditFiles() {
  const files = git("ls-files", "-z").split("\0").filter(Boolean);
  let read = 0;
  for (const name of files) {
    const file = path.join(REPO, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue; // deleted in the working tree, not committed yet; the history pass still sees it
    const text = stat.isSymbolicLink() ? readlinkSync(file) : readFileSync(file, "utf8");
    text.split("\n").forEach((line, i) => check(line, `${name}:${i + 1}`));
    read++;
  }
  if (read === 0) throw new Error("no tracked files to audit");
  return read;
}

/** Lines split on "\n" only, like git. readline also splits on a bare "\r" and would hide what follows it. */
async function* linesOf(stream) {
  let rest = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    yield* lines;
  }
  if (rest) yield rest;
}

/** Streams the log, because the whole history does not have to fit in memory. */
async function auditHistory() {
  // Commit messages cannot hold a NUL, and diff lines never start with one, so it marks both ends.
  const format = "--format=%x00%h%n%B%x00";
  const args = ["log", "-p", "-m", "--root", "--unified=0", "--text", "--no-color", "--no-ext-diff", "--no-textconv"];
  const child = spawn("git", ["-C", REPO, ...args, format, "--branches", "--tags", "--remotes", "HEAD"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });

  const commits = new Set();
  let commit = "";
  let file = "";
  let inMessage = false;
  let inHunk = false;
  for await (const line of linesOf(child.stdout)) {
    if (line.startsWith("\0") && line.length > 1) {
      commit = line.slice(1);
      commits.add(commit);
      inMessage = true;
      inHunk = false;
    } else if (inMessage) {
      check(line, `${commit} commit message`);
      if (line.endsWith("\0")) inMessage = false;
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else if (line.startsWith("@@ ")) {
      inHunk = true;
    } else if (!inHunk && line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "");
    } else if (inHunk && line.startsWith("+")) {
      check(line.slice(1), `${commit} ${file}`);
    }
  }
  const code = await closed;
  if (code !== 0) throw new Error(`git log failed: ${stderr}`);
  if (commits.size === 0) throw new Error("no commits to audit");
  return commits.size;
}

const scope = [`${auditFiles()} tracked files`];
if (!values["no-history"]) {
  const shallow = git("rev-parse", "--is-shallow-repository").trim() === "true";
  if (shallow && values["full-history"]) {
    console.error("source audit: this clone is shallow, run `git fetch --unshallow --tags` first");
    process.exit(1);
  }
  scope.push(`${await auditHistory()} commits${shallow ? " (shallow clone: older commits NOT checked)" : ""}`);
}

const summary = `${scope.join(", ")}, ${GLOBAL_RULES.length} content rules`;
if (findings.size > 0) {
  const list = [...findings].map((f) => `  ${f}`).join("\n");
  console.error(`source audit: ${findings.size} finding(s) in ${summary}\n${list}`);
  process.exitCode = 1;
} else {
  console.error(`source audit: OK, ${summary}, 0 findings`);
}
