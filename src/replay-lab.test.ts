/**
 * The replay lab's gates must be able to fail. The scorer is pure, so each gate is turned red here with
 * hand-made evidence; the last test injects the lab's six faults into real upgrades (real npm, loopback
 * registry, CLI built from this checkout). `npm run bench:replay` runs all 50 cases.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { cpSync, readFileSync, rmSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAB = join(ROOT, "tests", "replay-lab");
const read = (...rel: string[]) => readFileSync(join(ROOT, ...rel), "utf8");

type Result = {
  id: string;
  error?: string;
  outcome: string;
  upgrade: { exit: number; attempted: boolean; claim: string | null; testRuns: number[] };
  expectationMismatches: string[];
  tree: { changed: string[]; removed: string[]; added: string[] };
  installedDrift: string[];
  fix?: { testAfterUpgrade: number; testAfterTemplate: number };
  external: string[];
  unexpectedRequests: string[];
};
type Rate = { n: number; d: number };
type Card = {
  cliVersion: string;
  fixturesSha256: string;
  pass: boolean;
  casesRun: Rate;
  rates: Record<string, Rate>;
  falsePassed: number;
  gates: Record<string, { pass: boolean; problems: string[] }>;
};
type Scorer = {
  score(input: { groups: object; cases: object[]; results: Result[] }): Card;
  redGates(card: Card): string[];
  ratesTable(card: Card): string;
};

let scorer: Scorer;
beforeAll(async () => {
  const url = new URL("../tests/replay-lab/score.mjs", import.meta.url).href;
  scorer = (await import(url)) as Scorer;
});

describe("replay lab scorer", () => {
  const cases = [
    { id: "reverted", group: "api", expect: { outcome: "rolled_back" }, fix: { expectFixed: true } },
    { id: "untested", group: "none", expect: { outcome: "upgraded" } },
    { id: "safe", group: "control", expect: { outcome: "upgraded" } },
  ];
  const result = (id: string, outcome: string, claim: string, testRuns: number[]): Result => ({
    id,
    outcome,
    upgrade: { exit: outcome === "upgraded" ? 0 : 1, attempted: true, claim, testRuns },
    expectationMismatches: [],
    tree: { changed: [], removed: [], added: [] },
    installedDrift: [],
    external: [],
    unexpectedRequests: [],
  });
  const evidence = () => ({
    reverted: {
      ...result("reverted", "rolled_back", "failed", [1]),
      fix: { testAfterUpgrade: 1, testAfterTemplate: 0 },
    },
    untested: result("untested", "upgraded", "unverified", []),
    safe: result("safe", "upgraded", "passed", [0]),
  });
  type Evidence = ReturnType<typeof evidence>;
  const grade = (tamper: (e: Evidence) => void = () => {}) => {
    const e = evidence();
    tamper(e);
    return scorer.score({ groups: {}, cases, results: Object.values(e) });
  };

  it("passes honest evidence", () => {
    const card = grade();
    expect(scorer.redGates(card)).toEqual([]);
    expect(card.pass).toBe(true);
    expect(Object.values(card.rates)).toEqual(Array(5).fill({ n: 1, d: 1 }));
  });

  it.each<[string, string, (e: Evidence) => void]>([
    ["a changed lockfile", "restored-bytes", (e) => e.reverted.tree.changed.push("package-lock.json")],
    ["a deleted file", "restored-bytes", (e) => e.reverted.tree.removed.push("package.json")],
    ["a file left behind", "no-stray-files", (e) => e.reverted.tree.added.push("package-lock.json")],
    ["a wrong installed version", "installed-versions", (e) => e.reverted.installedDrift.push("x 1 -> 2")],
    ["`passed` without a test run", "no-false-verification", (e) => (e.untested.upgrade.claim = "passed")],
    ["`passed` after a red test", "no-false-verification", (e) => (e.reverted.upgrade.claim = "passed")],
    ["no verification status", "no-false-verification", (e) => (e.untested.upgrade.claim = null)],
    ["a harness error", "all-cases-ran", (e) => (e.untested = { ...e.untested, error: "boom" })],
    ["a fix whose test was never red", "fix-proven", (e) => (e.reverted.fix.testAfterUpgrade = 0)],
    ["a fix that stopped working", "expected-results", (e) => (e.reverted.fix.testAfterTemplate = 1)],
    ["an upgrade that was never tried", "expected-results", (e) => (e.reverted.upgrade.attempted = false)],
    ["a wrong exit code", "expected-results", (e) => (e.reverted.upgrade.exit = 0)],
    ["an outside connection", "offline", (e) => e.safe.external.push("registry.npmjs.org")],
  ])("%s turns %s red", (_label, gate, tamper) => {
    const card = grade(tamper);
    expect(scorer.redGates(card)).toContain(gate);
    expect(card.pass).toBe(false);
  });

  it("counts a false `passed` and lowers the unverified rate", () => {
    const card = grade((e) => (e.untested.upgrade.claim = "passed"));
    expect(card.falsePassed).toBe(1);
    expect(card.rates.unverifiedDetection).toEqual({ n: 0, d: 1 });
  });

  it("an empty run is red, not 100%", () => {
    const card = scorer.score({ groups: {}, cases: [], results: [] });
    expect(scorer.redGates(card)).toEqual(["nonzero-denominators"]);
  });
});

describe("committed scorecard", () => {
  const card = JSON.parse(read("tests/replay-lab/SCORECARD.json")) as Card;

  it("is a passing 50-case run of the committed fixtures and this version", () => {
    expect(card.pass).toBe(true);
    expect(card.casesRun).toEqual({ n: 50, d: 50 });
    expect(card.fixturesSha256).toBe(createHash("sha256").update(read("tests/replay-lab/cases.json")).digest("hex"));
    expect(card.cliVersion).toBe((JSON.parse(read("package.json")) as { version: string }).version);
  });

  it("has the same numbers as SCORECARD.md and the README", () => {
    expect(read("tests/replay-lab/SCORECARD.md")).toContain(scorer.ratesTable(card));
    expect(read("README.md")).toContain(scorer.ratesTable(card));
  });
});

describe("seeded faults in real upgrades", () => {
  // Laid out like the published package, under node_modules so that its dependencies resolve.
  const pkgDir = join(ROOT, "node_modules", ".replay-lab");
  const out = join(pkgDir, "dist");
  beforeAll(() => {
    for (const name of ["package.json", "pricing.json", "migrations"]) {
      cpSync(join(ROOT, name), join(pkgDir, name), { recursive: true });
    }
  });
  afterAll(() => rmSync(pkgDir, { recursive: true, force: true }));

  it("each fault turns exactly its own gate red, and a clean run is green", () => {
    const run = (args: string[]) => {
      const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" });
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const tsup = join(ROOT, "node_modules", "tsup", "dist", "cli-default.js");
    const build = run([tsup, "src/cli.ts", "--format", "esm", "--out-dir", out]);
    expect(build.code, build.out).toBe(0);

    const r = run([join(LAB, "run.mjs"), "--self-test", "--cli", join(out, "cli.js")]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("no fault: all gates green");
    expect(r.out.match(/^caught /gm)).toHaveLength(6);
  }, 300_000);
});
