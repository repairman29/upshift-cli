#!/usr/bin/env node
/**
 * Audits the npm tarball: only expected files, and no secrets, private addresses or home paths.
 *
 *   npm run audit:tarball                          pack this checkout (after a build) and audit it
 *   node scripts/audit-tarball.mjs <file.tgz>      audit an existing tarball
 *
 * `prepack` runs it, so `npm pack` and `npm publish` fail on a finding. Findings name the file,
 * line and rule, never the matched text. Patterns are generic classes: don't add real host
 * names or addresses here, because this file is public.
 */
import { spawnSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const REQUIRED = ["package.json", "README.md", "LICENSE", "dist/cli.js", "migrations/README.md"];
const ALLOWED = [
  /^(package\.json|README\.md|LICENSE)$/,
  /^dist\/[\w-]+\.(js|d\.ts)$/,
  /^migrations\/([\w.-]+\.json|README\.md)$/,
];

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1?\d?\d)`;
const RULES = {
  "private-key": /-----BEGIN [A-Z ]*PRIVATE KEY/,
  "npm-token": /\bnpm_[A-Za-z0-9]{36}/,
  "github-token": /\b(?:gh[oprsu]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22})/,
  "ai-api-key": /\bsk-[A-Za-z0-9_-]{20}/,
  "stripe-key": /\b(?:[rs]k_(?:live|test)|whsec)_[A-Za-z0-9]{16}/,
  "aws-access-key": /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  "google-api-key": /\bAIza[A-Za-z0-9_-]{35}/,
  "slack-token": /\bxox[abeprs]-[A-Za-z0-9-]{10}|hooks\.slack\.com\/services\/T[A-Z0-9]+\/B/,
  "tailscale-key": /\btskey-[a-z]+-[A-Za-z0-9]/,
  jwt: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  "private-ip": new RegExp(
    String.raw`(?<![\d.])(?:10\.${OCTET}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.${OCTET}\.${OCTET}(?![\d.]*\d)`
  ),
  "tailnet-host": /[\w-]\.ts\.net\b/i,
  "home-path": /\/(?:home|Users)\/[A-Za-z0-9_]/,
};

function run(cmd, args, options) {
  const isWinNpm = process.platform === "win32" && cmd === "npm";
  const r = isWinNpm
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"npm ${args.join(" ")}"`], {
        encoding: "utf8",
        windowsVerbatimArguments: true,
        ...options,
      })
    : spawnSync(cmd, args, { encoding: "utf8", ...options });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed: ${r.error?.message ?? r.stderr}`);
}

function pack(dest) {
  // --ignore-scripts: no prepack recursion. --dry-run=false: an outer `npm pack --dry-run` is inherited.
  run("npm", ["pack", "--ignore-scripts", "--dry-run=false", "--pack-destination", dest], { cwd: ROOT });
  return path.join(
    dest,
    readdirSync(dest).find((f) => f.endsWith(".tgz"))
  );
}

function auditDir(root) {
  const findings = [];
  const files = [];
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(name);
      } else if (!entry.isFile()) {
        findings.push(`${name}: not-a-regular-file`);
      } else {
        files.push(name);
      }
    }
  };
  walk("");

  for (const name of REQUIRED) {
    if (!files.includes(name)) findings.push(`${name}: missing (run \`npm run build\` first?)`);
  }
  for (const name of files) {
    if (!ALLOWED.some((re) => re.test(name))) findings.push(`${name}: unexpected-file`);
    readFileSync(path.join(root, name), "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const [rule, re] of Object.entries(RULES)) {
          if (re.test(line)) findings.push(`${name}:${i + 1}: ${rule}`);
        }
      });
  }
  return { files, findings };
}

const work = mkdtempSync(path.join(tmpdir(), "upshift-audit-"));
try {
  const tarball = process.argv[2] ? path.resolve(process.argv[2]) : pack(work);
  const localTgz = path.join(work, "audit-pkg.tgz");
  if (tarball !== localTgz) copyFileSync(tarball, localTgz);
  const out = path.join(work, "out");
  mkdirSync(out);
  run("tar", ["-xzf", "audit-pkg.tgz", "-C", "out"], { cwd: work });
  // Everything npm packs sits under package/; anything beside it would be unexpected.
  const stray = readdirSync(out).filter((name) => name !== "package");
  const { files, findings } = auditDir(path.join(out, "package"));
  findings.push(...stray.map((name) => `../${name}: unexpected-file`));

  if (findings.length > 0) {
    console.error(`tarball audit: ${findings.length} finding(s)\n${findings.map((f) => `  ${f}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.error(`tarball audit: OK, ${files.length} files, ${Object.keys(RULES).length} content rules, 0 findings`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
